const dns = require("node:dns");
const net = require("node:net");
const mysql = require("mysql2/promise");
const pool = require("./core-db");
const { decrypt, encrypt } = require("./crypto");
const logger = require("./logger");
const {
  allowedHosts,
  core,
  sslRejectUnauthorized,
  sslCa,
  enforceReadOnlyGrants,
  strictDnsAllowlist
} = require("./config");
const { logActivity, clearServerAlarmAcks } = require("./activity");

const QUERY_TIMEOUT_MS = 5000;
const HEALTH_TIMEOUT_MS = 3000;
const COLUMN_CACHE_TTL_MS = 30000;
const ROW_ESTIMATE_TTL_MS = 30000;
const RELATION_CACHE_TTL_MS = 60000;
const TZ_CACHE_TTL_MS = 5 * 60 * 1000;
const WRITE_PRIV_PATTERN = /\b(ALL PRIVILEGES|INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|GRANT OPTION|SUPER|FILE|SHUTDOWN|RELOAD|PROCESS)\b/gi;
const METADATA_IPS = new Set(["169.254.169.254", "::ffff:169.254.169.254", "fd00:ec2::254"]);
const quoteIdent = name => "`" + String(name).replace(/`/g, "``") + "`";

const pools = new Map();
const poolVersions = new Map();
const deletedConnections = new Map();
const columnCache = new Map();
const rowEstimateCache = new Map();
const relationCache = new Map();
const tableMetaCache = new Map();
const serverTzCache = new Map();
const inFlightDiscover = new Map();

let healthTimer = null;
let healthRunning = false;
let discoveryTimer = null;
let discoveryRunning = false;

function bumpPoolVersion(id) {
  const key = String(id);
  poolVersions.set(key, (poolVersions.get(key) || 0) + 1);
}

function markConnectionDeleted(id) {
  const key = String(id);
  deletedConnections.set(key, Date.now());
  bumpPoolVersion(key);
}

function pruneConnectionState(maxDeletedAgeMs = 3600000) {
  const now = Date.now();
  for (const [k, deletedAt] of deletedConnections.entries()) {
    if (now - deletedAt > maxDeletedAgeMs) {
      deletedConnections.delete(k);
      poolVersions.delete(k);
    }
  }
  for (const [k, entry] of columnCache.entries()) {
    if (!entry || entry.expiresAt <= now) {
      columnCache.delete(k);
    }
  }
  for (const [k, entry] of rowEstimateCache.entries()) {
    if (!entry || entry.expiresAt <= now) {
      rowEstimateCache.delete(k);
    }
  }
  for (const [k, entry] of relationCache.entries()) {
    if (!entry || entry.expiresAt <= now) {
      relationCache.delete(k);
    }
  }
  for (const [k, entry] of tableMetaCache.entries()) {
    if (!entry || entry.expiresAt <= now) {
      tableMetaCache.delete(k);
    }
  }
  for (const [k, entry] of serverTzCache.entries()) {
    if (!entry || entry.expiresAt <= now) {
      serverTzCache.delete(k);
    }
  }
}

function ipv4ToInt(ip) {
  const m = String(ip || "").trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  let val = 0;
  for (let i = 1; i <= 4; i++) {
    const octet = Number(m[i]);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    val = ((val << 8) | octet) >>> 0;
  }
  return val >>> 0;
}

function isIpInCidr(ip, cidr) {
  const parts = String(cidr || "").split("/");
  if (parts.length !== 2) return false;
  const [netStr, prefixStr] = parts;
  if (!/^\d{1,2}$/.test(prefixStr)) return false;
  const prefix = Number(prefixStr);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  const ipInt = ipv4ToInt(ip);
  const netInt = ipv4ToInt(netStr);
  if (ipInt === null || netInt === null) return false;
  const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
  return ((ipInt & mask) >>> 0) === ((netInt & mask) >>> 0);
}

function isHostAllowed(host, allowlist = allowedHosts) {
  const normalized = String(host || "").trim().toLowerCase();
  if (!normalized) return false;
  const isLiteralIpv4 = net.isIPv4(normalized);
  for (const entryRaw of allowlist || []) {
    const entry = String(entryRaw || "").trim().toLowerCase();
    if (!entry) continue;
    if (entry.includes("/")) {
      if (isLiteralIpv4 && isIpInCidr(normalized, entry)) return true;
    } else if (entry === normalized) {
      return true;
    }
  }
  return false;
}

function validateHost(host) {
  const normalized = String(host || "").trim().toLowerCase();
  if (!isHostAllowed(normalized)) {
    throw new Error("Host tidak terdaftar di MYSQL_ALLOWED_HOSTS. Tambahkan host yang disetujui pada environment server.");
  }
  return normalized;
}

async function resolveAndValidateHost(host) {
  const normalized = validateHost(host);
  if (net.isIP(normalized) === 0) {
    let records = [];
    try {
      records = await dns.promises.lookup(normalized, { all: true });
    } catch {
      return normalized;
    }
    for (const rec of records) {
      const addr = String(rec.address || "").trim().toLowerCase();
      if (METADATA_IPS.has(addr) && !isHostAllowed(addr)) {
        throw new Error("Resolusi DNS mengarah ke alamat metadata jaringan yang diblokir.");
      }
      if (strictDnsAllowlist && !isHostAllowed(addr)) {
        throw new Error(`Resolusi DNS (${addr}) untuk host ini tidak terdaftar di MYSQL_ALLOWED_HOSTS.`);
      }
    }
  }
  return normalized;
}

function buildSslOption(enabled) {
  if (!enabled) return undefined;
  const opt = { rejectUnauthorized: sslRejectUnauthorized };
  if (sslCa) opt.ca = sslCa;
  return opt;
}

function clearColumnCache(connectionId) {
  if (connectionId === undefined || connectionId === null) {
    columnCache.clear();
    rowEstimateCache.clear();
    relationCache.clear();
    tableMetaCache.clear();
    serverTzCache.clear();
    return;
  }
  const keyStr = String(connectionId);
  const prefix = `${keyStr}:`;
  serverTzCache.delete(keyStr);
  for (const key of columnCache.keys()) {
    if (key.startsWith(prefix)) columnCache.delete(key);
  }
  for (const key of rowEstimateCache.keys()) {
    if (key.startsWith(prefix)) rowEstimateCache.delete(key);
  }
  for (const key of relationCache.keys()) {
    if (key.startsWith(prefix)) relationCache.delete(key);
  }
  for (const key of tableMetaCache.keys()) {
    if (key.startsWith(prefix)) tableMetaCache.delete(key);
  }
}

function getPool(row) {
  const key = String(row.id);
  if (deletedConnections.has(key)) {
    throw new Error("Connection not found.");
  }
  if (!pools.has(key)) {
    const created = mysql.createPool({
      host: validateHost(row.host),
      port: Number(row.port),
      user: row.mysql_username,
      password: decrypt(row.password_encrypted),
      ssl: buildSslOption(Boolean(row.ssl_enabled)),
      waitForConnections: true,
      connectionLimit: 5,
      queueLimit: 25,
      connectTimeout: 7000,
      enableKeepAlive: true,
      dateStrings: true,
      supportBigNumbers: true,
      bigNumberStrings: true
    });
    created.on("connection", conn => {
      conn.query("SET SESSION TRANSACTION READ ONLY", err => {
        if (err) {
          logger.warn("Failed to enforce READ ONLY session on connection", {
            connectionId: row.id,
            message: err.message
          });
          if (enforceReadOnlyGrants) {
            conn.destroy();
          }
        }
      });
    });
    pools.set(key, created);
  }
  return pools.get(key);
}

async function getConnectionRow(id) {
  const [rows] = await pool.execute("SELECT * FROM server_connections WHERE id = ?", [id]);
  if (!rows.length) throw new Error("Connection not found.");
  return rows[0];
}

async function closePool(id) {
  const key = String(id);
  bumpPoolVersion(key);
  clearColumnCache(id);
  const p = pools.get(key);
  if (p) {
    pools.delete(key);
    await p.end();
  }
}

async function resetPool(id) {
  await closePool(id);
}

async function closeAllPools() {
  const ids = Array.from(pools.keys());
  for (const id of ids) {
    try {
      await closePool(id);
    } catch {}
  }
  columnCache.clear();
  rowEstimateCache.clear();
  relationCache.clear();
  tableMetaCache.clear();
  serverTzCache.clear();
}

async function awaitInFlightDiscover(id) {
  const pending = inFlightDiscover.get(String(id));
  if (pending) {
    try {
      await pending;
    } catch {}
  }
}

async function markConnectionStatus(id, status, errorMessage = null) {
  if (deletedConnections.has(String(id))) return;
  const nextStatus = ["connected", "disconnected", "error"].includes(status) ? status : "error";
  const lastError = nextStatus === "connected" ? null : (errorMessage ? String(errorMessage).slice(0, 490) : null);
  await pool.execute(
    "UPDATE server_connections SET status = ?, last_error = ? WHERE id = ?",
    [nextStatus, lastError, id]
  );
  if (nextStatus === "connected") {
    await clearServerAlarmAcks(id);
  }
}

async function getTableColumns(connRow, schemaName, tableName) {
  const cacheKey = `${String(connRow.id)}:${schemaName}.${tableName}`;
  const cached = columnCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.columns;
  }
  const p = getPool(connRow);
  const [columns] = await p.execute(
    {
      sql: `SELECT COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY, EXTRA, COLUMN_COMMENT, CHARACTER_MAXIMUM_LENGTH
            FROM INFORMATION_SCHEMA.COLUMNS
            WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
            ORDER BY ORDINAL_POSITION`,
      timeout: QUERY_TIMEOUT_MS
    },
    [schemaName, tableName]
  );
  if (columns.length > 0) {
    if (columnCache.size > 1000) columnCache.clear();
    columnCache.set(cacheKey, { columns, expiresAt: Date.now() + COLUMN_CACHE_TTL_MS });
  } else {
    columnCache.delete(cacheKey);
  }
  return columns;
}

