const express = require("express");
const { z } = require("zod");
const pool = require("../core-db");
const config = require("../config");
const { logActivity } = require("../activity");
const { canAccessConnection } = require("../auth");
const { classifyColumnSensitivity, maskRow, isTableDeniedForUser } = require("../privacy");
const {
  QUERY_TIMEOUT_MS,
  getPool,
  getConnectionRow,
  markConnectionStatus,
  getTableColumns,
  cancelQueryThread
} = require("../connections");
const { validateReadOnlySql, translateSqlError } = require("../sql-guard");
const { recordQueryMetric } = require("../observability");
const { asyncRoute, parsePositiveIntId, formatClientDbError } = require("../middleware/validate");

const MAX_CELL_CHARS = 32768;
const MAX_SAVED_QUERIES_PER_USER = 50;

const MYSQL_FIELD_TYPES = {
  0: "decimal",
  1: "tinyint",
  2: "smallint",
  3: "int",
  4: "float",
  5: "double",
  7: "timestamp",
  8: "bigint",
  9: "mediumint",
  10: "date",
  11: "time",
  12: "datetime",
  13: "year",
  15: "varchar",
  16: "bit",
  245: "json",
  246: "decimal",
  247: "enum",
  248: "set",
  249: "tinytext",
  250: "mediumtext",
  251: "longtext",
  252: "text",
  253: "varchar",
  254: "char"
};

function fieldTypeToDataType(field) {
  const typeId = Number(field?.columnType ?? field?.type);
  const mapped = MYSQL_FIELD_TYPES[typeId];
  if (!mapped) return "varchar";
  // Distinguish binary BLOB vs TEXT using binary charset (63)
  if ((typeId === 252 || typeId === 253 || typeId === 254) && Number(field?.characterSet) === 63) {
    return typeId === 252 ? "blob" : "varbinary";
  }
  return mapped;
}

function sanitizeCellValue(value) {
  if (Buffer.isBuffer(value)) {
    return `<BLOB ${value.length}B: 0x${value.subarray(0, 12).toString("hex")}>`;
  }
  if (typeof value === "string" && value.length > MAX_CELL_CHARS) {
    return `${value.slice(0, MAX_CELL_CHARS)}... [truncated]`;
  }
  if (value !== null && typeof value === "object") {
    try {
      const jsonStr = JSON.stringify(value);
      if (jsonStr.length > MAX_CELL_CHARS) {
        return `${jsonStr.slice(0, MAX_CELL_CHARS)}... [truncated]`;
      }
    } catch {}
  }
  return value;
}

function sqlAccessRequired(req, res, next) {
  const allowed =
    req.user?.role === "admin" ||
    Boolean(req.user?.can_run_sql) ||
    config.queryLabAllowAllUsers;
  if (!allowed) {
    return res.status(403).json({
      error: "Anda belum memiliki izin menjalankan Query Lab. Hubungi admin untuk akses SQL read-only."
    });
  }
  next();
}

