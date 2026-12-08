const { z } = require("zod");

const CONNECTIVITY_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "PROTOCOL_CONNECTION_LOST",
  "PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR",
  "PROTOCOL_ENQUEUE_AFTER_QUIT",
  "ER_SERVER_SHUTDOWN",
  "ER_ACCESS_DENIED_ERROR",
  "ER_HOST_NOT_PRIVILEGED",
  "ER_CON_COUNT_ERROR",
  "HANDSHAKE_NO_SSL_SUPPORT",
  "HANDSHAKE_SSL_ERROR",
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_TLS_CERT_ALTNAME_INVALID"
]);

function parsePositiveIntId(raw) {
  const parsed = z.coerce.number().int().positive().safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function parseBoundedInt(raw, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const str = String(raw ?? "").trim();
  if (!/^\d+$/.test(str)) return null;
  const n = Number(str);
  if (!Number.isSafeInteger(n) || n < min || n > max) return null;
  return n;
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, ch => `\\${ch}`);
}

function isConnectivityError(err) {
  if (!err) return false;
  if (CONNECTIVITY_ERROR_CODES.has(err.code)) return true;
  if (err.fatal === true && err.code !== "PROTOCOL_SEQUENCE_TIMEOUT") return true;
  return false;
}

function csrfOriginGuard(allowedOrigin) {
  const expected = String(allowedOrigin || "").trim().replace(/\/+$/, "");
  const mutating = new Set(["POST", "PUT", "PATCH", "DELETE"]);

  return (req, res, next) => {
    if (!mutating.has(req.method)) return next();

    const origin = req.headers.origin;
    if (origin) {
      const normalized = String(origin).trim().replace(/\/+$/, "");
      if (normalized !== expected) {
        return res.status(403).json({ error: "Origin tidak diizinkan." });
      }
    }

    if (req.headers["sec-fetch-site"] === "cross-site") {
      return res.status(403).json({ error: "Permintaan cross-site tidak diizinkan." });
    }

    if (!origin && req.headers.referer) {
      try {
        const refOrigin = new URL(String(req.headers.referer)).origin.replace(/\/+$/, "");
        if (refOrigin !== expected) {
          return res.status(403).json({ error: "Referer tidak diizinkan." });
        }
      } catch {
        return res.status(403).json({ error: "Referer tidak diizinkan." });
      }
    }

    if (req.cookies?.viewer_session && req.headers["x-requested-with"] !== "DBViewer") {
      return res.status(403).json({ error: "Header keamanan permintaan (X-Requested-With) tidak valid." });
    }

    next();
  };
}

function formatClientDbError(user, fallbackMessage, err) {
  if (user?.role === "admin" && err?.message) {
    return `${fallbackMessage}: ${err.message}`;
  }
  return fallbackMessage;
}

const asyncRoute = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

module.exports = {
  parsePositiveIntId,
  parseBoundedInt,
  escapeLike,
  isConnectivityError,
  csrfOriginGuard,
  formatClientDbError,
  asyncRoute
};