async function getEstimatedTableRows(connRow, schemaName, tableName) {
  const cacheKey = `${String(connRow.id)}:${schemaName}.${tableName}`;
  const cached = rowEstimateCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }
  const p = getPool(connRow);
  const [rows] = await p.execute(
    {
      sql: `SELECT TABLE_TYPE, TABLE_ROWS
            FROM INFORMATION_SCHEMA.TABLES
            WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
            LIMIT 1`,
      timeout: QUERY_TIMEOUT_MS
    },
    [schemaName, tableName]
  );
  const rawType = String(rows[0]?.TABLE_TYPE || "").toUpperCase();
  const rawVal = rows[0]?.TABLE_ROWS;

  let value = { count: null, source: null };
  if (rawVal !== null && rawVal !== undefined && Number.isFinite(Number(rawVal))) {
    value = { count: Math.max(0, Number(rawVal)), source: "estimate" };
  } else if (rawType === "VIEW") {
    try {
      const [cntRows] = await p.query({
        sql: `SELECT COUNT(*) AS total FROM ${quoteIdent(schemaName)}.${quoteIdent(tableName)}`,
        timeout: 1500
      });
      value = {
        count: Math.max(0, Number(cntRows[0]?.total || 0)),
        source: "view_exact"
      };
    } catch {
      value = { count: null, source: "view_unavailable" };
    }
  }

  if (rowEstimateCache.size > 1000) rowEstimateCache.clear();
  rowEstimateCache.set(cacheKey, { value, expiresAt: Date.now() + ROW_ESTIMATE_TTL_MS });
  return value;
}

