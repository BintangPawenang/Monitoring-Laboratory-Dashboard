const express = require("express");
const bcrypt = require("bcryptjs");
const { z } = require("zod");
const pool = require("../core-db");
const { queryLabAllowAllUsers } = require("../config");
const { logActivity } = require("../activity");
const {
  authRequired,
  issueToken,
  setSession,
  clearSession,
  invalidateUserCache,
  bumpTokenVersion,
  readValidSessionFromCookie
} = require("../auth");
const { asyncRoute } = require("../middleware/validate");

const DUMMY_PASSWORD_HASH = "$2a$12$auq327P0O0OV0no5pcpZNuZLxkjvXENsivzumpfixHx3xToO7AeQa";

function createAuthRouter({ loginLimiters, loginLimiter, logoutLimiter, changePasswordLimiter }) {
  const router = express.Router();
  const liLimiters = Array.isArray(loginLimiters)
    ? loginLimiters
    : loginLimiter
      ? [loginLimiter]
      : [];
  const loLimiters = logoutLimiter ? [logoutLimiter] : [];
  const cpLimiters = changePasswordLimiter ? [changePasswordLimiter] : [];

  router.post("/auth/login", ...liLimiters, asyncRoute(async (req, res) => {
    const parsed = z.object({
      username: z.string().trim().min(1).max(80),
      password: z.string().min(1).max(72)
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Username dan password wajib diisi." });

    const [rows] = await pool.execute("SELECT * FROM users WHERE username = ? LIMIT 1", [parsed.data.username]);
    const userRow = rows[0] || null;
    const passwordMatches = await bcrypt.compare(
      parsed.data.password,
      userRow ? userRow.password_hash : DUMMY_PASSWORD_HASH
    );

    if (!userRow || !userRow.active || !passwordMatches) {
      await logActivity({
        userId: userRow?.id || null,
        action: "LOGIN_FAILED",
        details: {
          username: parsed.data.username,
          reason: !userRow ? "unknown_user" : !userRow.active ? "inactive_account" : "invalid_password"
        },
        ip: req.ip
      });
      return res.status(401).json({ error: "Username atau password salah." });
    }

    setSession(res, await issueToken(userRow));
    await logActivity({
      userId: userRow.id,
      action: "LOGIN",
      details: { username: userRow.username, role: userRow.role },
      ip: req.ip
    });
    res.json({
      user: {
        id: userRow.id,
        username: userRow.username,
        role: userRow.role,
        can_run_sql: userRow.role === "admin" || Boolean(userRow.can_run_sql) || queryLabAllowAllUsers
      }
    });
  }));

  router.post("/auth/logout", ...loLimiters, asyncRoute(async (req, res) => {
    const userId = await readValidSessionFromCookie(req);
    if (userId) {
      await bumpTokenVersion(userId);
      await logActivity({ userId, action: "LOGOUT", ip: req.ip });
    }
    clearSession(res);
    res.json({ ok: true });
  }));

  router.get("/auth/me", authRequired, (req, res) => {
    res.json({
      user: {
        id: req.user.id,
        username: req.user.username,
        role: req.user.role,
        can_run_sql: Boolean(req.user.can_run_sql)
      }
    });
  });

  router.post("/auth/change-password", authRequired, ...cpLimiters, asyncRoute(async (req, res) => {
    const parsed = z.object({
      currentPassword: z.string().min(1).max(72),
      newPassword: z.string().min(12).max(72)
    }).safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Password baru harus 12 hingga 72 karakter." });
    }
    if (parsed.data.newPassword === parsed.data.currentPassword) {
      return res.status(400).json({ error: "Password baru tidak boleh sama dengan password saat ini." });
    }

    const [rows] = await pool.execute(
      "SELECT id, username, role, password_hash, token_version FROM users WHERE id = ? LIMIT 1",
      [req.user.id]
    );
    if (!rows.length || !(await bcrypt.compare(parsed.data.currentPassword, rows[0].password_hash))) {
      return res.status(400).json({
        error: "Password saat ini tidak sesuai.",
        code: "INVALID_CURRENT_PASSWORD"
      });
    }

    const hash = await bcrypt.hash(parsed.data.newPassword, 12);
    const nextVersion = Number(rows[0].token_version || 1) + 1;
    await pool.execute(
      "UPDATE users SET password_hash = ?, token_version = ? WHERE id = ?",
      [hash, nextVersion, req.user.id]
    );
    invalidateUserCache(req.user.id);
    setSession(res, await issueToken({ ...rows[0], token_version: nextVersion }));
    await logActivity({
      userId: req.user.id,
      action: "CHANGE_PASSWORD",
      details: { username: req.user.username },
      ip: req.ip
    });
    res.json({ ok: true });
  }));

  return router;
}

module.exports = { createAuthRouter };
