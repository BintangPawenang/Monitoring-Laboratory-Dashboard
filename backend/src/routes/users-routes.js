const express = require("express");
const bcrypt = require("bcryptjs");
const { z } = require("zod");
const pool = require("../core-db");
const { logActivity } = require("../activity");
const { adminRequired, bumpTokenVersion, invalidateUserCache } = require("../auth");
const {
  asyncRoute,
  parsePositiveIntId,
  parseBoundedInt,
  escapeLike
} = require("../middleware/validate");

function isValidIsoDate(str) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [y, m, d] = str.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

async function mutateUserWithLastAdminGuard(targetId, { checksLastAdmin, applyMutation }) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [activeAdmins] = await conn.execute(
      "SELECT id FROM users WHERE role = 'admin' AND active = 1 FOR UPDATE"
    );
    const [targetRows] = await conn.execute(
      "SELECT id, username, role, active FROM users WHERE id = ? FOR UPDATE",
      [targetId]
    );
    const target = targetRows[0] || null;
    if (!target) {
      await conn.rollback();
      return { status: 404, error: "User tidak ditemukan." };
    }

    if (
      checksLastAdmin &&
      target.role === "admin" &&
      Boolean(target.active) &&
      activeAdmins.length <= 1
    ) {
      await conn.rollback();
      return {
        status: 409,
        code: "LAST_ADMIN_PROTECTED",
        error: "Minimal harus tersisa 1 akun admin aktif di sistem."
      };
    }

    await applyMutation(conn, target);
    await conn.commit();
    return { status: 200, target };
  } catch (err) {
    try {
      await conn.rollback();
    } catch {}
    throw err;
  } finally {
    conn.release();
  }
}