async function getServerTimezoneLabel(connRow) {
  const key = String(connRow.id);
  const cached = serverTzCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.label;
  }
  const p = getPool(connRow);
  let label = null;
  try {
    const [rows] = await p.query({
      sql: "SELECT TIMESTAMPDIFF(MINUTE, UTC_TIMESTAMP(), NOW()) AS offsetMin",
      timeout: 2000
    });
    const offsetMin = Number(rows[0]?.offsetMin);
    if (Number.isFinite(offsetMin)) {
      if (offsetMin === 0) {
        label = "UTC";
      } else {
        const sign = offsetMin > 0 ? "+" : "-";
        const abs = Math.abs(offsetMin);
        const hours = Math.floor(abs / 60);
        const mins = abs % 60;
        label = mins
          ? `UTC${sign}${hours}:${String(mins).padStart(2, "0")}`
          : `UTC${sign}${hours}`;
      }
    }
  } catch {
    label = null;
  }
  if (label) {
    if (serverTzCache.size > 200) serverTzCache.clear();
    serverTzCache.set(key, { label, expiresAt: Date.now() + TZ_CACHE_TTL_MS });
  }
  return label;
}

async function getTableMetaInfo(connRow, schemaName, tableName) {
  const cacheKey = `${String(connRow.id)}:${schemaName}.${tableName}`;
  const cached = tableMetaCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.meta;
  }
  const p = getPool(connRow);
  const [rows] = await p.execute(
    {
      sql: `SELECT TABLE_TYPE, TABLE_COMMENT
            FROM INFORMATION_SCHEMA.TABLES
            WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
            LIMIT 1`,
      timeout: QUERY_TIMEOUT_MS
    },
    [schemaName, tableName]
  );
  const meta = {
    tableType: rows[0]?.TABLE_TYPE ? String(rows[0].TABLE_TYPE) : "BASE TABLE",
    tableComment: rows[0]?.TABLE_COMMENT ? String(rows[0].TABLE_COMMENT).trim() : ""
  };
  if (tableMetaCache.size > 1000) tableMetaCache.clear();
  tableMetaCache.set(cacheKey, { meta, expiresAt: Date.now() + RELATION_CACHE_TTL_MS });
  return meta;
}

