const express = require("express");
const { z } = require("zod");
const pool = require("../core-db");
const { adminRequired, canAccessConnection } = require("../auth");
const { sensitiveDenyTables } = require("../config");
const { isTableDeniedForUser } = require("../privacy");
const { getConnectionRow } = require("../connections");
const { logActivity } = require("../activity");
const { asyncRoute, parsePositiveIntId } = require("../middleware/validate");

function createDictionaryRouter({ adminMutationLimiter }) {
  const router = express.Router();
  const writeLimiters = adminMutationLimiter ? [adminMutationLimiter] : [];

  router.get("/dictionary", asyncRoute(async (req, res) => {
    const rawTableId = req.query.tableId;
    const rawConnId = req.query.connectionId;

    if (rawTableId !== undefined && rawTableId !== "") {
      const tableId = parsePositiveIntId(rawTableId);
      if (!tableId) {
        return res.status(400).json({ error: "ID tabel tidak valid." });
      }
      const [rows] = await pool.execute(
        `SELECT t.id, t.table_name, d.schema_name, d.connection_id
         FROM discovered_tables t
         JOIN discovered_databases d ON d.id = t.database_id
         WHERE t.id = ? LIMIT 1`,
        [tableId]
      );
      if (!rows.length) {
        return res.status(404).json({ error: "Tabel tidak ditemukan." });
      }
      const tbl = rows[0];
      if (!canAccessConnection(req.user, tbl.connection_id)) {
        return res.status(403).json({ error: "Anda tidak memiliki akses ke server tabel ini." });
      }
      if (isTableDeniedForUser(tbl.schema_name, tbl.table_name, req.user, sensitiveDenyTables)) {
        return res.status(403).json({ error: "Tabel ini dibatasi oleh kebijakan privasi data." });
      }
      const [entries] = await pool.execute(
        `SELECT id, connection_id, schema_name, table_name, column_name, description, unit, metric_formula, updated_by, updated_at
         FROM data_dictionary
         WHERE connection_id = ? AND schema_name = ? AND table_name = ?
         ORDER BY column_name ASC`,
        [tbl.connection_id, tbl.schema_name, tbl.table_name]
      );
      return res.json({ entries });
    }

    const connectionId = parsePositiveIntId(rawConnId);
    if (!connectionId) {
      return res.status(400).json({ error: "Parameter tableId atau connectionId yang valid wajib diisi." });
    }
    if (!canAccessConnection(req.user, connectionId)) {
      return res.status(403).json({ error: "Anda tidak memiliki akses ke server koneksi ini." });
    }

    const schemaName = typeof req.query.schemaName === "string" ? req.query.schemaName.trim().slice(0, 128) : "";
    const tableName = typeof req.query.tableName === "string" ? req.query.tableName.trim().slice(0, 128) : "";
    if (schemaName && tableName && isTableDeniedForUser(schemaName, tableName, req.user, sensitiveDenyTables)) {
      return res.status(403).json({ error: "Tabel ini dibatasi oleh kebijakan privasi data." });
    }

    let sql = `SELECT id, connection_id, schema_name, table_name, column_name, description, unit, metric_formula, updated_by, updated_at
               FROM data_dictionary WHERE connection_id = ?`;
    const params = [connectionId];
    if (schemaName) {
      sql += " AND schema_name = ?";
      params.push(schemaName);
    }
    if (tableName) {
      sql += " AND table_name = ?";
      params.push(tableName);
    }
    sql += " ORDER BY schema_name ASC, table_name ASC, column_name ASC";

    const [entries] = await pool.execute(sql, params);
    const filtered = entries.filter(
      e => !isTableDeniedForUser(e.schema_name, e.table_name, req.user, sensitiveDenyTables)
    );
    res.json({ entries: filtered });
  }));

  router.put("/dictionary", adminRequired, ...writeLimiters, asyncRoute(async (req, res) => {
    const schema = z.object({
      connectionId: z.coerce.number().int().positive(),
      schemaName: z.string().trim().min(1).max(128),
      tableName: z.string().trim().min(1).max(128),
      columnName: z.string().trim().max(128).optional().default(""),
      description: z.string().trim().max(1000).optional().default(""),
      unit: z.string().trim().max(64).optional().default(""),
      metricFormula: z.string().trim().max(500).optional().default("")
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Payload kamus data tidak valid." });
    }

    const { connectionId, schemaName, tableName, columnName, description, unit, metricFormula } = parsed.data;
    await getConnectionRow(connectionId);

    if (!description && !unit && !metricFormula) {
      await pool.execute(
        `DELETE FROM data_dictionary
         WHERE connection_id = ? AND schema_name = ? AND table_name = ? AND column_name = ?`,
        [connectionId, schemaName, tableName, columnName]
      );
      await logActivity({
        userId: req.user.id,
        action: "UPDATE_DATA_DICTIONARY",
        connectionId,
        details: { schemaName, tableName, columnName, removed: true },
        ip: req.ip
      });
      return res.json({ ok: true, deleted: true, entry: null });
    }

    await pool.execute(
      `INSERT INTO data_dictionary
        (connection_id, schema_name, table_name, column_name, description, unit, metric_formula, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         description = VALUES(description),
         unit = VALUES(unit),
         metric_formula = VALUES(metric_formula),
         updated_by = VALUES(updated_by)`,
      [connectionId, schemaName, tableName, columnName, description, unit, metricFormula, req.user.username]
    );

    const [savedRows] = await pool.execute(
      `SELECT id, connection_id, schema_name, table_name, column_name, description, unit, metric_formula, updated_by, updated_at
       FROM data_dictionary
       WHERE connection_id = ? AND schema_name = ? AND table_name = ? AND column_name = ?
       LIMIT 1`,
      [connectionId, schemaName, tableName, columnName]
    );

    await logActivity({
      userId: req.user.id,
      action: "UPDATE_DATA_DICTIONARY",
      connectionId,
      details: { schemaName, tableName, columnName, unit },
      ip: req.ip
    });

    res.json({ ok: true, deleted: false, entry: savedRows[0] || null });
  }));

  return router;
}

module.exports = { createDictionaryRouter };
