const express = require("express");
const { z } = require("zod");
const pool = require("../core-db");
const { logActivity, clearServerAlarmAcks } = require("../activity");
const {
  adminRequired,
  getAllowedConnectionIds,
  canAccessConnection,
  invalidateUserCache
} = require("../auth");
const {
  QUERY_TIMEOUT_MS,
  getPool,
  getConnectionRow,
  testConnection,
  discover,
  closePool,
  resetPool,
  markConnectionDeleted,
  awaitInFlightDiscover,
  encrypt,
  markConnectionStatus
} = require("../connections");
const { decrypt } = require("../crypto");
const { asyncRoute, parsePositiveIntId, formatClientDbError } = require("../middleware/validate");

function sanitizeConnectionForUser(row, user) {
  if (user?.role === "admin") return row;
  return {
    ...row,
    host: null,
    port: null,
    mysql_username: null,
    last_error: row.last_error ? "Gangguan koneksi ke server sumber." : null
  };
}

function isAckVisibleForAllowed(fingerprint, allowedSet) {
  const fp = String(fingerprint || "");
  if (!fp.includes("srv:")) return true;
  const tokens = fp.split("|").filter(t => t.startsWith("srv:"));
  return tokens.some(t =>
    t
      .slice(4)
      .split(",")
      .some(idStr => allowedSet.has(Number(idStr)))
  );
}

async function fetchBootstrapData(user) {
  const allowedIds = getAllowedConnectionIds(user);
  const allowedSet = allowedIds !== null ? new Set(allowedIds) : null;

  const [tableCountPromise, [allConnections], [allDatabases], [ackRows]] = await Promise.all([
    allowedIds === null
      ? pool.query("SELECT COUNT(*) total FROM discovered_tables").then(([r]) => Number(r[0]?.total || 0))
      : allowedIds.length === 0
        ? Promise.resolve(0)
        : pool
            .query(
              `SELECT COUNT(*) total
               FROM discovered_tables t
               JOIN discovered_databases d ON d.id = t.database_id
               WHERE d.connection_id IN (?)`,
              [allowedIds]
            )
            .then(([r]) => Number(r[0]?.total || 0)),
    pool.query(
      "SELECT id,connection_name,host,port,mysql_username,ssl_enabled,status,last_discovered_at,last_error,created_at FROM server_connections ORDER BY id DESC"
    ),
    pool.query(
      `SELECT d.id,d.schema_name,d.last_seen_at,c.id connection_id,c.connection_name,c.status connection_status
       FROM discovered_databases d JOIN server_connections c ON c.id=d.connection_id
       ORDER BY c.connection_name,d.schema_name`
    ),
    pool.query(
      "SELECT fingerprint, priority, reason, note, acknowledged_by, acknowledged_at FROM alarm_acknowledgments ORDER BY acknowledged_at DESC LIMIT 50"
    )
  ]);

  const connections = allowedSet
    ? allConnections.filter(c => allowedSet.has(Number(c.id)))
    : allConnections;
  const databases = allowedSet
    ? allDatabases.filter(d => allowedSet.has(Number(d.connection_id)))
    : allDatabases;

  const alarmAcks = {};
  for (const row of ackRows) {
    if (allowedSet && !isAckVisibleForAllowed(row.fingerprint, allowedSet)) {
      continue;
    }
    alarmAcks[row.fingerprint] = {
      fingerprint: row.fingerprint,
      priority: row.priority,
      reason: row.reason,
      note: row.note || "",
      acknowledgedBy: row.acknowledged_by,
      acknowledgedAt: row.acknowledged_at
    };
  }

  return {
    stats: {
      connections: connections.length,
      connected: connections.filter(c => c.status === "connected").length,
      errored: connections.filter(c => c.status === "error").length,
      databases: databases.length,
      tables: tableCountPromise
    },
    connections: connections.map(c => sanitizeConnectionForUser(c, user)),
    databases,
    alarmAcks
  };
}