async function getSchemaRelations(connRow, schemaName) {
  const cacheKey = `${String(connRow.id)}:${schemaName}`;
  const cached = relationCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.relations;
  }
  const p = getPool(connRow);
  const [rows] = await p.execute(
    {
      sql: `SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, CONSTRAINT_NAME,
                   REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
            FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
            WHERE (TABLE_SCHEMA = ? OR REFERENCED_TABLE_SCHEMA = ?)
              AND REFERENCED_TABLE_NAME IS NOT NULL
            ORDER BY TABLE_NAME, COLUMN_NAME, CONSTRAINT_NAME`,
      timeout: QUERY_TIMEOUT_MS
    },
    [schemaName, schemaName]
  );

  const deduped = new Map();
  for (const r of rows) {
    const key = [
      r.TABLE_SCHEMA,
      r.TABLE_NAME,
      r.COLUMN_NAME,
      r.REFERENCED_TABLE_SCHEMA,
      r.REFERENCED_TABLE_NAME,
      r.REFERENCED_COLUMN_NAME
    ].join("->");
    if (!deduped.has(key)) {
      deduped.set(key, {
        sourceSchema: r.TABLE_SCHEMA,
        sourceTable: r.TABLE_NAME,
        sourceColumn: r.COLUMN_NAME,
        targetSchema: r.REFERENCED_TABLE_SCHEMA,
        targetTable: r.REFERENCED_TABLE_NAME,
        targetColumn: r.REFERENCED_COLUMN_NAME,
        constraintName: r.CONSTRAINT_NAME,
        duplicateConstraints: [r.CONSTRAINT_NAME]
      });
    } else {
      const existing = deduped.get(key);
      if (r.CONSTRAINT_NAME && !existing.duplicateConstraints.includes(r.CONSTRAINT_NAME)) {
        existing.duplicateConstraints.push(r.CONSTRAINT_NAME);
      }
    }
  }

  const relations = Array.from(deduped.values());
  if (relationCache.size > 500) relationCache.clear();
  relationCache.set(cacheKey, { relations, expiresAt: Date.now() + RELATION_CACHE_TTL_MS });
  return relations;
}