function createQueryRouter({ queryLabLimiter }) {
  const router = express.Router();
  const execLimiters = queryLabLimiter ? [queryLabLimiter] : [];

  router.get("/query/schema-hints", sqlAccessRequired, asyncRoute(async (req, res) => {
    const dbId = parsePositiveIntId(req.query.databaseId);
    if (!dbId) {
      return res.status(400).json({ error: "Parameter databaseId tidak valid." });
    }

    const [dbRows] = await pool.execute(
      "SELECT id, connection_id, schema_name FROM discovered_databases WHERE id = ? LIMIT 1",
      [dbId]
    );
    if (!dbRows.length) {
      return res.status(404).json({ error: "Database tidak ditemukan." });
    }
    const dbRow = dbRows[0];
    if (!canAccessConnection(req.user, dbRow.connection_id)) {
      return res.status(403).json({ error: "Anda tidak memiliki akses ke database pada server ini." });
    }

    const [tblRows] = await pool.execute(
      "SELECT id, table_name, table_type FROM discovered_tables WHERE database_id = ? ORDER BY table_name",
      [dbId]
    );
    const visibleTbls = tblRows
      .filter(t => !isTableDeniedForUser(dbRow.schema_name, t.table_name, req.user, config.sensitiveDenyTables))
      .slice(0, 25);

    const connRow = await getConnectionRow(dbRow.connection_id);
    const results = new Array(visibleTbls.length);
    let idx = 0;
    const workers = Array.from({ length: Math.min(4, Math.max(1, visibleTbls.length)) }, async () => {
      while (idx < visibleTbls.length) {
        const cur = idx++;
        const tbl = visibleTbls[cur];
        try {
          const cols = await getTableColumns(connRow, dbRow.schema_name, tbl.table_name);
          results[cur] = {
            id: Number(tbl.id),
            tableName: tbl.table_name,
            tableType: tbl.table_type,
            columns: cols.map(c => ({
              name: c.COLUMN_NAME,
              type: c.COLUMN_TYPE || c.DATA_TYPE,
              key: c.COLUMN_KEY || ""
            }))
          };
        } catch {
          results[cur] = {
            id: Number(tbl.id),
            tableName: tbl.table_name,
            tableType: tbl.table_type,
            columns: []
          };
        }
      }
    });
    await Promise.all(workers);

    res.json({
      database: {
        id: Number(dbRow.id),
        connectionId: Number(dbRow.connection_id),
        schemaName: dbRow.schema_name
      },
      tables: results.filter(Boolean)
    });
  }));

  router.post("/query/execute", sqlAccessRequired, ...execLimiters, asyncRoute(async (req, res) => {
    const schema = z.object({
      connectionId: z.coerce.number().int().positive(),
      schemaName: z.string().trim().max(128).optional().default(""),
      sql: z.string().min(1).max(8000),
      mode: z.enum(["select", "explain"]).optional().default("select")
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: "Payload Query Lab tidak valid." });
    }

    const { connectionId, schemaName, sql, mode } = parsed.data;
    if (!canAccessConnection(req.user, connectionId)) {
      return res.status(403).json({ error: "Anda tidak memiliki akses ke server koneksi ini." });
    }

    const connRow = await getConnectionRow(connectionId);
    if (schemaName) {
      const [dbCheck] = await pool.execute(
        "SELECT id FROM discovered_databases WHERE connection_id = ? AND schema_name = ? LIMIT 1",
        [connectionId, schemaName]
      );
      if (!dbCheck.length) {
        return res.status(400).json({ error: `Database "${schemaName}" tidak terdaftar pada koneksi ini.` });
      }
    }

    const isAdmin = req.user?.role === "admin";
    const check = validateReadOnlySql(sql, {
      mode,
      maxRows: config.queryLabMaxRows,
      denyTables: config.sensitiveDenyTables,
      isAdmin,
      defaultSchema: schemaName
    });
    if (!check.valid) {
      return res.status(400).json({ error: check.error, code: "SQL_VALIDATION_ERROR" });
    }

    const p = getPool(connRow);
    const started = process.hrtime.bigint();
    let conn;
    let threadId = null;
    let aborted = false;
    let done = false;

    try {
      conn = await p.getConnection();
      threadId = Number(conn.threadId || conn.connection?.threadId || 0) || null;
    } catch (err) {
      const dur = Number((process.hrtime.bigint() - started) / 1000000n);
      recordQueryMetric({
        reqId: req.id,
        endpoint: "query_execute",
        connectionId,
        durationMs: dur,
        ok: false,
        errorCode: err.code || "CONNECTION_ERROR"
      });
      await markConnectionStatus(connRow.id, "error", err.message);
      return res.status(503).json({
        error: formatClientDbError(req.user, "Gagal terhubung ke server MySQL sumber", err)
      });
    }

    const onClose = () => {
      if (done || res.writableFinished || aborted) return;
      aborted = true;
      if (threadId) cancelQueryThread(connRow, threadId);
    };
    res.on("close", onClose);

    try {
      await conn.query({ sql: "SET SESSION TRANSACTION READ ONLY", timeout: 2000 });
      if (schemaName) {
        await conn.query({
          sql: `USE \`${schemaName.replace(/`/g, "``")}\``,
          timeout: 2000
        });
      }

      const [rawRows, rawFields] = await conn.query({
        sql: check.effectiveSql,
        timeout: QUERY_TIMEOUT_MS
      });
      done = true;
      res.off("close", onClose);

      if (aborted) return;

      const fields = Array.isArray(rawFields) ? rawFields : [];

      // Enforce table deny-list via actual MySQL metadata fields as defense-in-depth
      if (!isAdmin) {
        for (const f of fields) {
          const origSchema = f?.db || schemaName || "";
          const origTable = f?.orgTable || f?.table || "";
          if (
            origTable &&
            isTableDeniedForUser(origSchema, origTable, req.user, config.sensitiveDenyTables)
          ) {
            return res.status(403).json({
              error: `Akses ke tabel "${origTable}" dibatasi oleh kebijakan privasi.`
            });
          }
        }
      }

      // Build PII mask map inspecting BOTH alias name and original column name (f.orgName)
      const maskedColMap = new Map();
      if (config.piiMaskingEnabled) {
        for (const f of fields) {
          const outName = f?.name;
          if (!outName) continue;
          const kind =
            classifyColumnSensitivity(outName) || classifyColumnSensitivity(f?.orgName || "");
          if (!kind) continue;
          if (kind === "secret" || !isAdmin) {
            maskedColMap.set(outName, kind);
          }
        }
      }

      const rowList = Array.isArray(rawRows) ? rawRows : [];
      const truncated = check.mode === "select" && rowList.length > config.queryLabMaxRows;
      const sliced = check.mode === "select" ? rowList.slice(0, config.queryLabMaxRows) : rowList;

      const cleanRows = sliced.map(row => {
        const sanitized = {};
        for (const [k, v] of Object.entries(row)) {
          sanitized[k] = sanitizeCellValue(v);
        }
        return maskedColMap.size > 0 ? maskRow(sanitized, maskedColMap) : sanitized;
      });

      const columns = fields.length
        ? fields.map(f => f.name)
        : cleanRows.length
          ? Object.keys(cleanRows[0])
          : [];
      const columnMeta = fields.length
        ? fields.map(f => ({
            COLUMN_NAME: f.name,
            DATA_TYPE: fieldTypeToDataType(f),
            COLUMN_KEY: ""
          }))
        : columns.map(name => ({ COLUMN_NAME: name, DATA_TYPE: "varchar", COLUMN_KEY: "" }));

      const durationMs = Number((process.hrtime.bigint() - started) / 1000000n);
      recordQueryMetric({
        reqId: req.id,
        endpoint: check.mode === "explain" ? "query_explain" : "query_execute",
        connectionId,
        durationMs,
        ok: true
      });

      if (connRow.status !== "connected") {
        await markConnectionStatus(connRow.id, "connected", null);
      }

      logActivity({
        userId: req.user.id,
        action: "QUERY_LAB_EXECUTE",
        connectionId,
        details: {
          schemaName: schemaName || null,
          mode: check.mode,
          rowCount: cleanRows.length,
          truncated,
          durationMs
        },
        ip: req.ip
      });

      res.json({
        mode: check.mode,
        columns,
        columnMeta,
        maskedColumns: Array.from(maskedColMap.keys()),
        rows: cleanRows,
        rowCount: cleanRows.length,
        truncated,
        maxRows: config.queryLabMaxRows,
        durationMs
      });
    } catch (err) {
      done = true;
      res.off("close", onClose);
      const durationMs = Number((process.hrtime.bigint() - started) / 1000000n);
      recordQueryMetric({
        reqId: req.id,
        endpoint: "query_execute",
        connectionId,
        durationMs,
        ok: false,
        errorCode: aborted ? "QUERY_ABORTED" : err.code || "QUERY_ERROR"
      });
      if (aborted && (res.destroyed || res.writableEnded)) return;
      const status =
        err.code === "PROTOCOL_SEQUENCE_TIMEOUT"
          ? 504
          : err.code === "ER_TABLEACCESS_DENIED_ERROR" || err.code === "ER_DBACCESS_DENIED_ERROR"
            ? 403
            : 400;
      res.status(status).json({
        error: translateSqlError(err),
        code: err.code || "SQL_ERROR"
      });
    } finally {
      if (aborted) {
        try { conn.destroy(); } catch {}
      } else {
        try { conn.release(); } catch {}
      }
    }
  }));

  router.get("/query/saved", sqlAccessRequired, asyncRoute(async (req, res) => {
    const [rows] = await pool.execute(
      `SELECT sq.id, sq.connection_id, c.connection_name, sq.schema_name, sq.title, sq.sql_text, sq.created_at, sq.updated_at
       FROM saved_queries sq
       JOIN server_connections c ON c.id = sq.connection_id
       WHERE sq.user_id = ?
       ORDER BY sq.updated_at DESC, sq.id DESC`,
      [req.user.id]
    );
    const filtered = rows.filter(r => canAccessConnection(req.user, r.connection_id));
    res.json({ queries: filtered });
  }));

  router.post("/query/saved", sqlAccessRequired, asyncRoute(async (req, res) => {
    const schema = z.object({
      connectionId: z.coerce.number().int().positive(),
      schemaName: z.string().trim().max(128).optional().default(""),
      title: z.string().trim().min(2).max(120),
      sqlText: z.string().min(1).max(8000)
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: "Judul (min. 2 karakter) dan SQL wajib valid." });
    }

    const { connectionId, schemaName, title, sqlText } = parsed.data;
    if (!canAccessConnection(req.user, connectionId)) {
      return res.status(403).json({ error: "Anda tidak memiliki akses ke server koneksi ini." });
    }
    await getConnectionRow(connectionId);

    const check = validateReadOnlySql(sqlText, {
      mode: "select",
      maxRows: config.queryLabMaxRows,
      denyTables: config.sensitiveDenyTables,
      isAdmin: req.user?.role === "admin",
      defaultSchema: schemaName
    });
    if (!check.valid) {
      return res.status(400).json({ error: check.error });
    }

    const [[cntRow]] = await pool.execute(
      "SELECT COUNT(*) AS total FROM saved_queries WHERE user_id = ?",
      [req.user.id]
    );
    if (Number(cntRow?.total || 0) >= MAX_SAVED_QUERIES_PER_USER) {
      return res.status(400).json({
        error: `Maksimal ${MAX_SAVED_QUERIES_PER_USER} query tersimpan per akun.`
      });
    }

    const [ins] = await pool.execute(
      `INSERT INTO saved_queries (user_id, connection_id, schema_name, title, sql_text)
       VALUES (?, ?, ?, ?, ?)`,
      [req.user.id, connectionId, schemaName, title, sqlText.trim()]
    );

    const [savedRows] = await pool.execute(
      `SELECT sq.id, sq.connection_id, c.connection_name, sq.schema_name, sq.title, sq.sql_text, sq.created_at, sq.updated_at
       FROM saved_queries sq
       JOIN server_connections c ON c.id = sq.connection_id
       WHERE sq.id = ? LIMIT 1`,
      [ins.insertId]
    );
    res.status(201).json({ ok: true, query: savedRows[0] || null });
  }));

  router.delete("/query/saved/:id", sqlAccessRequired, asyncRoute(async (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "ID query tersimpan tidak valid." });

    const [delRes] = await pool.execute(
      "DELETE FROM saved_queries WHERE id = ? AND user_id = ?",
      [id, req.user.id]
    );
    if (!delRes.affectedRows) {
      return res.status(404).json({ error: "Query tersimpan tidak ditemukan." });
    }
    res.json({ ok: true });
  }));

  return router;
}

module.exports = { createQueryRouter, fieldTypeToDataType };
