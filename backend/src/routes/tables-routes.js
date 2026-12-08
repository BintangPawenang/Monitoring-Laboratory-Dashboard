const express = require("express");
const pool = require("../core-db");
const logger = require("../logger");
const { piiMaskingEnabled, sensitiveDenyTables } = require("../config");
const { logActivity } = require("../activity");
const { canAccessConnection, getAllowedConnectionIds } = require("../auth");
const { getMaskedColumnMap, maskRow, isTableDeniedForUser } = require("../privacy");
const {
  recordQueryMetric,
  recordExportMetric,
  shouldLogSensitiveTableView
} = require("../observability");
const {
  QUERY_TIMEOUT_MS,
  getPool,
  getConnectionRow,
  markConnectionStatus,
  getTableColumns,
  getTableMetaInfo,
  getSchemaRelations,
  getTableRelations,
  cancelQueryThread,
  runCancelableQuery,
  getEstimatedTableRows,
  getServerTimezoneLabel
} = require("../connections");
const {
  quoteId,
  NUMERIC_TYPES,
  buildTableQuerySpec,
  pickTimestampColumn,
  pickUnitDimensionColumn
} = require("../table-query");
const {
  asyncRoute,
  parsePositiveIntId,
  parseBoundedInt,
  isConnectivityError,
  formatClientDbError
} = require("../middleware/validate");

const EXPORT_MAX_ROWS = 5000;
const EXPORT_MAX_BYTES = 10 * 1024 * 1024;
const EXPORT_MAX_CELL_CHARS = 32768;
const ACCESS_DENIED_CODES = new Set([
  "ER_TABLEACCESS_DENIED_ERROR",
  "ER_DBACCESS_DENIED_ERROR",
  "ER_COLUMNACCESS_DENIED_ERROR"
]);

async function enrichRelationsWithIds(connectionId, relations, user) {
  if (!Array.isArray(relations) || relations.length === 0) return [];
  const visibleRels = relations.filter(
    r =>
      !isTableDeniedForUser(r.sourceSchema, r.sourceTable, user, sensitiveDenyTables) &&
      !isTableDeniedForUser(r.targetSchema, r.targetTable, user, sensitiveDenyTables)
  );
  if (!visibleRels.length) return [];

  const [tableRows] = await pool.execute(
    `SELECT t.id AS table_id, t.table_name, d.id AS database_id, d.schema_name
     FROM discovered_tables t
     JOIN discovered_databases d ON d.id = t.database_id
     WHERE d.connection_id = ?`,
    [connectionId]
  );
  const lookup = new Map();
  for (const row of tableRows) {
    lookup.set(`${row.schema_name}.${row.table_name}`, {
      databaseId: Number(row.database_id),
      tableId: Number(row.table_id)
    });
  }
  return visibleRels.map(r => {
    const src = lookup.get(`${r.sourceSchema}.${r.sourceTable}`) || {};
    const dst = lookup.get(`${r.targetSchema}.${r.targetTable}`) || {};
    return {
      ...r,
      sourceDatabaseId: src.databaseId || null,
      sourceTableId: src.tableId || null,
      targetDatabaseId: dst.databaseId || null,
      targetTableId: dst.tableId || null
    };
  });
}

function sanitizeCell(value, maxCellChars = null) {
  if (Buffer.isBuffer(value)) {
    return `<BLOB ${value.length}B: 0x${value.subarray(0, 12).toString("hex")}>`;
  }
  if (maxCellChars && typeof value === "string" && value.length > maxCellChars) {
    return `${value.slice(0, maxCellChars)}... [truncated]`;
  }
  if (maxCellChars && value !== null && typeof value === "object") {
    try {
      const jsonStr = JSON.stringify(value);
      if (jsonStr.length > maxCellChars) {
        return `${jsonStr.slice(0, maxCellChars)}... [truncated]`;
      }
    } catch {}
  }
  return value;
}

function sanitizeRow(row, maxCellChars = null, maskedColMap = null) {
  const clean = {};
  for (const [k, v] of Object.entries(row)) {
    clean[k] = sanitizeCell(v, maxCellChars);
  }
  return maskedColMap && maskedColMap.size > 0 ? maskRow(clean, maskedColMap) : clean;
}

function sanitizeRows(rows, maxCellChars = null, maskedColMap = null) {
  return rows.map(row => sanitizeRow(row, maxCellChars, maskedColMap));
}