function createUsersRouter({ adminMutationLimiter, alarmAckLimiter }) {
  const router = express.Router();
  const ackLimiters = alarmAckLimiter ? [alarmAckLimiter] : [];

  router.get("/users", adminRequired, asyncRoute(async (req, res) => {
    const [[rows], [accessRows]] = await Promise.all([
      pool.query(
        "SELECT id,username,role,active,restrict_connections,can_run_sql,created_at FROM users ORDER BY id DESC"
      ),
      pool.query("SELECT user_id, connection_id FROM user_connection_access")
    ]);

    const accessMap = new Map();
    for (const a of accessRows) {
      const uid = Number(a.user_id);
      if (!accessMap.has(uid)) accessMap.set(uid, []);
      accessMap.get(uid).push(Number(a.connection_id));
    }

    res.json(
      rows.map(u => ({
        ...u,
        restrict_connections: Boolean(u.restrict_connections),
        can_run_sql: u.role === "admin" || Boolean(u.can_run_sql),
        allowed_connection_ids: accessMap.get(Number(u.id)) || []
      }))
    );
  }));

  router.post("/users", adminRequired, adminMutationLimiter, asyncRoute(async (req, res) => {
    const parsed = z.object({
      username: z.string().trim().min(3).max(80),
      password: z.string().min(12).max(72),
      role: z.enum(["admin", "user"])
    }).safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Username minimal 3 karakter dan password 12 hingga 72 karakter." });
    }
    const hash = await bcrypt.hash(parsed.data.password, 12);
    try {
      const [result] = await pool.execute(
        "INSERT INTO users (username,password_hash,role) VALUES (?,?,?)",
        [parsed.data.username, hash, parsed.data.role]
      );
      await logActivity({
        userId: req.user.id,
        action: "CREATE_USER",
        details: { targetUserId: result.insertId, username: parsed.data.username, role: parsed.data.role },
        ip: req.ip
      });
      res.status(201).json({ ok: true, id: result.insertId });
    } catch (err) {
      if (err.code === "ER_DUP_ENTRY") {
        return res.status(409).json({ error: "Username sudah digunakan." });
      }
      throw err;
    }
  }));

  router.patch("/users/:id/status", adminRequired, adminMutationLimiter, asyncRoute(async (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "ID user tidak valid." });

    const parsed = z.object({ active: z.boolean() }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Status aktif harus berupa boolean." });
    if (id === Number(req.user.id)) {
      return res.status(400).json({ error: "Anda tidak dapat menonaktifkan akun sendiri." });
    }

    const outcome = await mutateUserWithLastAdminGuard(id, {
      checksLastAdmin: !parsed.data.active,
      async applyMutation(conn) {
        if (!parsed.data.active) {
          await conn.execute(
            "UPDATE users SET active = 0, token_version = token_version + 1 WHERE id = ?",
            [id]
          );
        } else {
          await conn.execute("UPDATE users SET active = 1 WHERE id = ?", [id]);
        }
      }
    });
    if (outcome.status !== 200) {
      return res.status(outcome.status).json({
        error: outcome.error,
        ...(outcome.code ? { code: outcome.code } : {})
      });
    }

    invalidateUserCache(id);
    await logActivity({
      userId: req.user.id,
      action: "UPDATE_USER_STATUS",
      details: { targetUserId: id, active: parsed.data.active },
      ip: req.ip
    });
    res.json({ ok: true });
  }));

  router.post("/users/:id/reset-password", adminRequired, adminMutationLimiter, asyncRoute(async (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "ID user tidak valid." });
    if (id === Number(req.user.id)) {
      return res.status(400).json({ error: "Gunakan menu Ganti Password untuk mengubah password akun sendiri." });
    }

    const parsed = z.object({ newPassword: z.string().min(12).max(72) }).safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Password baru harus 12 hingga 72 karakter." });
    }

    const hash = await bcrypt.hash(parsed.data.newPassword, 12);
    const [result] = await pool.execute(
      "UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?",
      [hash, id]
    );
    if (!result.affectedRows) return res.status(404).json({ error: "User tidak ditemukan." });

    invalidateUserCache(id);
    await logActivity({
      userId: req.user.id,
      action: "ADMIN_RESET_PASSWORD",
      details: { targetUserId: id },
      ip: req.ip
    });
    res.json({ ok: true });
  }));

  router.patch("/users/:id/role", adminRequired, adminMutationLimiter, asyncRoute(async (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "ID user tidak valid." });
    if (id === Number(req.user.id)) {
      return res.status(400).json({ error: "Anda tidak dapat mengubah peran akun sendiri." });
    }

    const parsed = z.object({ role: z.enum(["admin", "user"]) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Peran (role) tidak valid." });

    const outcome = await mutateUserWithLastAdminGuard(id, {
      checksLastAdmin: parsed.data.role !== "admin",
      async applyMutation(conn) {
        await conn.execute(
          "UPDATE users SET role = ?, token_version = token_version + 1 WHERE id = ?",
          [parsed.data.role, id]
        );
      }
    });
    if (outcome.status !== 200) {
      return res.status(outcome.status).json({
        error: outcome.error,
        ...(outcome.code ? { code: outcome.code } : {})
      });
    }

    invalidateUserCache(id);
    await logActivity({
      userId: req.user.id,
      action: "UPDATE_USER_ROLE",
      details: { targetUserId: id, role: parsed.data.role },
      ip: req.ip
    });
    res.json({ ok: true });
  }));

  router.put("/users/:id/access", adminRequired, adminMutationLimiter, asyncRoute(async (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "ID user tidak valid." });

    const parsed = z.object({
      restrictConnections: z.boolean(),
      connectionIds: z.array(z.coerce.number().int().positive()).max(500).optional().default([]),
      canRunSql: z.boolean().optional()
    }).safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: "Konfigurasi akses server tidak valid." });
    }

    const [userRows] = await pool.execute(
      "SELECT id, username, role, can_run_sql FROM users WHERE id = ? LIMIT 1",
      [id]
    );
    if (!userRows.length) return res.status(404).json({ error: "User tidak ditemukan." });
    if (userRows[0].role === "admin") {
      return res.status(400).json({ error: "Akun admin selalu memiliki akses ke semua server." });
    }

    const nextCanRunSql =
      parsed.data.canRunSql !== undefined
        ? Boolean(parsed.data.canRunSql)
        : Boolean(userRows[0].can_run_sql);

    const uniqueConnIds = parsed.data.restrictConnections
      ? Array.from(new Set(parsed.data.connectionIds.map(Number)))
      : [];

    if (uniqueConnIds.length > 0) {
      const [foundConns] = await pool.query(
        "SELECT id FROM server_connections WHERE id IN (?)",
        [uniqueConnIds]
      );
      if (foundConns.length !== uniqueConnIds.length) {
        return res.status(400).json({ error: "Satu atau lebih ID koneksi tidak ditemukan." });
      }
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.execute("UPDATE users SET restrict_connections = ?, can_run_sql = ? WHERE id = ?", [
        parsed.data.restrictConnections ? 1 : 0,
        nextCanRunSql ? 1 : 0,
        id
      ]);
      await conn.execute("DELETE FROM user_connection_access WHERE user_id = ?", [id]);
      if (uniqueConnIds.length > 0) {
        await conn.query(
          "INSERT INTO user_connection_access (user_id, connection_id) VALUES ?",
          [uniqueConnIds.map(cid => [id, cid])]
        );
      }
      await conn.commit();
    } catch (err) {
      try {
        await conn.rollback();
      } catch {}
      throw err;
    } finally {
      conn.release();
    }

    invalidateUserCache(id);
    await logActivity({
      userId: req.user.id,
      action: "UPDATE_USER_ACCESS",
      details: {
        targetUserId: id,
        username: userRows[0].username,
        restrictConnections: parsed.data.restrictConnections,
        canRunSql: nextCanRunSql,
        connectionIds: uniqueConnIds
      },
      ip: req.ip
    });

    res.json({
      ok: true,
      restrictConnections: parsed.data.restrictConnections,
      canRunSql: nextCanRunSql,
      connectionIds: uniqueConnIds
    });
  }));

  router.delete("/users/:id", adminRequired, adminMutationLimiter, asyncRoute(async (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "ID user tidak valid." });
    if (id === Number(req.user.id)) {
      return res.status(400).json({ error: "Anda tidak dapat menghapus akun sendiri." });
    }

    const outcome = await mutateUserWithLastAdminGuard(id, {
      checksLastAdmin: true,
      async applyMutation(conn) {
        await conn.execute("DELETE FROM users WHERE id = ?", [id]);
      }
    });
    if (outcome.status !== 200) {
      return res.status(outcome.status).json({
        error: outcome.error,
        ...(outcome.code ? { code: outcome.code } : {})
      });
    }

    invalidateUserCache(id);
    await logActivity({
      userId: req.user.id,
      action: "DELETE_USER",
      details: {
        targetUserId: id,
        username: outcome.target.username,
        role: outcome.target.role
      },
      ip: req.ip
    });
    res.json({ ok: true });
  }));

  router.get("/activity", adminRequired, asyncRoute(async (req, res) => {
    let page = 1;
    if (req.query.page !== undefined && req.query.page !== "") {
      const parsedPage = parseBoundedInt(req.query.page, { min: 1, max: 10000 });
      if (!parsedPage) {
        return res.status(400).json({ error: "Parameter halaman log aktivitas tidak valid." });
      }
      page = parsedPage;
    }

    let limit = 50;
    if (req.query.limit !== undefined && req.query.limit !== "") {
      const parsedLimit = parseBoundedInt(req.query.limit, { min: 1, max: 100 });
      if (!parsedLimit) {
        return res.status(400).json({ error: "Parameter limit log aktivitas tidak valid." });
      }
      limit = parsedLimit;
    }

    let tzOffset = null;
    if (req.query.tzOffset !== undefined && req.query.tzOffset !== "") {
      const rawTz = String(req.query.tzOffset).trim();
      if (!/^-?\d+$/.test(rawTz)) {
        return res.status(400).json({ error: "Parameter tzOffset tidak valid." });
      }
      const parsedTz = Number(rawTz);
      if (!Number.isSafeInteger(parsedTz) || parsedTz < -840 || parsedTz > 840) {
        return res.status(400).json({ error: "Parameter tzOffset harus antara -840 dan 840." });
      }
      tzOffset = parsedTz;
    }

    const actionFilter = typeof req.query.action === "string" ? req.query.action.trim().slice(0, 100) : "";
    const usernameFilter = typeof req.query.username === "string" ? req.query.username.trim().slice(0, 80) : "";
    const fromDate = typeof req.query.from === "string" ? req.query.from.trim() : "";
    const toDate = typeof req.query.to === "string" ? req.query.to.trim() : "";

    if (fromDate && !isValidIsoDate(fromDate)) {
      return res.status(400).json({ error: "Format tanggal mulai (from) harus YYYY-MM-DD." });
    }
    if (toDate && !isValidIsoDate(toDate)) {
      return res.status(400).json({ error: "Format tanggal akhir (to) harus YYYY-MM-DD." });
    }
    if (fromDate && toDate && fromDate > toDate) {
      return res.status(400).json({
        error: "Tanggal mulai (from) tidak boleh lebih besar dari tanggal akhir (to)."
      });
    }

    const conditions = [];
    const params = [];

    if (actionFilter) {
      conditions.push("a.action = ?");
      params.push(actionFilter);
    }
    if (usernameFilter) {
      conditions.push("COALESCE(u.username, 'Sistem') LIKE ? ESCAPE '\\\\'");
      params.push(`%${escapeLike(usernameFilter)}%`);
    }
    if (fromDate) {
      if (tzOffset !== null) {
        const [y, m, d] = fromDate.split("-").map(Number);
        const startEpochSec = Math.floor((Date.UTC(y, m - 1, d, 0, 0, 0) + tzOffset * 60000) / 1000);
        conditions.push("a.created_at >= FROM_UNIXTIME(?)");
        params.push(startEpochSec);
      } else {
        conditions.push("a.created_at >= ?");
        params.push(`${fromDate} 00:00:00`);
      }
    }
    if (toDate) {
      if (tzOffset !== null) {
        const [y, m, d] = toDate.split("-").map(Number);
        const endEpochSec = Math.floor((Date.UTC(y, m - 1, d + 1, 0, 0, 0) + tzOffset * 60000) / 1000);
        conditions.push("a.created_at < FROM_UNIXTIME(?)");
        params.push(endEpochSec);
      } else {
        conditions.push("a.created_at < DATE_ADD(?, INTERVAL 1 DAY)");
        params.push(`${toDate} 00:00:00`);
      }
    }

    const whereClause = conditions.length ? ` WHERE ${conditions.join(" AND ")}` : "";
    const offset = (page - 1) * limit;
    const sql = `SELECT a.id,u.username,a.action,a.connection_id,a.details,a.created_at
                 FROM activity_logs a LEFT JOIN users u ON u.id=a.user_id${whereClause}
                 ORDER BY a.id DESC LIMIT ${limit + 1} OFFSET ${offset}`;
    const [rawRows] = await pool.execute(sql, params);
    const hasMore = rawRows.length > limit;
    res.json({
      rows: rawRows.slice(0, limit),
      page,
      limit,
      hasMore
    });
  }));

  router.post("/alarms/acknowledge", ...ackLimiters, asyncRoute(async (req, res) => {
    const parsed = z.object({
      fingerprint: z.string().trim().min(1).max(255).optional(),
      priority: z.enum(["CRITICAL", "HIGH", "MEDIUM"]).optional().default("HIGH"),
      reason: z.string().trim().max(300).optional().default(""),
      note: z.string().trim().max(500).optional().default(""),
      servers: z.array(z.string().max(120)).max(20).optional().default([])
    }).safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ error: "Payload acknowledgment tidak valid." });

    const fp = parsed.data.fingerprint || (
      parsed.data.servers.length
        ? `srv_names:${[...parsed.data.servers].sort().join(",")}`
        : `generic:${parsed.data.reason.slice(0, 80) || "alarm"}`
    );

    await pool.execute(
      `INSERT INTO alarm_acknowledgments
         (fingerprint, priority, reason, note, servers_json, acknowledged_by_user_id, acknowledged_by, acknowledged_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NOW())
       ON DUPLICATE KEY UPDATE
         priority = VALUES(priority),
         reason = VALUES(reason),
         note = VALUES(note),
         servers_json = VALUES(servers_json),
         acknowledged_by_user_id = VALUES(acknowledged_by_user_id),
         acknowledged_by = VALUES(acknowledged_by),
         acknowledged_at = NOW()`,
      [
        fp,
        parsed.data.priority,
        parsed.data.reason,
        parsed.data.note,
        JSON.stringify(parsed.data.servers),
        req.user.id,
        req.user.username
      ]
    );

    const acknowledgedAt = new Date().toISOString();
    await logActivity({
      userId: req.user.id,
      action: "ALARM_ACKNOWLEDGED",
      details: {
        fingerprint: fp,
        priority: parsed.data.priority,
        acknowledgedBy: req.user.username,
        reason: parsed.data.reason,
        note: parsed.data.note,
        servers: parsed.data.servers
      },
      ip: req.ip
    });

    res.json({
      ok: true,
      fingerprint: fp,
      priority: parsed.data.priority,
      reason: parsed.data.reason,
      note: parsed.data.note,
      acknowledgedAt,
      acknowledgedBy: req.user.username
    });
  }));

  return router;
}

module.exports = { createUsersRouter, mutateUserWithLastAdminGuard };