async function getTableRelations(connRow, schemaName, tableName) {
  const all = await getSchemaRelations(connRow, schemaName);
  const outgoing = all.filter(
    r => r.sourceSchema === schemaName && r.sourceTable === tableName
  );
  const incoming = all.filter(
    r => r.targetSchema === schemaName && r.targetTable === tableName
  );
  return { outgoing, incoming };
}

async function cancelQueryThread(connRow, threadId) {
  if (!Number.isInteger(threadId) || threadId <= 0) return false;
  try {
    const p = getPool(connRow);
    await p.query({ sql: "KILL QUERY ?", timeout: 1500 }, [threadId]);
    return true;
  } catch {
    return false;
  }
}

async function runCancelableQuery(connRow, sql, params = [], { timeout = QUERY_TIMEOUT_MS, signal = null, res = null } = {}) {
  const p = getPool(connRow);
  const conn = await p.getConnection();
  const threadId = Number(conn.threadId || conn.connection?.threadId || 0) || null;
  let done = false;
  let aborted = false;

  const triggerCancel = () => {
    if (done || aborted) return;
    aborted = true;
    if (threadId) {
      cancelQueryThread(connRow, threadId);
    }
  };

  const onClose = () => {
    if (res && !res.writableFinished) {
      triggerCancel();
    }
  };

  if (signal?.aborted) {
    conn.release();
    const err = new Error("Query dibatalkan oleh klien.");
    err.code = "QUERY_ABORTED";
    throw err;
  }

  if (signal && typeof signal.addEventListener === "function") {
    signal.addEventListener("abort", triggerCancel, { once: true });
  }
  if (res && typeof res.on === "function") {
    res.on("close", onClose);
  }

  try {
    const result = await conn.query({ sql, timeout }, params);
    if (aborted) {
      const err = new Error("Query dibatalkan oleh klien.");
      err.code = "QUERY_ABORTED";
      throw err;
    }
    return result;
  } catch (err) {
    if (aborted) {
      const abortErr = new Error("Query dibatalkan oleh klien.");
      abortErr.code = "QUERY_ABORTED";
      throw abortErr;
    }
    throw err;
  } finally {
    done = true;
    if (signal && typeof signal.removeEventListener === "function") {
      signal.removeEventListener("abort", triggerCancel);
    }
    if (res && typeof res.off === "function") {
      res.off("close", onClose);
    }
    if (aborted) {
      try { conn.destroy(); } catch {}
    } else {
      try { conn.release(); } catch {}
    }
  }
}

