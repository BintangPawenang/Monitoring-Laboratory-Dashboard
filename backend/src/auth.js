const { SignJWT, jwtVerify } = require("jose");
const bcrypt = require("bcryptjs");
const pool = require("./core-db");
const { jwtSecret, cookieSecure, userCacheTtlMs, queryLabAllowAllUsers } = require("./config");

const secret = new TextEncoder().encode(jwtSecret);
const userCache = new Map();

function invalidateUserCache(userId) {
  if (userId === undefined || userId === null) {
    userCache.clear();
    return;
  }
  userCache.delete(String(userId));
}

function pruneUserCache() {
  const now = Date.now();
  for (const [key, entry] of userCache.entries()) {
    if (!entry || entry.expiresAt <= now) {
      userCache.delete(key);
    }
  }
}

function getAllowedConnectionIds(user) {
  if (!user || user.role === "admin" || !user.restrict_connections) {
    return null;
  }
  return Array.isArray(user.allowedConnectionIds) ? user.allowedConnectionIds : [];
}

function canAccessConnection(user, connectionId) {
  const allowed = getAllowedConnectionIds(user);
  if (allowed === null) return true;
  const numId = Number(connectionId);
  return Number.isInteger(numId) && allowed.includes(numId);
}

async function issueToken(user) {
  return new SignJWT({
    username: user.username,
    role: user.role,
    tv: Number(user.token_version || 1)
  })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(String(user.id))
    .setIssuedAt()
    .setExpirationTime("8h")
    .sign(secret);
}

async function readValidSessionFromCookie(req) {
  try {
    const token = req.cookies?.viewer_session;
    if (!token) return null;
    const { payload } = await jwtVerify(token, secret);
    const id = Number(payload.sub);
    if (!Number.isInteger(id) || id <= 0) return null;
    const [rows] = await pool.execute(
      "SELECT id, active, token_version FROM users WHERE id = ? LIMIT 1",
      [id]
    );
    const userRow = rows[0] || null;
    if (!userRow || !userRow.active) return null;
    if (Number(payload.tv || 1) !== Number(userRow.token_version || 1)) return null;
    return id;
  } catch {
    return null;
  }
}

async function bumpTokenVersion(userId) {
  if (!userId) return;
  await pool.execute("UPDATE users SET token_version = token_version + 1 WHERE id = ?", [userId]);
  invalidateUserCache(userId);
}

async function loadUserWithAccess(userId) {
  const [rows] = await pool.execute(
    "SELECT id, username, role, active, token_version, restrict_connections, can_run_sql FROM users WHERE id = ? LIMIT 1",
    [userId]
  );
  const raw = rows[0] || null;
  if (!raw || !raw.active) return raw;

  const restricted = raw.role !== "admin" && Boolean(raw.restrict_connections);
  let allowedConnectionIds = null;
  if (restricted) {
    const [accessRows] = await pool.execute(
      "SELECT connection_id FROM user_connection_access WHERE user_id = ?",
      [raw.id]
    );
    allowedConnectionIds = accessRows.map(r => Number(r.connection_id));
  }

  return {
    ...raw,
    restrict_connections: Boolean(raw.restrict_connections),
    can_run_sql: raw.role === "admin" || Boolean(raw.can_run_sql) || queryLabAllowAllUsers,
    allowedConnectionIds
  };
}

async function authRequired(req, res, next) {
  try {
    const token = req.cookies?.viewer_session;
    if (!token) return res.status(401).json({ error: "Autentikasi diperlukan." });
    const { payload } = await jwtVerify(token, secret);
    const cacheKey = String(payload.sub);
    const useCache = userCacheTtlMs > 0;
    const cached = useCache ? userCache.get(cacheKey) : null;
    let userRow = null;

    if (cached && cached.expiresAt > Date.now()) {
      userRow = cached.user;
    } else {
      userRow = await loadUserWithAccess(payload.sub);
      if (useCache) {
        if (userRow && userRow.active) {
          if (userCache.size > 500) userCache.clear();
          userCache.set(cacheKey, { user: userRow, expiresAt: Date.now() + userCacheTtlMs });
        } else {
          userCache.delete(cacheKey);
        }
      }
    }

    if (!userRow || !userRow.active) {
      return res.status(401).json({ error: "Akun tidak aktif atau tidak tersedia." });
    }
    if (Number(payload.tv || 1) !== Number(userRow.token_version || 1)) {
      userCache.delete(cacheKey);
      return res.status(401).json({ error: "Sesi telah dicabut. Silakan masuk kembali." });
    }
    req.user = userRow;
    next();
  } catch {
    res.status(401).json({ error: "Sesi telah berakhir. Silakan masuk kembali." });
  }
}

function adminRequired(req, res, next) {
  if (req.user?.role !== "admin") return res.status(403).json({ error: "Akses admin diperlukan." });
  next();
}

function setSession(res, token) {
  res.cookie("viewer_session", token, {
    httpOnly: true,
    secure: cookieSecure,
    sameSite: "strict",
    maxAge: 8 * 60 * 60 * 1000,
    path: "/"
  });
}

function clearSession(res) {
  res.clearCookie("viewer_session", {
    httpOnly: true,
    secure: cookieSecure,
    sameSite: "strict",
    path: "/"
  });
}

async function seedAdmin() {
  const username = process.env.ADMIN_USERNAME || "admin";
  const password = process.env.ADMIN_PASSWORD;
  if (!password) throw new Error("Set ADMIN_PASSWORD before starting the API.");
  const [rows] = await pool.execute("SELECT id FROM users WHERE username = ?", [username]);
  if (!rows.length) {
    const hash = await bcrypt.hash(password, 12);
    await pool.execute("INSERT INTO users (username, password_hash, role) VALUES (?, ?, 'admin')", [username, hash]);
    console.log(`Initial admin created: ${username}. Change its password via Change Password after login.`);
  }
}

module.exports = {
  authRequired,
  adminRequired,
  issueToken,
  setSession,
  clearSession,
  seedAdmin,
  invalidateUserCache,
  pruneUserCache,
  getAllowedConnectionIds,
  canAccessConnection,
  bumpTokenVersion,
  readValidSessionFromCookie,
  readUserIdFromCookie: readValidSessionFromCookie
};