function createConnectionsRouter({ adminMutationLimiter }) {
  const router = express.Router();

  router.get("/bootstrap", asyncRoute(async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(await fetchBootstrapData(req.user));
  }));

  router.get("/dashboard/stats", asyncRoute(async (req, res) => {
    const allowedIds = getAllowedConnectionIds(req.user);
    if (allowedIds !== null && allowedIds.length === 0) {
      return res.json({
        connections: 0,
        connected: 0,
        errored: 0,
        databases: 0,
        tables: 0
      });
    }

    if (allowedIds === null) {
      const [[[connStats]], [[dbStats]], [[tableStats]]] = await Promise.all([
        pool.query(
          "SELECT COUNT(*) total, SUM(status = 'connected') connected, SUM(status = 'error') errored FROM server_connections"
        ),
        pool.query("SELECT COUNT(*) total FROM discovered_databases"),
        pool.query("SELECT COUNT(*) total FROM discovered_tables")
      ]);
      return res.json({
        connections: Number(connStats.total || 0),
        connected: Number(connStats.connected || 0),
        errored: Number(connStats.errored || 0),
        databases: Number(dbStats.total || 0),
        tables: Number(tableStats.total || 0)
      });
    }

    const [[[connStats]], [[dbStats]], [[tableStats]]] = await Promise.all([
      pool.query(
        "SELECT COUNT(*) total, SUM(status = 'connected') connected, SUM(status = 'error') errored FROM server_connections WHERE id IN (?)",
        [allowedIds]
      ),
      pool.query("SELECT COUNT(*) total FROM discovered_databases WHERE connection_id IN (?)", [allowedIds]),
      pool.query(
        `SELECT COUNT(*) total
         FROM discovered_tables t
         JOIN discovered_databases d ON d.id = t.database_id
         WHERE d.connection_id IN (?)`,
        [allowedIds]
      )
    ]);
    res.json({
      connections: Number(connStats.total || 0),
      connected: Number(connStats.connected || 0),
      errored: Number(connStats.errored || 0),
      databases: Number(dbStats.total || 0),
      tables: Number(tableStats.total || 0)
    });
  }));

  router.get("/connections", asyncRoute(async (req, res) => {
    const allowedIds = getAllowedConnectionIds(req.user);
    if (allowedIds !== null && allowedIds.length === 0) {
      return res.json([]);
    }
    const [rows] = allowedIds === null
      ? await pool.query(
          "SELECT id,connection_name,host,port,mysql_username,ssl_enabled,status,last_discovered_at,last_error,created_at FROM server_connections ORDER BY id DESC"
        )
      : await pool.query(
          "SELECT id,connection_name,host,port,mysql_username,ssl_enabled,status,last_discovered_at,last_error,created_at FROM server_connections WHERE id IN (?) ORDER BY id DESC",
          [allowedIds]
        );
    res.json(rows.map(r => sanitizeConnectionForUser(r, req.user)));
  }));

  router.post("/connections", adminRequired, adminMutationLimiter, asyncRoute(async (req, res) => {
    const schema = z.object({
      connectionName: z.string().trim().min(2).max(120),
      host: z.string().trim().min(1).max(255),
      port: z.coerce.number().int().min(1).max(65535).default(3306),
      username: z.string().trim().min(1).max(120),
      password: z.string().min(1),
      sslEnabled: z.boolean().default(false)
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Detail koneksi tidak valid." });

    const { connectionName, host, port, username, password, sslEnabled } = parsed.data;
    const [dups] = await pool.execute(
      `SELECT id FROM server_connections
       WHERE LOWER(connection_name) = LOWER(?)
          OR (LOWER(host) = LOWER(?) AND port = ? AND mysql_username = ?)
       LIMIT 1`,
      [connectionName, host, port, username]
    );
    if (dups.length) {
      return res.status(409).json({
        error: "Nama koneksi atau kombinasi host:port dan username MySQL sudah terdaftar."
      });
    }

    let grantInfo = null;
    try {
      grantInfo = await testConnection({ host, port, username, password, sslEnabled });
    } catch (err) {
      return res.status(400).json({ error: `Gagal terhubung ke MySQL sumber: ${err.message}` });
    }

    let insertId = null;
    try {
      const [result] = await pool.execute(
        `INSERT INTO server_connections
          (connection_name,host,port,mysql_username,password_encrypted,ssl_enabled,status)
         VALUES (?,?,?,?,?,?,'connected')`,
        [connectionName, host, port, username, encrypt(password), sslEnabled ? 1 : 0]
      );
      insertId = result.insertId;
    } catch (err) {
      if (err.code === "ER_DUP_ENTRY") {
        return res.status(409).json({
          error: "Nama koneksi atau kombinasi host:port dan username MySQL sudah terdaftar."
        });
      }
      throw err;
    }

    let discoveryError = null;
    try {
      await discover(insertId);
    } catch (err) {
      discoveryError = err.message;
    }

    const warnings = [];
    if (grantInfo?.hasWritePrivileges) {
      warnings.push(
        `Peringatan: akun MySQL ini memiliki hak tulis (${grantInfo.writePrivileges.join(", ")}). Gunakan akun khusus baca-saja (SELECT, SHOW VIEW).`
      );
    }
    if (discoveryError) {
      warnings.push(`Discovery awal gagal: ${discoveryError}`);
    }

    await logActivity({
      userId: req.user.id,
      action: "ADD_CONNECTION",
      connectionId: insertId,
      details: {
        connectionName,
        host,
        port,
        sslEnabled,
        hasWritePrivileges: Boolean(grantInfo?.hasWritePrivileges),
        ...(discoveryError ? { discoveryError } : {})
      },
      ip: req.ip
    });

    res.status(201).json({
      id: insertId,
      message: discoveryError
        ? "Koneksi ditambahkan, namun discovery awal gagal. Silakan coba discovery ulang."
        : "Koneksi ditambahkan dan discovery selesai.",
      ...(warnings.length ? { warning: warnings.join(" ") } : {})
    });
  }));

  router.put("/connections/:id", adminRequired, adminMutationLimiter, asyncRoute(async (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "ID koneksi tidak valid." });

    const schema = z.object({
      connectionName: z.string().trim().min(2).max(120),
      host: z.string().trim().min(1).max(255),
      port: z.coerce.number().int().min(1).max(65535).default(3306),
      username: z.string().trim().min(1).max(120),
      password: z.string().optional().default(""),
      sslEnabled: z.boolean().default(false)
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Detail koneksi tidak valid." });

    const existing = await getConnectionRow(id);
    const { connectionName, host, port, username, password, sslEnabled } = parsed.data;

    const [dups] = await pool.execute(
      `SELECT id FROM server_connections
       WHERE id <> ?
         AND (LOWER(connection_name) = LOWER(?)
              OR (LOWER(host) = LOWER(?) AND port = ? AND mysql_username = ?))
       LIMIT 1`,
      [id, connectionName, host, port, username]
    );
    if (dups.length) {
      return res.status(409).json({
        error: "Nama koneksi atau kombinasi host:port dan username MySQL sudah digunakan koneksi lain."
      });
    }

    const effectivePassword = password ? password : decrypt(existing.password_encrypted);

    let grantInfo = null;
    try {
      grantInfo = await testConnection({ host, port, username, password: effectivePassword, sslEnabled });
    } catch (err) {
      return res.status(400).json({ error: `Gagal terhubung ke MySQL sumber: ${err.message}` });
    }

    const encryptedPass = password ? encrypt(password) : existing.password_encrypted;
    try {
      await pool.execute(
        `UPDATE server_connections
         SET connection_name = ?, host = ?, port = ?, mysql_username = ?, password_encrypted = ?, ssl_enabled = ?, status = 'connected', last_error = NULL
         WHERE id = ?`,
        [connectionName, host, port, username, encryptedPass, sslEnabled ? 1 : 0, id]
      );
    } catch (err) {
      if (err.code === "ER_DUP_ENTRY") {
        return res.status(409).json({
          error: "Nama koneksi atau kombinasi host:port dan username MySQL sudah digunakan koneksi lain."
        });
      }
      throw err;
    }

    await awaitInFlightDiscover(id);
    await resetPool(id);
    let discoveryError = null;
    try {
      await discover(id);
    } catch (err) {
      discoveryError = err.message;
    }

    const warnings = [];
    if (grantInfo?.hasWritePrivileges) {
      warnings.push(
        `Peringatan: akun MySQL ini memiliki hak tulis (${grantInfo.writePrivileges.join(", ")}). Gunakan akun khusus baca-saja (SELECT, SHOW VIEW).`
      );
    }
    if (discoveryError) {
      warnings.push(`Discovery ulang gagal: ${discoveryError}`);
    }

    await logActivity({
      userId: req.user.id,
      action: "UPDATE_CONNECTION",
      connectionId: id,
      details: {
        connectionName,
        host,
        port,
        sslEnabled,
        hasWritePrivileges: Boolean(grantInfo?.hasWritePrivileges),
        ...(discoveryError ? { discoveryError } : {})
      },
      ip: req.ip
    });

    res.json({
      ok: true,
      message: discoveryError
        ? "Koneksi diperbarui, namun discovery ulang gagal. Silakan coba discovery ulang."
        : "Koneksi diperbarui dan discovery selesai.",
      ...(warnings.length ? { warning: warnings.join(" ") } : {})
    });
  }));

  router.post("/connections/:id/test", adminRequired, adminMutationLimiter, asyncRoute(async (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "ID koneksi tidak valid." });

    const row = await getConnectionRow(id);
    const p = getPool(row);
    try {
      await p.query({ sql: "SELECT 1", timeout: QUERY_TIMEOUT_MS });
      await markConnectionStatus(row.id, "connected", null);
      await logActivity({
        userId: req.user.id,
        action: "TEST_CONNECTION",
        connectionId: row.id,
        details: { ok: true, connectionName: row.connection_name },
        ip: req.ip
      });
      res.json({ ok: true });
    } catch (err) {
      await markConnectionStatus(row.id, "error", err.message);
      await logActivity({
        userId: req.user.id,
        action: "TEST_CONNECTION",
        connectionId: row.id,
        details: { ok: false, connectionName: row.connection_name, error: err.message },
        ip: req.ip
      });
      res.status(400).json({
        error: formatClientDbError(req.user, "Tes koneksi gagal", err)
      });
    }
  }));

  router.post("/connections/:id/discover", adminRequired, adminMutationLimiter, asyncRoute(async (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "ID koneksi tidak valid." });

    const result = await discover(id);
    await logActivity({
      userId: req.user.id,
      action: "DISCOVER_CONNECTION",
      connectionId: id,
      details: result,
      ip: req.ip
    });
    res.json(result);
  }));

  router.delete("/connections/:id", adminRequired, adminMutationLimiter, asyncRoute(async (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "ID koneksi tidak valid." });

    const row = await getConnectionRow(id);
    markConnectionDeleted(row.id);
    await awaitInFlightDiscover(row.id);
    await closePool(row.id);
    await pool.execute("DELETE FROM server_connections WHERE id = ?", [row.id]);
    await clearServerAlarmAcks(row.id);
    invalidateUserCache();
    await logActivity({
      userId: req.user.id,
      action: "DELETE_CONNECTION",
      details: { connectionId: row.id, connectionName: row.connection_name, host: row.host, port: row.port },
      ip: req.ip
    });
    res.json({ ok: true });
  }));

  router.get("/connections/:id/databases", asyncRoute(async (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "ID koneksi tidak valid." });
    if (!canAccessConnection(req.user, id)) {
      return res.status(403).json({ error: "Anda tidak memiliki akses ke koneksi server ini." });
    }

    const [rows] = await pool.execute(
      `SELECT d.id,d.schema_name,d.last_seen_at,c.connection_name,c.id connection_id,c.status connection_status
       FROM discovered_databases d JOIN server_connections c ON c.id=d.connection_id
       WHERE c.id=? ORDER BY d.schema_name`,
      [id]
    );
    res.json(rows);
  }));

  return router;
}

module.exports = { createConnectionsRouter, fetchBootstrapData };