async function inspectReadOnlyGrants(conn) {
  try {
    const [grantRows] = await conn.query({
      sql: "SHOW GRANTS FOR CURRENT_USER()",
      timeout: QUERY_TIMEOUT_MS
    });
    const found = new Set();
    const scanGrantRows = rows => {
      for (const row of rows) {
        const grantText = String(Object.values(row)[0] || "");
        if (/^GRANT USAGE ON /i.test(grantText)) continue;
        if (/^GRANT\s+(?:`[^`]+`|[a-zA-Z0-9_.\-@']+)(?:,\s*(?:`[^`]+`|[a-zA-Z0-9_.\-@']+))*\s+TO\s+/i.test(grantText)) {
          continue;
        }
        const privPart = grantText.replace(/^GRANT\s+/i, "").split(/\s+ON\s+/i)[0] || "";
        const matches = privPart.match(WRITE_PRIV_PATTERN) || [];
        for (const m of matches) found.add(m.toUpperCase());
        if (/\bWITH GRANT OPTION\b/i.test(grantText)) found.add("GRANT OPTION");
      }
    };
    scanGrantRows(grantRows);

    try {
      const [roleRows] = await conn.query({
        sql: "SELECT CURRENT_ROLE() AS roles",
        timeout: QUERY_TIMEOUT_MS
      });
      const rawRoles = String(roleRows[0]?.roles || "").trim();
      if (rawRoles && rawRoles.toUpperCase() !== "NONE") {
        const roleTokens = rawRoles
          .split(",")
          .map(r => r.trim())
          .filter(r => r && r.toUpperCase() !== "NONE" && /^`[^`\r\n;]+`@`[^`\r\n;]+`$/.test(r));
        if (roleTokens.length > 0) {
          const [roleGrantRows] = await conn.query({
            sql: `SHOW GRANTS FOR CURRENT_USER() USING ${roleTokens.join(", ")}`,
            timeout: QUERY_TIMEOUT_MS
          });
          scanGrantRows(roleGrantRows);
        }
      }
    } catch {
      // Older MySQL / MariaDB or restricted environments may not support CURRENT_ROLE()/USING
    }

    const writePrivileges = Array.from(found);
    return {
      hasWritePrivileges: writePrivileges.length > 0,
      writePrivileges
    };
  } catch (err) {
    logger.warn("Could not inspect grants for monitored MySQL user", { message: err.message });
    return { hasWritePrivileges: false, writePrivileges: [] };
  }
}

async function testConnection(input) {
  const normalizedHost = await resolveAndValidateHost(input.host);
  const conn = await mysql.createConnection({
    host: normalizedHost,
    port: Number(input.port || 3306),
    user: input.username,
    password: input.password,
    ssl: buildSslOption(Boolean(input.sslEnabled)),
    connectTimeout: 7000
  });
  try {
    try {
      await conn.query({ sql: "SET SESSION TRANSACTION READ ONLY", timeout: QUERY_TIMEOUT_MS });
    } catch (err) {
      logger.warn("Failed to set READ ONLY session during connection test", {
        host: normalizedHost,
        message: err.message
      });
      if (enforceReadOnlyGrants) {
        throw new Error(`Gagal menerapkan mode transaksi READ ONLY pada server sumber: ${err.message}`);
      }
    }
    await conn.query({ sql: "SELECT 1", timeout: QUERY_TIMEOUT_MS });
    const grantInfo = await inspectReadOnlyGrants(conn);
    if (grantInfo.hasWritePrivileges && enforceReadOnlyGrants) {
      throw new Error(
        `Akun MySQL memiliki hak tulis (${grantInfo.writePrivileges.join(", ")}). Gunakan akun baca-saja (SELECT, SHOW VIEW).`
      );
    }
    return grantInfo;
  } finally {
    await conn.end();
  }
}

function chunkArray(arr, size = 200) {
  const chunks = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
}

async function runDiscover(id) {
  if (deletedConnections.has(String(id))) {
    throw new Error("Connection not found.");
  }
  const row = await getConnectionRow(id);
  const p = getPool(row);
  const excluded = new Set([
    "information_schema",
    "mysql",
    "performance_schema",
    "sys",
    String(core.database || "monitoring_core").toLowerCase()
  ]);

  let names = [];
  const tablesBySchema = new Map();

  try {
    const [schemas] = await p.query({
      sql: "SELECT SCHEMA_NAME FROM INFORMATION_SCHEMA.SCHEMATA",
      timeout: QUERY_TIMEOUT_MS
    });
    names = schemas
      .map(x => x.SCHEMA_NAME)
      .filter(n => n && !excluded.has(String(n).toLowerCase()));

    for (const chunk of chunkArray(names, 200)) {
      const [allTables] = await p.query(
        {
          sql: `SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE
                FROM INFORMATION_SCHEMA.TABLES
                WHERE TABLE_SCHEMA IN (?)`,
          timeout: QUERY_TIMEOUT_MS
        },
        [chunk]
      );
      for (const rowTable of allTables) {
        if (!tablesBySchema.has(rowTable.TABLE_SCHEMA)) {
          tablesBySchema.set(rowTable.TABLE_SCHEMA, []);
        }
        tablesBySchema.get(rowTable.TABLE_SCHEMA).push(rowTable);
      }
    }
  } catch (e) {
    await markConnectionStatus(id, "error", e.message);
    throw e;
  }

  if (deletedConnections.has(String(id))) {
    throw new Error("Connection not found.");
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    for (const chunk of chunkArray(names, 200)) {
      await conn.query(
        `INSERT INTO discovered_databases (connection_id, schema_name)
         VALUES ?
         ON DUPLICATE KEY UPDATE last_seen_at = NOW()`,
        [chunk.map(schema => [id, schema])]
      );
    }

    const [existingDbs] = await conn.execute(
      "SELECT id, schema_name FROM discovered_databases WHERE connection_id = ?",
      [id]
    );
    const activeSchemaSet = new Set(names);
    const staleDbIds = existingDbs.filter(d => !activeSchemaSet.has(d.schema_name)).map(d => d.id);
    for (const chunk of chunkArray(staleDbIds, 200)) {
      await conn.query("DELETE FROM discovered_databases WHERE id IN (?)", [chunk]);
    }

    const [dbRows] = await conn.execute(
      "SELECT id, schema_name FROM discovered_databases WHERE connection_id = ?",
      [id]
    );
    for (const db of dbRows) {
      const tables = tablesBySchema.get(db.schema_name) || [];
      const activeTableSet = new Set(tables.map(t => t.TABLE_NAME));
      for (const chunk of chunkArray(tables, 200)) {
        await conn.query(
          `INSERT INTO discovered_tables (database_id, table_name, table_type)
           VALUES ?
           ON DUPLICATE KEY UPDATE table_type = VALUES(table_type), last_seen_at = NOW()`,
          [chunk.map(t => [db.id, t.TABLE_NAME, t.TABLE_TYPE])]
        );
      }
      const [existingTables] = await conn.execute(
        "SELECT id, table_name FROM discovered_tables WHERE database_id = ?",
        [db.id]
      );
      const staleTableIds = existingTables
        .filter(t => !activeTableSet.has(t.table_name))
        .map(t => t.id);
      for (const chunk of chunkArray(staleTableIds, 200)) {
        await conn.query("DELETE FROM discovered_tables WHERE id IN (?)", [chunk]);
      }
    }

    if (deletedConnections.has(String(id))) {
      await conn.rollback();
      throw new Error("Connection not found.");
    }

    await conn.commit();
    clearColumnCache(id);
    await pool.execute(
      "UPDATE server_connections SET status = 'connected', last_discovered_at = NOW(), last_error = NULL WHERE id = ?",
      [id]
    );
    await clearServerAlarmAcks(id);
    return { databases: names.length };
  } catch (e) {
    await conn.rollback();
    if (!deletedConnections.has(String(id))) {
      await markConnectionStatus(id, "error", e.message);
    }
    throw e;
  } finally {
    conn.release();
  }
}

async function discover(id) {
  const key = String(id);
  if (inFlightDiscover.has(key)) {
    return inFlightDiscover.get(key);
  }
  const promise = runDiscover(id).finally(() => {
    inFlightDiscover.delete(key);
  });
  inFlightDiscover.set(key, promise);
  return promise;
}

async function runWithConcurrency(items, concurrency, worker) {
  if (!items.length) return;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;
  const runners = Array.from({ length: limit }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      await worker(items[idx]);
    }
  });
  await Promise.all(runners);
}