function formatCsvCell(value) {
  if (value === null || value === undefined) return '""';
  let str = typeof value === "object" ? JSON.stringify(value) : String(value);
  if (/^[\s]*[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

function findLatestTimestamp(rows, cols) {
  const timeCol = pickTimestampColumn(cols);
  if (!timeCol) return { timeColumnName: null, latestDataTimestamp: null };
  let latest = null;
  for (const row of rows) {
    const val = row[timeCol.COLUMN_NAME];
    if (typeof val === "string" && val.trim()) {
      if (!latest || val > latest) latest = val;
    }
  }
  return { timeColumnName: timeCol.COLUMN_NAME, latestDataTimestamp: latest };
}

async function handleSourceTableError(err, req, res, connRow) {
  if (
    (err.code === "QUERY_ABORTED" || err.code === "ER_QUERY_INTERRUPTED") &&
    (res.destroyed || res.writableEnded || res.headersSent)
  ) {
    return;
  }
  if (err.code === "QUERY_ABORTED") {
    return res.status(499).json({
      error: "Permintaan query dibatalkan.",
      code: "QUERY_ABORTED"
    });
  }
  if (isConnectivityError(err)) {
    await markConnectionStatus(connRow.id, "error", err.message);
    return res.status(503).json({
      error: formatClientDbError(
        req.user,
        `Koneksi ke server sumber (${connRow.connection_name}) terputus`,
        err
      ),
      connectionStatus: "error",
      code: "CONNECTION_ERROR"
    });
  }
  if (err.code === "PROTOCOL_SEQUENCE_TIMEOUT") {
    return res.status(504).json({
      error: "Query tabel melebihi batas waktu (5 detik). Persempit kata kunci atau pilih kolom spesifik.",
      code: "QUERY_TIMEOUT"
    });
  }
  if (err.code === "ER_NO_SUCH_TABLE") {
    return res.status(404).json({
      error: "Tabel tidak ditemukan di server sumber. Jalankan discovery ulang.",
      code: "TABLE_NOT_FOUND"
    });
  }
  if (ACCESS_DENIED_CODES.has(err.code)) {
    return res.status(403).json({
      error: formatClientDbError(req.user, "Akun MySQL sumber tidak memiliki izin membaca tabel ini", err),
      code: "ACCESS_DENIED"
    });
  }
  return res.status(500).json({
    error: formatClientDbError(req.user, "Gagal membaca isi tabel", err),
    code: "QUERY_ERROR"
  });
}

function createTablesRouter({ tableRowsLimiter, tableStructureLimiter, tableExportLimiter }) {
  const router = express.Router();
  const structureLimiters = tableStructureLimiter ? [tableStructureLimiter] : [];
  const exportLimiters = tableExportLimiter
    ? [tableExportLimiter]
    : tableRowsLimiter
      ? [tableRowsLimiter]
      : [];

  router.get("/databases", asyncRoute(async (req, res) => {
    const allowedIds = getAllowedConnectionIds(req.user);
    if (allowedIds !== null && allowedIds.length === 0) {
      return res.json([]);
    }
    const [rows] = allowedIds === null
      ? await pool.query(
          `SELECT d.id,d.schema_name,d.last_seen_at,c.id connection_id,c.connection_name,c.status connection_status
           FROM discovered_databases d JOIN server_connections c ON c.id=d.connection_id
           ORDER BY c.connection_name,d.schema_name`
        )
      : await pool.query(
          `SELECT d.id,d.schema_name,d.last_seen_at,c.id connection_id,c.connection_name,c.status connection_status
           FROM discovered_databases d JOIN server_connections c ON c.id=d.connection_id
           WHERE c.id IN (?)
           ORDER BY c.connection_name,d.schema_name`,
          [allowedIds]
        );
    res.json(rows);
  }));

  router.get("/databases/:id/tables", asyncRoute(async (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "ID database tidak valid." });

    const [dbRows] = await pool.execute(
      "SELECT id, connection_id, schema_name FROM discovered_databases WHERE id = ? LIMIT 1",
      [id]
    );
    if (dbRows.length && !canAccessConnection(req.user, dbRows[0].connection_id)) {
      return res.status(403).json({ error: "Anda tidak memiliki akses ke database pada server ini." });
    }

    const [rows] = await pool.execute(
      "SELECT id,table_name,table_type,last_seen_at FROM discovered_tables WHERE database_id=? ORDER BY table_name",
      [id]
    );
    const schemaName = dbRows[0]?.schema_name || "";
    const filtered = rows.filter(
      r => !isTableDeniedForUser(schemaName, r.table_name, req.user, sensitiveDenyTables)
    );
    res.json(filtered);
  }));

  router.get("/databases/:id/relations", ...structureLimiters, asyncRoute(async (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "ID database tidak valid." });

    const [dbRows] = await pool.execute(
      "SELECT id, connection_id, schema_name FROM discovered_databases WHERE id = ? LIMIT 1",
      [id]
    );
    if (!dbRows.length) return res.status(404).json({ error: "Database tidak ditemukan." });
    const dbRow = dbRows[0];
    if (!canAccessConnection(req.user, dbRow.connection_id)) {
      return res.status(403).json({ error: "Anda tidak memiliki akses ke database pada server ini." });
    }

    const connRow = await getConnectionRow(dbRow.connection_id);
    try {
      const rawRels = await getSchemaRelations(connRow, dbRow.schema_name);
      const relations = await enrichRelationsWithIds(dbRow.connection_id, rawRels, req.user);
      if (connRow.status !== "connected") await markConnectionStatus(dbRow.connection_id, "connected", null);
      res.json({ database: dbRow, relations });
    } catch (err) {
      return handleSourceTableError(err, req, res, connRow);
    }
  }));

  router.get("/tables/:id/structure", ...structureLimiters, asyncRoute(async (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "ID tabel tidak valid." });

    const [rows] = await pool.execute(
      `SELECT t.id,t.table_name,d.schema_name,d.connection_id
       FROM discovered_tables t JOIN discovered_databases d ON d.id=t.database_id WHERE t.id=?`,
      [id]
    );
    if (!rows.length) return res.status(404).json({ error: "Tabel tidak ditemukan." });

    const t = rows[0];
    if (!canAccessConnection(req.user, t.connection_id)) {
      return res.status(403).json({ error: "Anda tidak memiliki akses ke server tabel ini." });
    }
    if (isTableDeniedForUser(t.schema_name, t.table_name, req.user, sensitiveDenyTables)) {
      return res.status(403).json({ error: "Tabel ini dibatasi oleh kebijakan privasi data." });
    }
    const connRow = await getConnectionRow(t.connection_id);
    try {
      const [columns, tableMeta, rels, [dictRows]] = await Promise.all([
        getTableColumns(connRow, t.schema_name, t.table_name),
        getTableMetaInfo(connRow, t.schema_name, t.table_name).catch(() => ({
          tableType: "BASE TABLE",
          tableComment: ""
        })),
        getTableRelations(connRow, t.schema_name, t.table_name).catch(() => ({
          outgoing: [],
          incoming: []
        })),
        pool.execute(
          `SELECT column_name, description, unit, metric_formula, updated_by, updated_at
           FROM data_dictionary
           WHERE connection_id = ? AND schema_name = ? AND table_name = ?
           ORDER BY column_name ASC`,
          [t.connection_id, t.schema_name, t.table_name]
        )
      ]);
      if (!columns.length) {
        return res.status(404).json({
          error: "Tabel tidak ditemukan di server sumber. Jalankan discovery ulang.",
          code: "TABLE_NOT_FOUND"
        });
      }
      const [foreignKeys, referencedBy] = await Promise.all([
        enrichRelationsWithIds(t.connection_id, rels.outgoing, req.user),
        enrichRelationsWithIds(t.connection_id, rels.incoming, req.user)
      ]);
      const maskedColMap = getMaskedColumnMap(columns, req.user, piiMaskingEnabled);
      if (connRow.status !== "connected") await markConnectionStatus(t.connection_id, "connected", null);
      res.json({
        table: {
          ...t,
          table_type: tableMeta.tableType,
          table_comment: tableMeta.tableComment
        },
        columns,
        maskedColumns: Array.from(maskedColMap.keys()),
        foreignKeys,
        referencedBy,
        dictionary: dictRows
      });
    } catch (err) {
      return handleSourceTableError(err, req, res, connRow);
    }
  }));

  router.get("/tables/:id/rows", tableRowsLimiter, asyncRoute(async (req, res) => {
    res.set("Cache-Control", "no-store");
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "ID tabel tidak valid." });

    let page = 1;
    if (req.query.page !== undefined && req.query.page !== "") {
      const parsedPage = parseBoundedInt(req.query.page, { min: 1, max: 1000000 });
      if (!parsedPage) {
        return res.status(400).json({ error: "Parameter halaman (page) harus berupa bilangan bulat positif." });
      }
      page = parsedPage;
    }

    let limit = 50;
    if (req.query.limit !== undefined && req.query.limit !== "") {
      const parsedLimit = parseBoundedInt(req.query.limit, { min: 1, max: 500 });
      if (!parsedLimit) {
        return res.status(400).json({ error: "Parameter limit harus berupa bilangan bulat antara 1 dan 500." });
      }
      limit = parsedLimit;
    }

    const rawCursor = typeof req.query.cursor === "string" && req.query.cursor.trim()
      ? req.query.cursor.trim().slice(0, 128)
      : null;

    const [rows] = await pool.execute(
      `SELECT t.id,t.table_name,d.schema_name,d.connection_id
       FROM discovered_tables t JOIN discovered_databases d ON d.id=t.database_id WHERE t.id=?`,
      [id]
    );
    if (!rows.length) return res.status(404).json({ error: "Tabel tidak ditemukan." });

    const t = rows[0];
    if (!canAccessConnection(req.user, t.connection_id)) {
      return res.status(403).json({ error: "Anda tidak memiliki akses ke server tabel ini." });
    }
    if (isTableDeniedForUser(t.schema_name, t.table_name, req.user, sensitiveDenyTables)) {
      return res.status(403).json({ error: "Tabel ini dibatasi oleh kebijakan privasi data." });
    }
    const connRow = await getConnectionRow(t.connection_id);
    const p = getPool(connRow);
    const offset = (page - 1) * limit;

    try {
      const cols = await getTableColumns(connRow, t.schema_name, t.table_name);
      if (!cols.length) {
        return res.status(404).json({
          error: "Tabel tidak ditemukan di server sumber. Jalankan discovery ulang.",
          code: "TABLE_NOT_FOUND"
        });
      }

      const maskedColMap = getMaskedColumnMap(cols, req.user, piiMaskingEnabled);
      const spec = buildTableQuerySpec(cols, req.query, maskedColMap);
      if (spec.validationError) {
        return res.status(400).json({ error: spec.validationError });
      }

      const canUseCursor = Boolean(
        rawCursor &&
        spec.sortSpecs.length === 1 &&
        spec.singlePriCol &&
        spec.sortBy === spec.singlePriCol
      );
      let sqlWhere = spec.where;
      let sqlParams = spec.params;
      let limitClause = `LIMIT ${limit + 1} OFFSET ${offset}`;

      if (canUseCursor) {
        const cmpOp = spec.sortDir === "DESC" ? "<" : ">";
        const cursorCond = `${quoteId(spec.singlePriCol)} ${cmpOp} ?`;
        sqlWhere = spec.whereBody
          ? ` WHERE (${spec.whereBody}) AND ${cursorCond}`
          : ` WHERE ${cursorCond}`;
        sqlParams = [...spec.params, rawCursor];
        limitClause = `LIMIT ${limit + 1}`;
      }

      const quotedSchema = quoteId(t.schema_name);
      const quotedTable = quoteId(t.table_name);
      const queryStarted = process.hrtime.bigint();

      let rawData;
      let rowEstimate;
      let serverTimeZone;
      let foreignKeys;
      let dictionary;
      try {
        const resTuple = await Promise.all([
          runCancelableQuery(
            connRow,
            `SELECT * FROM ${quotedSchema}.${quotedTable}${sqlWhere}${spec.orderBy} ${limitClause}`,
            sqlParams,
            { timeout: QUERY_TIMEOUT_MS, res }
          ),
          getEstimatedTableRows(connRow, t.schema_name, t.table_name).catch(() => ({ count: null, source: null })),
          getServerTimezoneLabel(connRow).catch(() => null),
          getTableRelations(connRow, t.schema_name, t.table_name)
            .then(rel => enrichRelationsWithIds(t.connection_id, rel.outgoing, req.user))
            .catch(() => []),
          pool.execute(
            `SELECT column_name, description, unit, metric_formula, updated_by, updated_at
             FROM data_dictionary
             WHERE connection_id = ? AND schema_name = ? AND table_name = ?
             ORDER BY column_name ASC`,
            [t.connection_id, t.schema_name, t.table_name]
          ).catch(() => [[]])
        ]);
        rawData = resTuple[0][0];
        rowEstimate = resTuple[1];
        serverTimeZone = resTuple[2];
        foreignKeys = resTuple[3];
        dictionary = resTuple[4][0];
        recordQueryMetric({
          reqId: req.id,
          endpoint: "table_rows",
          tableId: t.id,
          connectionId: t.connection_id,
          durationMs: Number((process.hrtime.bigint() - queryStarted) / 1000000n),
          usedCursor: canUseCursor,
          filtersCount: spec.filters.length + (spec.search ? 1 : 0),
          ok: true
        });
      } catch (err) {
        recordQueryMetric({
          reqId: req.id,
          endpoint: "table_rows",
          tableId: t.id,
          connectionId: t.connection_id,
          durationMs: Number((process.hrtime.bigint() - queryStarted) / 1000000n),
          usedCursor: canUseCursor,
          filtersCount: spec.filters.length + (spec.search ? 1 : 0),
          ok: false,
          errorCode: err.code || "QUERY_ERROR"
        });
        return handleSourceTableError(err, req, res, connRow);
      }

      if (maskedColMap.size > 0 && shouldLogSensitiveTableView(req.user.id, t.id)) {
        logActivity({
          userId: req.user.id,
          action: "VIEW_SENSITIVE_TABLE",
          connectionId: t.connection_id,
          details: {
            schemaName: t.schema_name,
            tableName: t.table_name,
            maskedColumns: Array.from(maskedColMap.keys())
          },
          ip: req.ip
        });
      }

      const hasMore = rawData.length > limit;
      const slicedRows = sanitizeRows(rawData.slice(0, limit), null, maskedColMap);

      const nextCursor =
        hasMore &&
        spec.sortSpecs.length === 1 &&
        spec.singlePriCol &&
        spec.sortBy === spec.singlePriCol &&
        slicedRows.length > 0 &&
        slicedRows[slicedRows.length - 1][spec.singlePriCol] !== null &&
        slicedRows[slicedRows.length - 1][spec.singlePriCol] !== undefined
          ? String(slicedRows[slicedRows.length - 1][spec.singlePriCol])
          : null;

      const isLatestView = page === 1 && !canUseCursor && !spec.search && spec.filters.length === 0 && spec.sortDir === "DESC" &&
        (!spec.requestedSortBy || spec.requestedSortBy === spec.priCol || spec.requestedSortBy === spec.timeCol);

      let timeColumnName = null;
      let latestDataTimestamp = null;
      let dataAgeSeconds = null;

      if (isLatestView) {
        const tsInfo = findLatestTimestamp(slicedRows, cols);
        timeColumnName = tsInfo.timeColumnName;
        latestDataTimestamp = tsInfo.latestDataTimestamp;
        if (latestDataTimestamp) {
          try {
            const [[ageRow]] = await p.execute(
              { sql: "SELECT TIMESTAMPDIFF(SECOND, ?, NOW()) AS ageSeconds", timeout: 2000 },
              [latestDataTimestamp]
            );
            if (ageRow && ageRow.ageSeconds !== null && Number.isFinite(Number(ageRow.ageSeconds))) {
              dataAgeSeconds = Math.max(0, Number(ageRow.ageSeconds));
            }
          } catch {}
        }
      }

      if (connRow.status !== "connected") {
        await markConnectionStatus(t.connection_id, "connected", null);
      }

      res.json({
        rows: slicedRows,
        columns: cols.map(c => c.COLUMN_NAME),
        columnMeta: cols,
        maskedColumns: Array.from(maskedColMap.keys()),
        foreignKeys,
        dictionary,
        sortBy: spec.sortBy,
        sortDir: spec.sortDir.toLowerCase(),
        sortSpecs: spec.sortSpecs,
        filters: spec.filters,
        searchColumn: spec.activeSearchCol,
        searchMode: spec.searchMode,
        page,
        limit,
        hasMore,
        nextCursor,
        usedCursor: canUseCursor,
        estimatedRows: rowEstimate?.count ?? null,
        rowCountSource: rowEstimate?.source ?? null,
        serverTimeZone,
        fetchedAt: new Date().toISOString(),
        isLatestView,
        timeColumnName,
        latestDataTimestamp,
        dataAgeSeconds,
        connectionName: connRow.connection_name,
        schemaName: t.schema_name,
        tableName: t.table_name
      });
    } catch (err) {
      return handleSourceTableError(err, req, res, connRow);
    }
  }));

  router.get("/tables/:id/summary", tableRowsLimiter, asyncRoute(async (req, res) => {
    res.set("Cache-Control", "no-store");
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "ID tabel tidak valid." });

    const reqColumn = typeof req.query.column === "string" ? req.query.column.trim() : "";
    if (!reqColumn) {
      return res.status(400).json({ error: "Parameter kolom (column) wajib diisi." });
    }

    const [rows] = await pool.execute(
      `SELECT t.id,t.table_name,d.schema_name,d.connection_id
       FROM discovered_tables t JOIN discovered_databases d ON d.id=t.database_id WHERE t.id=?`,
      [id]
    );
    if (!rows.length) return res.status(404).json({ error: "Tabel tidak ditemukan." });

    const t = rows[0];
    if (!canAccessConnection(req.user, t.connection_id)) {
      return res.status(403).json({ error: "Anda tidak memiliki akses ke server tabel ini." });
    }
    if (isTableDeniedForUser(t.schema_name, t.table_name, req.user, sensitiveDenyTables)) {
      return res.status(403).json({ error: "Tabel ini dibatasi oleh kebijakan privasi data." });
    }

    const connRow = await getConnectionRow(t.connection_id);
    const sumStarted = process.hrtime.bigint();

    try {
      const cols = await getTableColumns(connRow, t.schema_name, t.table_name);
      if (!cols.length) {
        return res.status(404).json({
          error: "Tabel tidak ditemukan di server sumber. Jalankan discovery ulang.",
          code: "TABLE_NOT_FOUND"
        });
      }

      const maskedColMap = getMaskedColumnMap(cols, req.user, piiMaskingEnabled);
      const colMeta = cols.find(c => c.COLUMN_NAME === reqColumn);
      if (
        !colMeta ||
        !NUMERIC_TYPES.has(String(colMeta.DATA_TYPE || "").toLowerCase()) ||
        maskedColMap.has(reqColumn)
      ) {
        return res.status(400).json({ error: "Kolom metrik numerik tidak valid atau terlindungi." });
      }

      const spec = buildTableQuerySpec(cols, req.query, maskedColMap);
      if (spec.validationError) {
        return res.status(400).json({ error: spec.validationError });
      }

      const unitCol = pickUnitDimensionColumn(cols, reqColumn, maskedColMap);
      const quotedSchema = quoteId(t.schema_name);
      const quotedTable = quoteId(t.table_name);
      const quotedMetric = quoteId(reqColumn);

      const aggPromise = runCancelableQuery(
        connRow,
        `SELECT COUNT(*) AS totalRows,
                COUNT(${quotedMetric}) AS nonNullCount,
                MIN(${quotedMetric}) AS minVal,
                MAX(${quotedMetric}) AS maxVal,
                AVG(${quotedMetric}) AS avgVal
         FROM ${quotedSchema}.${quotedTable}${spec.where}`,
        spec.params,
        { timeout: QUERY_TIMEOUT_MS, res }
      );

      const unitPromise = unitCol
        ? runCancelableQuery(
            connRow,
            `SELECT COUNT(DISTINCT ${quoteId(unitCol)}) AS distinctUnits,
                    MIN(${quoteId(unitCol)}) AS sampleUnit
             FROM ${quotedSchema}.${quotedTable}${spec.where}`,
            spec.params,
            { timeout: QUERY_TIMEOUT_MS, res }
          )
        : Promise.resolve([[{ distinctUnits: 0, sampleUnit: null }]]);

      const [[[aggRow]], [[unitRow]]] = await Promise.all([aggPromise, unitPromise]);

      recordQueryMetric({
        reqId: req.id,
        endpoint: "table_summary",
        tableId: t.id,
        connectionId: t.connection_id,
        durationMs: Number((process.hrtime.bigint() - sumStarted) / 1000000n),
        filtersCount: spec.filters.length + (spec.search ? 1 : 0),
        ok: true
      });

      const toNum = val => {
        if (val === null || val === undefined || val === "") return null;
        const n = Number(val);
        return Number.isFinite(n) ? n : null;
      };
      const distinctUnits = Math.max(0, Number(unitRow?.distinctUnits || 0));

      res.json({
        column: reqColumn,
        totalRows: Math.max(0, Number(aggRow?.totalRows || 0)),
        nonNullCount: Math.max(0, Number(aggRow?.nonNullCount || 0)),
        min: toNum(aggRow?.minVal),
        max: toNum(aggRow?.maxVal),
        avg: toNum(aggRow?.avgVal),
        unitColumn: unitCol,
        distinctUnits,
        unitValue: distinctUnits === 1 && unitRow?.sampleUnit != null ? String(unitRow.sampleUnit) : null,
        mixedUnits: distinctUnits > 1,
        computedAt: new Date().toISOString()
      });
    } catch (err) {
      recordQueryMetric({
        reqId: req.id,
        endpoint: "table_summary",
        tableId: t.id,
        connectionId: t.connection_id,
        durationMs: Number((process.hrtime.bigint() - sumStarted) / 1000000n),
        ok: false,
        errorCode: err.code || "QUERY_ERROR"
      });
      return handleSourceTableError(err, req, res, connRow);
    }
  }));

  router.get("/tables/:id/export", ...exportLimiters, asyncRoute(async (req, res) => {
    res.set("Cache-Control", "no-store");
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "ID tabel tidak valid." });

    const format = String(req.query.format || "csv").toLowerCase() === "json" ? "json" : "csv";

    const [rows] = await pool.execute(
      `SELECT t.id,t.table_name,d.schema_name,d.connection_id
       FROM discovered_tables t JOIN discovered_databases d ON d.id=t.database_id WHERE t.id=?`,
      [id]
    );
    if (!rows.length) return res.status(404).json({ error: "Tabel tidak ditemukan." });

    const t = rows[0];
    if (!canAccessConnection(req.user, t.connection_id)) {
      return res.status(403).json({ error: "Anda tidak memiliki akses ke server tabel ini." });
    }
    if (isTableDeniedForUser(t.schema_name, t.table_name, req.user, sensitiveDenyTables)) {
      return res.status(403).json({ error: "Tabel ini dibatasi oleh kebijakan privasi data." });
    }
    const connRow = await getConnectionRow(t.connection_id);
    const p = getPool(connRow);

    let cols;
    let spec;
    let maskedColMap;
    try {
      cols = await getTableColumns(connRow, t.schema_name, t.table_name);
      if (!cols.length) {
        return res.status(404).json({
          error: "Tabel tidak ditemukan di server sumber. Jalankan discovery ulang.",
          code: "TABLE_NOT_FOUND"
        });
      }
      maskedColMap = getMaskedColumnMap(cols, req.user, piiMaskingEnabled);
      spec = buildTableQuerySpec(cols, req.query, maskedColMap);
      if (spec.validationError) {
        return res.status(400).json({ error: spec.validationError });
      }
    } catch (err) {
      return handleSourceTableError(err, req, res, connRow);
    }

    const quotedSchema = quoteId(t.schema_name);
    const quotedTable = quoteId(t.table_name);
    const stamp = new Date().toISOString().slice(0, 19).replace(/:/g, "-");
    const safeBase = `${t.schema_name}_${t.table_name}`.replace(/[^a-zA-Z0-9._-]/g, "_");
    const filename = `${safeBase}-${stamp}.${format}`;

    let conn;
    try {
      conn = await p.getConnection();
    } catch (err) {
      return handleSourceTableError(err, req, res, connRow);
    }

    await new Promise(resolve => {
      const exportStarted = process.hrtime.bigint();
      let headersFlushed = false;
      let finished = false;
      let truncated = false;
      let rowCount = 0;
      let writtenBytes = 0;
      let connDone = false;

      const threadId = Number(conn.threadId || conn.connection?.threadId || 0) || null;
      const sqlQuery = `SELECT * FROM ${quotedSchema}.${quotedTable}${spec.where}${spec.orderBy} LIMIT ${EXPORT_MAX_ROWS + 1}`;
      const stream = conn.connection
        .query({
          sql: sqlQuery,
          values: spec.params,
          timeout: QUERY_TIMEOUT_MS
        })
        .stream();

      function releaseConn() {
        if (connDone) return;
        connDone = true;
        conn.release();
      }

      function destroyConn() {
        if (connDone) return;
        connDone = true;
        conn.destroy();
      }

      function writeChunk(str) {
        const bytes = Buffer.byteLength(str, "utf8");
        if (writtenBytes + bytes > EXPORT_MAX_BYTES) {
          return false;
        }
        writtenBytes += bytes;
        const canContinue = res.write(str);
        if (!canContinue && !stream.destroyed) {
          stream.pause();
          res.once("drain", () => {
            if (!finished && !stream.destroyed) {
              stream.resume();
            }
          });
        }
        return true;
      }

      function flushHeaders() {
        if (headersFlushed) return;
        headersFlushed = true;
        res.set("Cache-Control", "no-store");
        res.set("Content-Disposition", `attachment; filename="${filename}"`);
        res.set("X-Export-Max-Rows", String(EXPORT_MAX_ROWS));
        res.set("X-Export-Max-Bytes", String(EXPORT_MAX_BYTES));

        if (format === "json") {
          res.set("Content-Type", "application/json; charset=utf-8");
          const prefix = `{"schema":${JSON.stringify(t.schema_name)},"table":${JSON.stringify(t.table_name)},"exportedAt":${JSON.stringify(new Date().toISOString())},"rows":[`;
          writeChunk(prefix);
        } else {
          res.set("Content-Type", "text/csv; charset=utf-8");
          const headerLine = "\uFEFF" + cols.map(c => formatCsvCell(c.COLUMN_NAME)).join(",");
          writeChunk(headerLine);
        }
      }

      function finalize({ early = false } = {}) {
        if (finished) return;
        finished = true;
        res.off("close", onResponseClose);

        if (early) {
          if (!stream.destroyed) stream.destroy();
          destroyConn();
        } else {
          releaseConn();
        }

        if (!headersFlushed) {
          flushHeaders();
        }

        if (format === "json") {
          res.end(`],"truncated":${truncated ? "true" : "false"},"count":${rowCount}}`);
        } else {
          res.end();
        }

        if (connRow.status !== "connected") {
          markConnectionStatus(t.connection_id, "connected", null).catch(() => {});
        }

        const exportDurationMs = Number((process.hrtime.bigint() - exportStarted) / 1000000n);
        recordQueryMetric({
          reqId: req.id,
          endpoint: "table_export",
          tableId: t.id,
          connectionId: t.connection_id,
          durationMs: exportDurationMs,
          usedCursor: false,
          filtersCount: spec.filters.length + (spec.search ? 1 : 0),
          ok: true
        });
        recordExportMetric({ truncated });

        logActivity({
          userId: req.user.id,
          action: "EXPORT_TABLE",
          connectionId: t.connection_id,
          details: {
            schemaName: t.schema_name,
            tableName: t.table_name,
            format,
            rowCount,
            writtenBytes,
            truncated
          },
          ip: req.ip
        });

        resolve();
      }

      function onResponseClose() {
        if (finished || res.writableFinished) return;
        finished = true;
        if (threadId) cancelQueryThread(connRow, threadId);
        if (!stream.destroyed) stream.destroy();
        destroyConn();
        resolve();
      }

      res.on("close", onResponseClose);

      stream.on("data", rawRow => {
        if (finished) return;

        if (!headersFlushed) {
          flushHeaders();
        }

        if (rowCount >= EXPORT_MAX_ROWS) {
          truncated = true;
          finalize({ early: true });
          return;
        }

        const cleanRow = sanitizeRow(rawRow, EXPORT_MAX_CELL_CHARS, maskedColMap);
        const chunk = format === "json"
          ? `${rowCount > 0 ? "," : ""}${JSON.stringify(cleanRow)}`
          : `\r\n${cols.map(c => formatCsvCell(cleanRow[c.COLUMN_NAME])).join(",")}`;

        if (!writeChunk(chunk)) {
          truncated = true;
          finalize({ early: true });
          return;
        }

        rowCount += 1;
      });

      stream.on("end", () => {
        if (!finished) {
          finalize({ early: false });
        }
      });

      stream.on("error", err => {
        if (finished) return;
        finished = true;
        res.off("close", onResponseClose);
        if (!stream.destroyed) stream.destroy();
        destroyConn();

        recordQueryMetric({
          reqId: req.id,
          endpoint: "table_export",
          tableId: t.id,
          connectionId: t.connection_id,
          durationMs: Number((process.hrtime.bigint() - exportStarted) / 1000000n),
          usedCursor: false,
          filtersCount: spec.filters.length + (spec.search ? 1 : 0),
          ok: false,
          errorCode: err.code || "EXPORT_STREAM_ERROR"
        });

        if (!headersFlushed) {
          handleSourceTableError(err, req, res, connRow).then(resolve, resolve);
          return;
        }

        logger.error("Stream interrupted mid-export", {
          reqId: req.id,
          tableId: id,
          rowCount,
          message: err.message
        });
        try {
          if (format === "json") {
            res.end(`],"truncated":true,"count":${rowCount}}`);
          } else {
            res.end();
          }
        } catch {}
        resolve();
      });
    });
  }));

  return router;
}

module.exports = { createTablesRouter };
