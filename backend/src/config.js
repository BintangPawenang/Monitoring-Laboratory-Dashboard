const fs = require("fs");
const dotenv = require("dotenv");
dotenv.config();

const required = ["JWT_SECRET", "CREDENTIAL_ENCRYPTION_KEY", "CORE_DB_HOST",
  "CORE_DB_USER", "CORE_DB_PASSWORD", "CORE_DB_NAME"];
for (const key of required) {
  if (!process.env[key]) throw new Error(`Missing required environment variable: ${key}`);
}
if (!/^[0-9a-fA-F]{64}$/.test(process.env.CREDENTIAL_ENCRYPTION_KEY)) {
  throw new Error("CREDENTIAL_ENCRYPTION_KEY must be exactly 64 hexadecimal characters.");
}
if (String(process.env.JWT_SECRET).length < 32) {
  throw new Error("JWT_SECRET must be at least 32 characters long.");
}

let sslCa;
if (process.env.MYSQL_SSL_CA_PATH) {
  sslCa = fs.readFileSync(process.env.MYSQL_SSL_CA_PATH, "utf8");
} else if (process.env.MYSQL_SSL_CA) {
  sslCa = String(process.env.MYSQL_SSL_CA).replace(/\\n/g, "\n");
}

const rawDiscoveryInterval = process.env.DISCOVERY_INTERVAL_MS;
const discoveryIntervalMs = rawDiscoveryInterval === "0"
  ? 0
  : Math.max(60000, Number(rawDiscoveryInterval || 300000));

const userCacheTtlMs = process.env.USER_CACHE_TTL_MS !== undefined
  ? Math.max(0, Number(process.env.USER_CACHE_TTL_MS) || 0)
  : 5000;

const rawDataQualityInterval = process.env.DATA_QUALITY_INTERVAL_MS;
const dataQualityIntervalMs = rawDataQualityInterval === "0"
  ? 0
  : Math.max(30000, Number(rawDataQualityInterval || 300000));

module.exports = {
  port: Number(process.env.PORT || 4000),
  webOrigin: process.env.WEB_ORIGIN || "http://localhost:3000",
  jwtSecret: process.env.JWT_SECRET,
  encryptionKey: Buffer.from(process.env.CREDENTIAL_ENCRYPTION_KEY, "hex"),
  cookieSecure: process.env.COOKIE_SECURE === "true",
  sslRejectUnauthorized: process.env.MYSQL_SSL_REJECT_UNAUTHORIZED !== "false",
  sslCa,
  enforceReadOnlyGrants: process.env.ENFORCE_READONLY_GRANTS === "true",
  strictDnsAllowlist: process.env.MYSQL_STRICT_DNS_ALLOWLIST === "true",
  piiMaskingEnabled: process.env.PII_MASKING_ENABLED !== "false",
  sensitiveDenyTables: (process.env.SENSITIVE_DENY_TABLES || "")
    .split(",").map(x => x.trim().toLowerCase()).filter(Boolean),
  freshnessSlaSeconds: Math.max(10, Number(process.env.FRESHNESS_SLA_SECONDS || 300)),
  slowQueryMs: Math.max(100, Number(process.env.SLOW_QUERY_MS || 1000)),
  queryLabAllowAllUsers: process.env.QUERY_LAB_ALLOW_ALL_USERS === "true",
  queryLabMaxRows: Math.min(2000, Math.max(50, Number(process.env.QUERY_LAB_MAX_ROWS || 1000))),
  userCacheTtlMs,
  logFormat: process.env.LOG_FORMAT || (process.env.NODE_ENV === "production" ? "json" : "pretty"),
  healthIntervalMs: Math.max(5000, Number(process.env.HEALTH_INTERVAL_MS || 20000)),
  discoveryIntervalMs,
  activityRetentionDays: Math.max(1, Number(process.env.ACTIVITY_RETENTION_DAYS || 90)),
  dataQualityIntervalMs,
  dataQualityGapThresholdSec: Math.max(5, Number(process.env.DATA_QUALITY_GAP_THRESHOLD_SEC || 15)),
  dataQualityNullSpikePct: Math.min(100, Math.max(1, Number(process.env.DATA_QUALITY_NULL_SPIKE_PCT || 20))),
  rollupAutoThresholdRows: Math.max(1000, Number(process.env.ROLLUP_AUTO_THRESHOLD_ROWS || 500000)),
  rollupMaxAgeSeconds: Math.max(30, Number(process.env.ROLLUP_MAX_AGE_SECONDS || 300)),
  core: {
    host: process.env.CORE_DB_HOST, port: Number(process.env.CORE_DB_PORT || 3306),
    user: process.env.CORE_DB_USER, password: process.env.CORE_DB_PASSWORD,
    database: process.env.CORE_DB_NAME
  },
  allowedHosts: (process.env.MYSQL_ALLOWED_HOSTS || "127.0.0.1,localhost")
    .split(",").map(x => x.trim().toLowerCase()).filter(Boolean)
};