async function checkAllConnectionsHealth() {
  if (healthRunning) return;
  healthRunning = true;
  try {
    const [rows] = await pool.query("SELECT * FROM server_connections");
    await runWithConcurrency(rows, 4, async row => {
      const key = String(row.id);
      if (deletedConnections.has(key)) return;
      const verBefore = poolVersions.get(key) || 0;
      try {
        const p = getPool(row);
        await p.query({ sql: "SELECT 1", timeout: HEALTH_TIMEOUT_MS });
        if (deletedConnections.has(key) || (poolVersions.get(key) || 0) !== verBefore) return;
        if (row.status !== "connected" || row.last_error) {
          await markConnectionStatus(row.id, "connected", null);
          if (row.status === "error" || row.status === "disconnected") {
            await logActivity({
              action: "SERVER_RECOVERED",
              connectionId: row.id,
              details: { connectionName: row.connection_name, previousStatus: row.status }
            });
            discover(row.id).catch(err => {
              logger.warn("Auto-discovery on recovery failed", {
                connectionName: row.connection_name,
                message: err.message
              });
            });
          }
        }
      } catch (err) {
        if (deletedConnections.has(key) || (poolVersions.get(key) || 0) !== verBefore) return;
        const msg = String(err.message || "Health check failed").slice(0, 490);
        if (row.status !== "error" || row.last_error !== msg) {
          await markConnectionStatus(row.id, "error", msg);
          if (row.status !== "error") {
            await logActivity({
              action: "SERVER_DOWN",
              connectionId: row.id,
              details: { connectionName: row.connection_name, error: msg }
            });
          }
        }
      }
    });
  } catch (err) {
    logger.error("Health monitor sweep failed", { message: err.message });
  } finally {
    healthRunning = false;
  }
}

