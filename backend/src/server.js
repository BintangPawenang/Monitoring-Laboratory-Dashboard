const crypto = require("node:crypto");
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const cookieParser = require("cookie-parser");
const rateLimit = require("express-rate-limit");
const pool = require("./core-db");
const logger = require("./logger");
const { pruneOldActivityLogs, pruneOldAlarmAcks, pruneOldUiEvents } = require("./activity");
const { authRequired, seedAdmin, pruneUserCache } = require("./auth");
const {
  closeAllPools,
  pruneConnectionState,
  startHealthMonitor,
  stopHealthMonitor,
  startDiscoveryScheduler,
  stopDiscoveryScheduler
} = require("./connections");
const { startDataQualityMonitor, stopDataQualityMonitor } = require("./data-quality");
const config = require("./config");
const { port, webOrigin, core } = config;
const { csrfOriginGuard } = require("./middleware/validate");
const { createAuthRouter } = require("./routes/auth-routes");
const { createConnectionsRouter } = require("./routes/connections-routes");
const { createTablesRouter } = require("./routes/tables-routes");
const { createUsersRouter } = require("./routes/users-routes");
const { createDictionaryRouter } = require("./routes/dictionary-routes");
const { createAnalyticsRouter } = require("./routes/analytics-routes");
const { createQueryRouter } = require("./routes/query-routes");

const app = express();

if (process.env.TRUST_PROXY) {
  const parsedProxy = Number(process.env.TRUST_PROXY);
  app.set("trust proxy", Number.isInteger(parsedProxy) ? parsedProxy : true);
}

app.use((req, res, next) => {
  const incomingId = typeof req.headers["x-request-id"] === "string"
    ? req.headers["x-request-id"].trim()
    : "";
  const reqId = /^[a-zA-Z0-9._-]{1,64}$/.test(incomingId) ? incomingId : crypto.randomUUID();
  req.id = reqId;
  res.set("X-Request-Id", reqId);

  const startedAt = process.hrtime.bigint();
  res.on("finish", () => {
    const pathOnly = String(req.originalUrl || req.url || "").split("?")[0];
    if (pathOnly === "/api/health" && res.statusCode < 400) return;
    const durationMs = Number((process.hrtime.bigint() - startedAt) / 1000000n);
    logger.info("http_request", {
      reqId,
      method: req.method,
      path: pathOnly,
      status: res.statusCode,
      durationMs,
      userId: req.user?.id || null,
      ip: req.ip
    });
  });
  next();
});

app.use(helmet());
app.use(cors({
  origin: webOrigin,
  credentials: true,
  exposedHeaders: [
    "Content-Disposition",
    "X-Export-Truncated",
    "X-Export-Max-Rows",
    "X-Export-Max-Bytes",
    "X-Request-Id"
  ]
}));
app.use(express.json({ limit: "100kb" }));
app.use(cookieParser());
app.use("/api", (req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});
app.use("/api", csrfOriginGuard(webOrigin));

const rateLimitMessage = { error: "Terlalu banyak permintaan. Coba lagi sebentar lagi." };
const userKey = req => (req.user?.id ? `u:${req.user.id}` : `ip:${String(req.ip || "local")}`);

const loginIpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: rateLimitMessage
});

const loginAccountLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  keyGenerator: req => {
    const u = String(req.body?.username || "").trim().toLowerCase().slice(0, 80);
    return u ? `acct:${u}` : `ip:${String(req.ip || "local")}`;
  },
  validate: false,
  standardHeaders: true,
  legacyHeaders: false,
  message: rateLimitMessage
});

const logoutLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: rateLimitMessage
});

const apiReadLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 300,
  keyGenerator: userKey,
  validate: false,
  standardHeaders: true,
  legacyHeaders: false,
  message: rateLimitMessage
});

const changePasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  keyGenerator: userKey,
  validate: false,
  standardHeaders: true,
  legacyHeaders: false,
  message: rateLimitMessage
});

const alarmAckLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 20,
  keyGenerator: userKey,
  validate: false,
  standardHeaders: true,
  legacyHeaders: false,
  message: rateLimitMessage
});

const adminMutationLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  keyGenerator: userKey,
  validate: false,
  standardHeaders: true,
  legacyHeaders: false,
  message: rateLimitMessage
});

const tableStructureLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  keyGenerator: userKey,
  validate: false,
  standardHeaders: true,
  legacyHeaders: false,
  message: rateLimitMessage
});

const tableRowsLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 180,
  keyGenerator: userKey,
  validate: false,
  standardHeaders: true,
  legacyHeaders: false,
  message: rateLimitMessage
});

const tableExportLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 10,
  keyGenerator: userKey,
  validate: false,
  standardHeaders: true,
  legacyHeaders: false,
  message: rateLimitMessage
});

const queryLabLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  keyGenerator: userKey,
  validate: false,
  standardHeaders: true,
  legacyHeaders: false,
  message: rateLimitMessage
});

app.get("/api/health", async (req, res) => {
  try {
    await pool.query({ sql: "SELECT 1", timeout: 2000 });
    res.json({ ok: true, db: "ok" });
  } catch {
    res.status(503).json({ ok: false, db: "error" });
  }
});
app.use("/api", createAuthRouter({
  loginLimiters: [loginIpLimiter, loginAccountLimiter],
  logoutLimiter,
  changePasswordLimiter
}));

app.use("/api", authRequired);
app.use("/api", apiReadLimiter);
app.use("/api", createConnectionsRouter({ adminMutationLimiter }));
app.use("/api", createTablesRouter({ tableRowsLimiter, tableStructureLimiter, tableExportLimiter }));
app.use("/api", createUsersRouter({ adminMutationLimiter, alarmAckLimiter }));
app.use("/api", createDictionaryRouter({ adminMutationLimiter }));
app.use("/api", createAnalyticsRouter({ adminMutationLimiter }));
app.use("/api", createQueryRouter({ queryLabLimiter }));

app.use((err, req, res, next) => {
  logger.error("Unhandled API error", {
    reqId: req.id,
    code: err.code || null,
    message: err.message
  });
  if (err.message === "Connection not found.") {
    return res.status(404).json({ error: "Koneksi tidak ditemukan." });
  }
  res.status(500).json({ error: "Permintaan gagal diproses. Periksa konfigurasi server dan status koneksi." });
});

const RETRYABLE_DB_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "PROTOCOL_CONNECTION_LOST",
  "ER_SERVER_SHUTDOWN"
]);

async function waitForCoreDb(maxAttempts = 30, delayMs = 2000) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await pool.query("SELECT 1");
      return;
    } catch (err) {
      if (!RETRYABLE_DB_CODES.has(err.code) || attempt === maxAttempts) throw err;
      logger.warn("Core MySQL not ready, retrying", {
        host: core.host,
        port: core.port,
        code: err.code || err.message,
        attempt,
        maxAttempts,
        retryDelaySec: delayMs / 1000
      });
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
}

let server = null;
let maintenanceTimer = null;
let cachePruneTimer = null;

async function start() {
  await waitForCoreDb();
  await pool.ensureCoreSchema();
  await seedAdmin();
  await pruneOldActivityLogs(config.activityRetentionDays);
  await pruneOldAlarmAcks();
  await pruneOldUiEvents(config.activityRetentionDays);
  maintenanceTimer = setInterval(() => {
    pruneOldActivityLogs(config.activityRetentionDays);
    pruneOldAlarmAcks();
    pruneOldUiEvents(config.activityRetentionDays);
  }, 6 * 60 * 60 * 1000);
  if (typeof maintenanceTimer.unref === "function") {
    maintenanceTimer.unref();
  }
  cachePruneTimer = setInterval(() => {
    pruneConnectionState();
    pruneUserCache();
  }, 10 * 60 * 1000);
  if (typeof cachePruneTimer.unref === "function") {
    cachePruneTimer.unref();
  }
  startHealthMonitor(config.healthIntervalMs);
  startDiscoveryScheduler(config.discoveryIntervalMs);
  startDataQualityMonitor(config.dataQualityIntervalMs);
  server = app.listen(port, () => {
    logger.info("API listening", { url: `http://localhost:${port}` });
  });
}

async function shutdown(signal) {
  logger.info("Shutting down API", { signal });
  if (maintenanceTimer) {
    clearInterval(maintenanceTimer);
    maintenanceTimer = null;
  }
  if (cachePruneTimer) {
    clearInterval(cachePruneTimer);
    cachePruneTimer = null;
  }
  stopHealthMonitor();
  stopDiscoveryScheduler();
  stopDataQualityMonitor();
  if (server) {
    await new Promise(resolve => {
      const forceTimer = setTimeout(() => {
        if (typeof server.closeAllConnections === "function") {
          server.closeAllConnections();
        }
        resolve();
      }, 3000);
      if (typeof forceTimer.unref === "function") forceTimer.unref();
      server.close(() => {
        clearTimeout(forceTimer);
        resolve();
      });
    });
  }
  await closeAllPools();
  try { await pool.end(); } catch {}
  process.exit(0);
}

if (require.main === module) {
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  start().catch(err => {
    logger.error("Startup failed", { message: err.message });
    process.exit(1);
  });
}

module.exports = { app, start, shutdown };