function startHealthMonitor(intervalMs = 20000) {
  if (healthTimer) return;
  healthTimer = setInterval(() => {
    checkAllConnectionsHealth();
  }, intervalMs);
  if (typeof healthTimer.unref === "function") {
    healthTimer.unref();
  }
}

function stopHealthMonitor() {
  if (healthTimer) {
    clearInterval(healthTimer);
    healthTimer = null;
  }
}

async function runScheduledDiscovery() {
  if (discoveryRunning) return;
  discoveryRunning = true;
  try {
    const [rows] = await pool.query(
      "SELECT id, connection_name FROM server_connections WHERE status = 'connected'"
    );
    await runWithConcurrency(rows, 2, async row => {
      if (deletedConnections.has(String(row.id))) return;
      try {
        await discover(row.id);
      } catch (err) {
        logger.warn("Scheduled discovery failed", {
          connectionName: row.connection_name,
          message: err.message
        });
      }
    });
  } catch (err) {
    logger.error("Scheduled discovery sweep failed", { message: err.message });
  } finally {
    discoveryRunning = false;
  }
}

function startDiscoveryScheduler(intervalMs = 300000) {
  if (!intervalMs || intervalMs <= 0 || discoveryTimer) return;
  discoveryTimer = setInterval(() => {
    runScheduledDiscovery();
  }, intervalMs);
  if (typeof discoveryTimer.unref === "function") {
    discoveryTimer.unref();
  }
}

function stopDiscoveryScheduler() {
  if (discoveryTimer) {
    clearInterval(discoveryTimer);
    discoveryTimer = null;
  }
}

module.exports = {
  QUERY_TIMEOUT_MS,
  getPool,
  getConnectionRow,
  testConnection,
  discover,
  closePool,
  resetPool,
  closeAllPools,
  markConnectionDeleted,
  awaitInFlightDiscover,
  pruneConnectionState,
  encrypt,
  isHostAllowed,
  validateHost,
  resolveAndValidateHost,
  markConnectionStatus,
  getTableColumns,
  getTableMetaInfo,
  getSchemaRelations,
  getTableRelations,
  cancelQueryThread,
  runCancelableQuery,
  getEstimatedTableRows,
  getServerTimezoneLabel,
  startHealthMonitor,
  stopHealthMonitor,
  startDiscoveryScheduler,
  stopDiscoveryScheduler
};
