const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const path = require("node:path");
require("dotenv").config();

if (process.env.TEST_DB_NAME) {
  process.env.CORE_DB_NAME = process.env.TEST_DB_NAME;
}

const pool = require("../src/core-db");
const { encrypt, decrypt } = require("../src/crypto");
const { isHostAllowed } = require("../src/connections");
const {
  classifyColumnSensitivity,
  maskEmail,
  maskPii,
  getMaskedColumnMap,
  maskRow,
  isTableDeniedForUser
} = require("../src/privacy");
const { buildTableQuerySpec } = require("../src/table-query");
const { validateReadOnlySql, translateSqlError } = require("../src/sql-guard");
const {
  recordQueryMetric,
  recordExportMetric,
  getObservabilitySnapshot,
  shouldLogSensitiveTableView,
  resetObservabilityForTest
} = require("../src/observability");
const { evaluateDataQualityMetrics } = require("../src/data-quality");
const { aggregateRollupBuckets } = require("../src/rollup-cache");
const {
  parsePositiveIntId,
  parseBoundedInt,
  escapeLike,
  isConnectivityError
} = require("../src/middleware/validate");

test("crypto.encrypt/decrypt roundtrip and malformed rejection", () => {
  const secret = "S3ns0r!MySQL#2026";
  const cipher = encrypt(secret);
  assert.equal(decrypt(cipher), secret);
  assert.throws(() => decrypt("corrupted"), /Corrupted encrypted credential payload/);
  assert.throws(() => decrypt(null), /Invalid encrypted credential format/);
});

test("parsePositiveIntId validates positive integers strictly", () => {
  assert.equal(parsePositiveIntId("1"), 1);
  assert.equal(parsePositiveIntId("42"), 42);
  assert.equal(parsePositiveIntId("0"), null);
  assert.equal(parsePositiveIntId("-5"), null);
  assert.equal(parsePositiveIntId("abc"), null);
  assert.equal(parsePositiveIntId("1.5"), null);
});

test("parseBoundedInt rejects decimals, exponents, and out-of-range inputs", () => {
  assert.equal(parseBoundedInt("1", { min: 1, max: 100 }), 1);
  assert.equal(parseBoundedInt("50", { min: 1, max: 100 }), 50);
  assert.equal(parseBoundedInt("0", { min: 1, max: 100 }), null);
  assert.equal(parseBoundedInt("101", { min: 1, max: 100 }), null);
  assert.equal(parseBoundedInt("1.5", { min: 1, max: 100 }), null);
  assert.equal(parseBoundedInt("1e20", { min: 1, max: 100 }), null);
  assert.equal(parseBoundedInt("Infinity", { min: 1, max: 100 }), null);
  assert.equal(parseBoundedInt("abc", { min: 1, max: 100 }), null);
});

test("escapeLike escapes SQL LIKE wildcards and backslashes", () => {
  assert.equal(escapeLike("50%_\\test"), "50\\%\\_\\\\test");
});

test("isConnectivityError distinguishes network/auth errors from query/table errors", () => {
  assert.equal(isConnectivityError({ code: "ECONNREFUSED" }), true);
  assert.equal(isConnectivityError({ code: "ETIMEDOUT" }), true);
  assert.equal(isConnectivityError({ code: "ER_ACCESS_DENIED_ERROR" }), true);
  assert.equal(isConnectivityError({ fatal: true }), true);
  assert.equal(isConnectivityError({ code: "PROTOCOL_SEQUENCE_TIMEOUT", fatal: true }), false);
  assert.equal(isConnectivityError({ code: "ER_NO_SUCH_TABLE" }), false);
  assert.equal(isConnectivityError({ code: "ER_PARSE_ERROR" }), false);
});

test("isHostAllowed validates exact hosts, IPv4 CIDR ranges, and rejects invalid/out-of-range hosts", () => {
  const allowlist = ["127.0.0.1", "localhost", "10.20.30.0/24", "192.168.1.5/32", "db.internal.local"];
  assert.equal(isHostAllowed("127.0.0.1", allowlist), true);
  assert.equal(isHostAllowed("LOCALHOST", allowlist), true);
  assert.equal(isHostAllowed("db.internal.local", allowlist), true);
  assert.equal(isHostAllowed("10.20.30.1", allowlist), true);
  assert.equal(isHostAllowed("10.20.30.254", allowlist), true);
  assert.equal(isHostAllowed("10.20.31.1", allowlist), false);
  assert.equal(isHostAllowed("192.168.1.5", allowlist), true);
  assert.equal(isHostAllowed("192.168.1.6", allowlist), false);
  assert.equal(isHostAllowed("bad.hostname", ["10.0.0.999/24", "10.0.0.0/33"]), false);
});

test("privacy helpers mask credentials for all roles and PII for non-admin users", () => {
  assert.equal(classifyColumnSensitivity("password"), "secret");
  assert.equal(classifyColumnSensitivity("user_password_hash"), "secret");
  assert.equal(classifyColumnSensitivity("email"), "email");
  assert.equal(classifyColumnSensitivity("no_hp"), "pii");
  assert.equal(classifyColumnSensitivity("nama_laboratorium"), null);

  assert.equal(maskEmail("alice@example.com"), "a***@example.com");
  assert.equal(maskPii("081234567890"), "***7890");
  assert.equal(maskPii("1234"), "***");

  const cols = [
    { COLUMN_NAME: "id_pengguna" },
    { COLUMN_NAME: "nama_pengguna" },
    { COLUMN_NAME: "email" },
    { COLUMN_NAME: "password" }
  ];
  const userMask = getMaskedColumnMap(cols, { role: "user" }, true);
  assert.deepEqual(Array.from(userMask.keys()), ["email", "password"]);
  const adminMask = getMaskedColumnMap(cols, { role: "admin" }, true);
  assert.deepEqual(Array.from(adminMask.keys()), ["password"]);

  const maskedRow = maskRow(
    { id_pengguna: 1, nama_pengguna: "Alice", email: "alice@example.com", password: "Secret123" },
    userMask
  );
  assert.equal(maskedRow.password, "[TERLINDUNGI]");
  assert.equal(maskedRow.email, "a***@example.com");
  assert.equal(maskedRow.nama_pengguna, "Alice");

  assert.equal(isTableDeniedForUser("db_monitoring_lab", "pengguna", { role: "user" }, ["pengguna"]), true);
  assert.equal(isTableDeniedForUser("db_monitoring_lab", "pengguna", { role: "admin" }, ["pengguna"]), false);
});

test("table-query validates structured filters, prevents masked column oracle, and builds multi-sort", () => {
  const cols = [
    { COLUMN_NAME: "id_pengukuran", DATA_TYPE: "bigint", COLUMN_KEY: "PRI" },
    { COLUMN_NAME: "id_parameter", DATA_TYPE: "int", COLUMN_KEY: "MUL" },
    { COLUMN_NAME: "nilai_pengukuran", DATA_TYPE: "float", COLUMN_KEY: "" },
    { COLUMN_NAME: "waktu_pengukuran", DATA_TYPE: "datetime", COLUMN_KEY: "" },
    { COLUMN_NAME: "email", DATA_TYPE: "varchar", COLUMN_KEY: "" },
    { COLUMN_NAME: "catatan", DATA_TYPE: "varchar", COLUMN_KEY: "" }
  ];
  const masked = new Map([["email", "email"]]);

  const validSpec = buildTableQuerySpec(
    cols,
    {
      filters: JSON.stringify([
        { column: "id_parameter", op: "eq", value: "1" },
        { column: "nilai_pengukuran", op: "gt", value: "30" },
        { column: "waktu_pengukuran", op: "between", value: "2026-11-24", valueTo: "2026-11-24" },
        { column: "catatan", op: "is_null" }
      ]),
      sort: "id_parameter:asc,nilai_pengukuran:desc"
    },
    masked
  );
  assert.equal(validSpec.validationError, undefined);
  assert.equal(validSpec.filters.length, 4);
  assert.deepEqual(validSpec.sortSpecs, [
    { column: "id_parameter", dir: "asc" },
    { column: "nilai_pengukuran", dir: "desc" }
  ]);
  assert.ok(validSpec.orderBy.includes("`id_parameter` ASC, `nilai_pengukuran` DESC, `id_pengukuran` ASC"));
  assert.ok(validSpec.where.includes("BETWEEN ? AND ?"));
  assert.deepEqual(validSpec.params, [
    "1",
    "30",
    "2026-11-24 00:00:00",
    "2026-11-24 23:59:59"
  ]);

  const oracleBlocked = buildTableQuerySpec(
    cols,
    { filters: JSON.stringify([{ column: "email", op: "contains", value: "stu" }]) },
    masked
  );
  assert.ok(oracleBlocked.validationError);

  const invertedRange = buildTableQuerySpec(
    cols,
    { filters: JSON.stringify([{ column: "nilai_pengukuran", op: "between", value: "40", valueTo: "20" }]) },
    masked
  );
  assert.ok(invertedRange.validationError);

  const badNumeric = buildTableQuerySpec(
    cols,
    { filters: JSON.stringify([{ column: "nilai_pengukuran", op: "gt", value: "abc" }]) },
    masked
  );
  assert.ok(badNumeric.validationError);
});

test("sql-guard enforces read-only SELECT/WITH/EXPLAIN, LIMIT cap, denied tables, and safe error translation", () => {
  const okSelect = validateReadOnlySql("SELECT id, nilai FROM pengukuran ORDER BY id DESC;", {
    maxRows: 1000
  });
  assert.equal(okSelect.valid, true);
  assert.match(okSelect.effectiveSql, /LIMIT 1001$/i);

  const okCte = validateReadOnlySql(
    "WITH x AS (SELECT * FROM sensor LIMIT 10) SELECT * FROM x LIMIT 20",
    { maxRows: 1000 }
  );
  assert.equal(okCte.valid, true);

  const okExplain = validateReadOnlySql("EXPLAIN SELECT * FROM pengukuran WHERE id_parameter = 1", {
    mode: "explain",
    maxRows: 1000
  });
  assert.equal(okExplain.valid, true);
  assert.match(okExplain.effectiveSql, /^EXPLAIN\s+SELECT/i);

  assert.equal(validateReadOnlySql("SELECT * FROM pengukuran LIMIT 5000", { maxRows: 1000 }).valid, false);
  assert.equal(validateReadOnlySql("DELETE FROM pengukuran WHERE id = 1").valid, false);
  assert.equal(validateReadOnlySql("SELECT 1; DROP TABLE pengukuran").valid, false);
  assert.equal(validateReadOnlySql("SELECT SLEEP(5)").valid, false);
  assert.equal(validateReadOnlySql("SELECT /* bypass */ * FROM pengukuran").valid, false);
  assert.equal(validateReadOnlySql("SELECT * FROM pengukuran INTO OUTFILE '/tmp/x'").valid, false);

  const nonAdminDenied = validateReadOnlySql("SELECT * FROM db_monitoring_lab.pengguna LIMIT 5", {
    denyTables: ["pengguna"],
    isAdmin: false
  });
  assert.equal(nonAdminDenied.valid, false);
  const adminAllowed = validateReadOnlySql("SELECT * FROM db_monitoring_lab.pengguna LIMIT 5", {
    denyTables: ["pengguna"],
    isAdmin: true
  });
  assert.equal(adminAllowed.valid, true);

  assert.match(translateSqlError({ code: "PROTOCOL_SEQUENCE_TIMEOUT" }), /5 detik/);
  assert.match(translateSqlError({ code: "ER_TABLEACCESS_DENIED_ERROR" }), /izin SELECT/);
});

test("observability records latency percentiles, slow queries, exports, and sensitive table debounce", () => {
  resetObservabilityForTest();
  recordQueryMetric({ endpoint: "table_rows", tableId: 1, connectionId: 1, durationMs: 25, usedCursor: true });
  recordQueryMetric({ endpoint: "analytics_query", tableId: 2, connectionId: 1, durationMs: 120, filtersCount: 2 });
  recordQueryMetric({
    endpoint: "query_execute",
    connectionId: 1,
    durationMs: 1500,
    ok: false,
    errorCode: "PROTOCOL_SEQUENCE_TIMEOUT"
  });
  recordExportMetric({ truncated: true });
  recordExportMetric({ truncated: false });

  const snap = getObservabilitySnapshot();
  assert.equal(snap.totalQueries, 3);
  assert.equal(snap.slowQueryCount, 1);
  assert.equal(snap.queryErrorCount, 1);
  assert.equal(snap.errorBreakdown.PROTOCOL_SEQUENCE_TIMEOUT, 1);
  assert.equal(snap.p50Ms, 120);
  assert.equal(snap.p95Ms, 1500);
  assert.equal(snap.maxMs, 1500);
  assert.equal(snap.exportCount, 2);
  assert.equal(snap.exportTruncatedCount, 1);
  assert.equal(snap.recentSlowQueries.length, 1);

  assert.equal(shouldLogSensitiveTableView(7, 99, 60000), true);
  assert.equal(shouldLogSensitiveTableView(7, 99, 60000), false);
  assert.equal(shouldLogSensitiveTableView(8, 99, 60000), true);
  resetObservabilityForTest();
});

test("Fase 3 data-quality evaluator and weighted rollup aggregator produce exact metrics", () => {
  const dqFindings = evaluateDataQualityMetrics({
    varcharHits: [
      { columnName: "email", maxLen: 50, observedMaxLen: 50, affectedCount: 1, totalRows: 10 },
      { columnName: "catatan", maxLen: 100, observedMaxLen: 80, affectedCount: 0, totalRows: 10 }
    ],
    nullMetrics: [
      { columnName: "keterangan", nullCount: 6, totalRows: 10 },
      { columnName: "lokasi", nullCount: 1, totalRows: 10 }
    ],
    duplicateStats: { timeColumn: "waktu_pengukuran", keyColumns: ["id_sensor"], groupCount: 2, extraRows: 3, totalRows: 966 },
    gapStats: { timeColumn: "waktu_pengukuran", gapCount: 12, maxGapSec: 120, avgGapSec: 42, sampleSize: 966 },
    thresholdHits: [
      { valueColumn: "nilai_pengukuran", fkColumn: "id_parameter", paramId: "1", paramName: "Suhu", unit: "C", minParam: 18, maxParam: 30, violationCount: 5, totalRows: 100 }
    ],
    gapThresholdSec: 15,
    nullSpikePct: 20
  });

  assert.equal(dqFindings.length, 5);
  assert.equal(dqFindings.find(f => f.checkType === "varchar_truncation")?.severity, "high");
  assert.equal(dqFindings.find(f => f.checkType === "null_spike")?.severity, "high");
  assert.equal(dqFindings.find(f => f.checkType === "timestamp_duplicate")?.affectedCount, 3);
  assert.equal(dqFindings.find(f => f.checkType === "interval_gap")?.severity, "high");
  assert.equal(dqFindings.find(f => f.checkType === "threshold_violation")?.columnName, "nilai_pengukuran:1");

  // Weighted AVG across unequal buckets: (1*10 + 9*20) / 10 = 19.0 (NOT naive (10+20)/2 = 15.0)
  const aggRes = aggregateRollupBuckets(
    [
      { bucket: "2026-11-23", rowCount: 1, sumValue: 10, minValue: 10, maxValue: 10, violationCount: 0 },
      { bucket: "2026-11-24", rowCount: 9, sumValue: 180, minValue: 18, maxValue: 22, violationCount: 2 }
    ],
    { agg: "avg", activeParameter: { minParam: 15, maxParam: 21 } }
  );
  assert.equal(aggRes.kpi.rowCount, 10);
  assert.equal(aggRes.kpi.value, 19);
  assert.equal(aggRes.kpi.min, 10);
  assert.equal(aggRes.kpi.max, 22);
  assert.equal(aggRes.kpi.violationCount, 2);
  assert.equal(aggRes.kpi.violationRatePct, 20);
  assert.equal(aggRes.series[0].value, 10);
  assert.equal(aggRes.series[1].value, 20);
});

test("API lifecycle, security guards, pagination, cursor, export, alarm ack, RBAC, access scope, last-admin, and login limiters", async () => {
  const testPort = "4021";
  const baseUrl = `http://127.0.0.1:${testPort}/api`;
  const ts = Date.now();
  const tempUsername = `qa_temp_user_${ts}`;
  const tempAdminUsername = `qa_temp_admin_${ts}`;
  const probeUsername = `qa_lockout_probe_${ts}`;
  const tempPassword = "QaTempPass!2026#1";
  const tempPassword2 = "QaTempPass!2026#2";
  const testAckFingerprint = `qa:test:${ts}`;

  const child = spawn(process.execPath, [path.join("backend", "src", "server.js")], {
    env: {
      ...process.env,
      PORT: testPort,
      CORE_DB_NAME: process.env.CORE_DB_NAME,
      LOG_FORMAT: "json"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  let logs = "";
  child.stdout.on("data", d => { logs += d.toString(); });
  child.stderr.on("data", d => { logs += d.toString(); });

  async function waitReady() {
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`${baseUrl}/health`);
        if (res.ok) return;
      } catch {}
      await new Promise(r => setTimeout(r, 200));
    }
    throw new Error(`Test API did not become healthy. Logs:\n${logs}`);
  }

  let startLogId = 0;
  try {
    await waitReady();
    const [[maxLogRow]] = await pool.query("SELECT COALESCE(MAX(id), 0) AS maxId FROM activity_logs");
    startLogId = Number(maxLogRow?.maxId || 0);

    // 1. Health check verifies Core DB, X-Request-Id header & pre-auth rejection
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    assert.ok(healthRes.headers.get("x-request-id"));
    assert.deepEqual(await healthRes.json(), { ok: true, db: "ok" });

    const unauthRes = await fetch(`${baseUrl}/bootstrap`);
    assert.equal(unauthRes.status, 401);

    // 2. CSRF Origin guard rejects foreign Origin on mutating endpoints
    const csrfRes = await fetch(`${baseUrl}/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://evil.example"
      },
      body: JSON.stringify({ username: "x", password: "y" })
    });
    assert.equal(csrfRes.status, 403);

    // 3. Invalid login returns 401 and records LOGIN_FAILED (system/null user)
    const badLoginRes = await fetch(`${baseUrl}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: `nonexistent_qa_${ts}`, password: "WrongPassword123" })
    });
    assert.equal(badLoginRes.status, 401);

    // 4. Valid Admin Login + LOGIN audit log
    const loginRes = await fetch(`${baseUrl}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: process.env.ADMIN_USERNAME,
        password: process.env.ADMIN_PASSWORD
      })
    });
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get("set-cookie");
    assert.ok(setCookie && setCookie.includes("viewer_session="));
    const adminCookie = setCookie.split(";")[0];
    const adminHeaders = {
      Cookie: adminCookie,
      "Content-Type": "application/json",
      "X-Requested-With": "DBViewer"
    };

    // 5. /auth/me omits internal fields and sends Cache-Control: no-store
    const meRes = await fetch(`${baseUrl}/auth/me`, { headers: adminHeaders });
    assert.equal(meRes.status, 200);
    assert.equal(meRes.headers.get("cache-control"), "no-store");
    const meBody = await meRes.json();
    const adminId = meBody.user.id;
    assert.equal("token_version" in meBody.user, false);
    assert.equal("active" in meBody.user, false);

    // 6. Cookie-authenticated mutating request without X-Requested-With is blocked (403)
    const missingHdrRes = await fetch(`${baseUrl}/alarms/acknowledge`, {
      method: "POST",
      headers: { Cookie: adminCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "No header" })
    });
    assert.equal(missingHdrRes.status, 403);

    // 7. Activity logs: pagination, system username search, date/timezone validation
    const actRes = await fetch(`${baseUrl}/activity?action=LOGIN&page=1&limit=10`, { headers: adminHeaders });
    assert.equal(actRes.status, 200);
    const actBody = await actRes.json();
    assert.ok(Array.isArray(actBody.rows));
    assert.equal(actBody.page, 1);
    assert.equal(actBody.limit, 10);
    assert.ok(actBody.rows.length >= 1);
    assert.equal(actBody.rows[0].action, "LOGIN");

    const systemActRes = await fetch(`${baseUrl}/activity?username=Sistem&tzOffset=-420`, { headers: adminHeaders });
    assert.equal(systemActRes.status, 200);
    const systemActBody = await systemActRes.json();
    assert.ok(systemActBody.rows.some(r => r.username === null && r.action === "LOGIN_FAILED"));

    const invertedRangeRes = await fetch(
      `${baseUrl}/activity?from=2026-12-31&to=2026-01-01`,
      { headers: adminHeaders }
    );
    assert.equal(invertedRangeRes.status, 400);

    const badCalendarDateRes = await fetch(`${baseUrl}/activity?from=2026-02-31`, { headers: adminHeaders });
    assert.equal(badCalendarDateRes.status, 400);

    const badTzRes = await fetch(`${baseUrl}/activity?tzOffset=9999`, { headers: adminHeaders });
    assert.equal(badTzRes.status, 400);

    const badActPageRes = await fetch(`${baseUrl}/activity?page=0`, { headers: adminHeaders });
    assert.equal(badActPageRes.status, 400);

    // 8. Invalid :id, limit, and page return 400
    assert.equal((await fetch(`${baseUrl}/tables/abc/rows`, { headers: adminHeaders })).status, 400);
    assert.equal((await fetch(`${baseUrl}/tables/1/rows?limit=1.5`, { headers: adminHeaders })).status, 400);
    assert.equal((await fetch(`${baseUrl}/tables/1/rows?page=1.5`, { headers: adminHeaders })).status, 400);
    assert.equal((await fetch(`${baseUrl}/tables/1/rows?limit=1e20`, { headers: adminHeaders })).status, 400);
    assert.equal((await fetch(`${baseUrl}/tables/1/rows?limit=501`, { headers: adminHeaders })).status, 400);

    // 9. Allowlist host enforcement rejects unapproved host
    const unapprovedHostRes = await fetch(`${baseUrl}/connections`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        connectionName: "QA Unapproved Host",
        host: "192.0.2.99",
        port: 3306,
        username: "readonly",
        password: "Password123456",
        sslEnabled: false
      })
    });
    assert.equal(unapprovedHostRes.status, 400);

    // 10. Duplicate user returns 409
    const dupRes = await fetch(`${baseUrl}/users`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        username: process.env.ADMIN_USERNAME,
        password: "AnotherStrongPassword123",
        role: "user"
      })
    });
    assert.equal(dupRes.status, 409);

    // 11. Pagination, keyset cursor, searchMode, estimatedRows, dataAgeSeconds & streaming export
    const dbsRes = await fetch(`${baseUrl}/databases`, { headers: adminHeaders });
    assert.equal(dbsRes.status, 200);
    const dbs = await dbsRes.json();
    let sampleDb = null;
    let sampleTable = null;
    let ranTrackedQuery = false;
    let ranRollupRefresh = false;

    if (dbs.length > 0) {
      sampleDb = dbs[0];
      const tblRes = await fetch(`${baseUrl}/databases/${sampleDb.id}/tables`, { headers: adminHeaders });
      assert.equal(tblRes.status, 200);
      const tbls = await tblRes.json();
      sampleTable = tbls[0] || null;
      const kal = tbls.find(t => t.table_name === "kalibrasi");
      if (kal) {
        sampleTable = kal;
        const pageRes = await fetch(`${baseUrl}/tables/${kal.id}/rows?limit=2`, { headers: adminHeaders });
        assert.equal(pageRes.status, 200);
        ranTrackedQuery = true;
        const pageBody = await pageRes.json();
        assert.equal(pageBody.rows.length, 2);
        assert.equal(pageBody.hasMore, true);
        assert.equal(pageBody.isLatestView, true);
        assert.equal(pageBody.timeColumnName, "tanggal");
        assert.equal(pageBody.usedCursor, false);
        assert.ok(typeof pageBody.nextCursor === "string" && pageBody.nextCursor.length > 0);
        assert.ok(typeof pageBody.latestDataTimestamp === "string");
        assert.ok(typeof pageBody.dataAgeSeconds === "number");
        assert.ok(pageBody.estimatedRows === null || typeof pageBody.estimatedRows === "number");

        // Keyset cursor pagination check
        const cursorPageRes = await fetch(
          `${baseUrl}/tables/${kal.id}/rows?limit=2&page=2&cursor=${encodeURIComponent(pageBody.nextCursor)}`,
          { headers: adminHeaders }
        );
        assert.equal(cursorPageRes.status, 200);
        const cursorPageBody = await cursorPageRes.json();
        assert.equal(cursorPageBody.usedCursor, true);
        assert.ok(cursorPageBody.rows.length > 0);
        const pkCol = pageBody.columnMeta.find(c => c.COLUMN_KEY === "PRI")?.COLUMN_NAME;
        assert.ok(pkCol);
        assert.equal(pageBody.sortBy, pkCol);
        const page1Keys = new Set(pageBody.rows.map(r => r[pkCol]));
        assert.ok(cursorPageBody.rows.every(r => !page1Keys.has(r[pkCol])));

        // searchMode=prefix and searchMode=exact checks
        const prefixRes = await fetch(
          `${baseUrl}/tables/${kal.id}/rows?limit=50&searchColumn=id_alat&searchMode=prefix&search=PT`,
          { headers: adminHeaders }
        );
        assert.equal(prefixRes.status, 200);
        const prefixBody = await prefixRes.json();
        assert.equal(prefixBody.searchMode, "prefix");
        assert.ok(prefixBody.rows.length > 0);
        assert.ok(prefixBody.rows.every(r => String(r.id_alat).startsWith("PT")));

        const exactRes = await fetch(
          `${baseUrl}/tables/${kal.id}/rows?limit=50&searchColumn=id_alat&searchMode=exact&search=PT001`,
          { headers: adminHeaders }
        );
        assert.equal(exactRes.status, 200);
        const exactBody = await exactRes.json();
        assert.equal(exactBody.searchMode, "exact");
        assert.equal(exactBody.isLatestView, false);
        assert.ok(exactBody.rows.every(r => r.id_alat === "PT001"));

        const exactPartialRes = await fetch(
          `${baseUrl}/tables/${kal.id}/rows?limit=50&searchColumn=id_alat&searchMode=exact&search=PT00`,
          { headers: adminHeaders }
        );
        assert.equal(exactPartialRes.status, 200);
        const exactPartialBody = await exactPartialRes.json();
        assert.equal(exactPartialBody.rows.length, 0);

        // Streaming CSV & JSON export checks + dedicated rate limit header
        const exportCsvRes = await fetch(
          `${baseUrl}/tables/${kal.id}/export?format=csv&searchColumn=id_alat&search=PT001`,
          { headers: adminHeaders }
        );
        assert.equal(exportCsvRes.status, 200);
        assert.ok((exportCsvRes.headers.get("content-type") || "").includes("text/csv"));
        assert.ok((exportCsvRes.headers.get("content-disposition") || "").includes(".csv"));
        assert.equal(exportCsvRes.headers.get("x-export-max-rows"), "5000");
        assert.equal(exportCsvRes.headers.get("ratelimit-limit"), "10");
        const csvBuf = Buffer.from(await exportCsvRes.arrayBuffer());
        assert.deepEqual(csvBuf.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));
        const csvText = csvBuf.subarray(3).toString("utf8");
        assert.ok(csvText.includes("PT001"));

        const exportJsonRes = await fetch(
          `${baseUrl}/tables/${kal.id}/export?format=json&searchColumn=id_alat&search=PT001`,
          { headers: adminHeaders }
        );
        assert.equal(exportJsonRes.status, 200);
        assert.ok((exportJsonRes.headers.get("content-type") || "").includes("application/json"));
        const exportJson = await exportJsonRes.json();
        assert.ok(Array.isArray(exportJson.rows));
        assert.equal(exportJson.table, "kalibrasi");
        assert.equal(exportJson.count, exportJson.rows.length);
        assert.equal(exportJson.truncated, false);

        // Fase 1: FK relations & schema relations on db_kalibrasi_alat.kalibrasi
        const kalStructRes = await fetch(`${baseUrl}/tables/${kal.id}/structure`, { headers: adminHeaders });
        assert.equal(kalStructRes.status, 200);
        const kalStruct = await kalStructRes.json();
        assert.ok(Array.isArray(kalStruct.foreignKeys));
        const alatFk = kalStruct.foreignKeys.find(
          fk => fk.sourceColumn === "id_alat" && fk.targetTable === "alat"
        );
        assert.ok(alatFk && alatFk.targetTableId > 0);

        const dbKal = dbs.find(d => d.id === sampleDb.id);
        if (dbKal) {
          const relsRes = await fetch(`${baseUrl}/databases/${dbKal.id}/relations`, { headers: adminHeaders });
          assert.equal(relsRes.status, 200);
          const relsBody = await relsRes.json();
          assert.ok(Array.isArray(relsBody.relations) && relsBody.relations.length > 0);
        }

        // Fase 1: Data Dictionary CRUD + reflection in /structure
        const dictPutRes = await fetch(`${baseUrl}/dictionary`, {
          method: "PUT",
          headers: adminHeaders,
          body: JSON.stringify({
            connectionId: sampleDb.connection_id,
            schemaName: sampleDb.schema_name,
            tableName: kal.table_name,
            columnName: "hasil",
            description: `QA_DICT_${ts}`,
            unit: "bar",
            metricFormula: "Pengukuran titik nol"
          })
        });
        assert.equal(dictPutRes.status, 200);
        const dictGetRes = await fetch(`${baseUrl}/dictionary?tableId=${kal.id}`, { headers: adminHeaders });
        assert.equal(dictGetRes.status, 200);
        const dictGetBody = await dictGetRes.json();
        assert.ok(dictGetBody.entries.some(e => e.column_name === "hasil" && e.description === `QA_DICT_${ts}`));

        const kalStructAfterDict = await (
          await fetch(`${baseUrl}/tables/${kal.id}/structure`, { headers: adminHeaders })
        ).json();
        assert.ok(kalStructAfterDict.dictionary.some(e => e.column_name === "hasil" && e.description === `QA_DICT_${ts}`));

        // Clean up QA dictionary entry via empty fields
        const dictDelRes = await fetch(`${baseUrl}/dictionary`, {
          method: "PUT",
          headers: adminHeaders,
          body: JSON.stringify({
            connectionId: sampleDb.connection_id,
            schemaName: sampleDb.schema_name,
            tableName: kal.table_name,
            columnName: "hasil",
            description: "",
            unit: "",
            metricFormula: ""
          })
        });
        assert.equal(dictDelRes.status, 200);
      }

      // Fase 1: Overview Operational KPIs & Freshness SLA
      const ovRes = await fetch(`${baseUrl}/overview/health-summary?refresh=1`, { headers: adminHeaders });
      assert.equal(ovRes.status, 200);
      const ovBody = await ovRes.json();
      assert.ok(ovBody.summary && ovBody.summary.monitoredTables > 0);
      assert.ok(Array.isArray(ovBody.freshness) && ovBody.freshness.length > 0);
      assert.ok(Array.isArray(ovBody.coverage) && ovBody.coverage.length > 0);
      const labCov = ovBody.coverage.find(c => c.entityTable === "laboratorium");
      if (labCov) {
        assert.ok(labCov.totalEntities > 0);
        assert.equal(labCov.activeEntities + labCov.silentEntities, labCov.totalEntities);
      }
      assert.ok(Array.isArray(ovBody.statusAlerts));
      if (kal) {
        assert.ok(ovBody.statusAlerts.some(a => a.tableName === "kalibrasi" && a.failCount >= 4));
      }

      const dbLab = dbs.find(d => d.schema_name === "db_monitoring_lab");
      if (dbLab) {
        const labTbls = await (
          await fetch(`${baseUrl}/databases/${dbLab.id}/tables`, { headers: adminHeaders })
        ).json();
        const sensorTbl = labTbls.find(t => t.table_name === "sensor");
        const viewMonitoring = labTbls.find(t => t.table_name === "v_data_monitoring");
        const pengukuranTbl = labTbls.find(t => t.table_name === "pengukuran");

        if (sensorTbl) {
          // Composite PK must NOT use single-col cursor and must never skip rows across pages
          const collected = new Set();
          let pNum = 1;
          while (pNum <= 10) {
            const pBody = await (
              await fetch(`${baseUrl}/tables/${sensorTbl.id}/rows?limit=5&page=${pNum}`, {
                headers: adminHeaders
              })
            ).json();
            assert.equal(pBody.nextCursor, null);
            assert.equal(pBody.usedCursor, false);
            for (const row of pBody.rows) {
              collected.add(`${row.id_sensor}|${row.id_parameter}`);
            }
            if (!pBody.hasMore) break;
            pNum += 1;
          }
          assert.equal(collected.size, 25);
        }

        if (viewMonitoring) {
          const vRes = await fetch(`${baseUrl}/tables/${viewMonitoring.id}/rows?limit=5`, {
            headers: adminHeaders
          });
          assert.equal(vRes.status, 200);
          const vBody = await vRes.json();
          assert.equal(vBody.rowCountSource, "view_exact");
          assert.ok(typeof vBody.estimatedRows === "number" && vBody.estimatedRows >= 966);
          assert.ok(typeof vBody.serverTimeZone === "string" && vBody.serverTimeZone.startsWith("UTC"));
        }

        if (pengukuranTbl) {
          const mixedSumRes = await fetch(
            `${baseUrl}/tables/${pengukuranTbl.id}/summary?column=nilai_pengukuran`,
            { headers: adminHeaders }
          );
          assert.equal(mixedSumRes.status, 200);
          const mixedSum = await mixedSumRes.json();
          assert.equal(mixedSum.mixedUnits, true);
          assert.equal(mixedSum.distinctUnits, 5);
          assert.ok(mixedSum.totalRows >= 966);

          const suhSumRes = await fetch(
            `${baseUrl}/tables/${pengukuranTbl.id}/summary?column=nilai_pengukuran&searchColumn=id_parameter&searchMode=exact&search=1`,
            { headers: adminHeaders }
          );
          assert.equal(suhSumRes.status, 200);
          const suhSum = await suhSumRes.json();
          assert.equal(suhSum.mixedUnits, false);
          assert.equal(suhSum.distinctUnits, 1);
          assert.ok(Math.abs(suhSum.min - 24.71) < 0.05);
          assert.ok(Math.abs(suhSum.max - 31.8) < 0.05);

          const badSumRes = await fetch(
            `${baseUrl}/tables/${pengukuranTbl.id}/summary?column=waktu_pengukuran`,
            { headers: adminHeaders }
          );
          assert.equal(badSumRes.status, 400);

          // Fase 1: Multi-column structured filters + multi-sort consistency across /rows, /summary, and /export
          const suhuGt30Filters = JSON.stringify([
            { column: "id_parameter", op: "eq", value: "1" },
            { column: "nilai_pengukuran", op: "gt", value: "30" }
          ]);
          const fRowsRes = await fetch(
            `${baseUrl}/tables/${pengukuranTbl.id}/rows?limit=50&filters=${encodeURIComponent(
              suhuGt30Filters
            )}&sort=${encodeURIComponent("id_parameter:asc,nilai_pengukuran:desc")}`,
            { headers: adminHeaders }
          );
          assert.equal(fRowsRes.status, 200);
          const fRowsBody = await fRowsRes.json();
          assert.equal(fRowsBody.usedCursor, false);
          assert.equal(fRowsBody.isLatestView, false);
          assert.equal(fRowsBody.sortSpecs.length, 2);
          assert.ok(fRowsBody.rows.length > 0);
          assert.ok(
            fRowsBody.rows.every(
              r => Number(r.id_parameter) === 1 && Number(r.nilai_pengukuran) > 30
            )
          );
          for (let i = 1; i < fRowsBody.rows.length; i++) {
            assert.ok(
              Number(fRowsBody.rows[i - 1].nilai_pengukuran) >=
                Number(fRowsBody.rows[i].nilai_pengukuran)
            );
          }

          const fSumRes = await fetch(
            `${baseUrl}/tables/${pengukuranTbl.id}/summary?column=nilai_pengukuran&filters=${encodeURIComponent(
              suhuGt30Filters
            )}`,
            { headers: adminHeaders }
          );
          assert.equal(fSumRes.status, 200);
          const fSumBody = await fSumRes.json();
          assert.equal(fSumBody.mixedUnits, false);
          assert.ok(fSumBody.min > 30);

          const fExportRes = await fetch(
            `${baseUrl}/tables/${pengukuranTbl.id}/export?format=json&filters=${encodeURIComponent(
              suhuGt30Filters
            )}`,
            { headers: adminHeaders }
          );
          assert.equal(fExportRes.status, 200);
          const fExportBody = await fExportRes.json();
          assert.equal(fExportBody.count, fSumBody.totalRows);

          const dateRangeFilters = JSON.stringify([
            {
              column: "waktu_pengukuran",
              op: "between",
              value: "2026-11-01",
              valueTo: "2026-12-31"
            }
          ]);
          const dateRowsRes = await fetch(
            `${baseUrl}/tables/${pengukuranTbl.id}/rows?limit=5&filters=${encodeURIComponent(
              dateRangeFilters
            )}`,
            { headers: adminHeaders }
          );
          assert.equal(dateRowsRes.status, 200);

          const badFilterRes = await fetch(
            `${baseUrl}/tables/${pengukuranTbl.id}/rows?filters=${encodeURIComponent(
              JSON.stringify([{ column: "nilai_pengukuran", op: "between", value: "50", valueTo: "10" }])
            )}`,
            { headers: adminHeaders }
          );
          assert.equal(badFilterRes.status, 400);

          // Fase 2: Analytics Query Unit Guard, time-series, groupBy + zeroDataEntities
          const guardRes = await fetch(`${baseUrl}/analytics/query`, {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
              tableId: pengukuranTbl.id,
              agg: "avg",
              granularity: "day"
            })
          });
          assert.equal(guardRes.status, 200);
          const guardBody = await guardRes.json();
          assert.equal(guardBody.unitGuard.triggered, true);
          assert.ok(guardBody.meta.availableParameters.length >= 2);

          const anRes = await fetch(`${baseUrl}/analytics/query`, {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
              tableId: pengukuranTbl.id,
              agg: "avg",
              parameterId: "1",
              groupBy: "id_sensor",
              granularity: "day",
              comparePrevious: true
            })
          });
          assert.equal(anRes.status, 200);
          const anBody = await anRes.json();
          assert.equal(anBody.unitGuard.triggered, false);
          assert.ok(anBody.kpi && anBody.kpi.rowCount > 0);
          assert.equal(anBody.meta.activeParameter?.id, "1");
          assert.ok(Array.isArray(anBody.series) && anBody.series.length > 0);
          assert.ok(Array.isArray(anBody.groups) && anBody.groups.length > 0);
          assert.ok(Array.isArray(anBody.zeroDataEntities));

          // Fase 3: High limit=250 support for frontend Virtual Scroll
          const virtRowsRes = await fetch(
            `${baseUrl}/tables/${pengukuranTbl.id}/rows?limit=250`,
            { headers: adminHeaders }
          );
          assert.equal(virtRowsRes.status, 200);
          const virtRowsBody = await virtRowsRes.json();
          assert.equal(virtRowsBody.rows.length, 250);

          // Fase 3: Materialized Rollup Cache exact reconciliation vs Live Source
          const rollupRefreshRes = await fetch(`${baseUrl}/analytics/rollup/refresh`, {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({ tableId: pengukuranTbl.id, granularity: "both" })
          });
          assert.equal(rollupRefreshRes.status, 200);
          ranRollupRefresh = true;
          const rollupRefreshBody = await rollupRefreshRes.json();
          assert.equal(rollupRefreshBody.ok, true);
          assert.ok(rollupRefreshBody.bucketsWritten > 0);

          const cachedAnRes = await fetch(`${baseUrl}/analytics/query`, {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
              tableId: pengukuranTbl.id,
              agg: "avg",
              parameterId: "1",
              granularity: "day",
              comparePrevious: true
            })
          });
          assert.equal(cachedAnRes.status, 200);
          const cachedAnBody = await cachedAnRes.json();
          assert.equal(cachedAnBody.cacheSource, "rollup_cache");

          const liveAnRes = await fetch(`${baseUrl}/analytics/query`, {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
              tableId: pengukuranTbl.id,
              agg: "avg",
              parameterId: "1",
              granularity: "day",
              comparePrevious: true,
              refresh: true
            })
          });
          assert.equal(liveAnRes.status, 200);
          const liveAnBody = await liveAnRes.json();
          assert.equal(liveAnBody.cacheSource, "live_source");
          assert.equal(cachedAnBody.kpi.rowCount, liveAnBody.kpi.rowCount);
          assert.ok(Math.abs(cachedAnBody.kpi.value - liveAnBody.kpi.value) < 0.001);
          assert.ok(Math.abs(cachedAnBody.kpi.min - liveAnBody.kpi.min) < 0.001);
          assert.ok(Math.abs(cachedAnBody.kpi.max - liveAnBody.kpi.max) < 0.001);
          assert.equal(cachedAnBody.series.length, liveAnBody.series.length);
          for (let i = 0; i < liveAnBody.series.length; i++) {
            assert.equal(cachedAnBody.series[i].bucket, liveAnBody.series[i].bucket);
            assert.equal(cachedAnBody.series[i].count, liveAnBody.series[i].count);
            assert.ok(Math.abs(cachedAnBody.series[i].value - liveAnBody.series[i].value) <= 0.002);
          }
        }

        // Fase 3: Automated Data Quality Monitor live detections on db_monitoring_lab
        const dqScanRes = await fetch(`${baseUrl}/data-quality/scan`, {
          method: "POST",
          headers: adminHeaders
        });
        assert.equal(dqScanRes.status, 200);
        const dqScanBody = await dqScanRes.json();
        assert.equal(dqScanBody.ok, true);
        assert.ok(dqScanBody.scanResult.scannedTables > 0);

        const dqTruncEmail = dqScanBody.findings.find(
          f => f.tableName === "pengguna" && f.checkType === "varchar_truncation" && f.columnName === "email"
        );
        assert.ok(dqTruncEmail && dqTruncEmail.affectedCount >= 1);
        assert.equal(dqTruncEmail.summaryText.includes("@"), false);
        assert.equal(JSON.stringify(dqTruncEmail.details || {}).includes("@"), false);

        assert.ok(
          dqScanBody.findings.some(
            f => f.tableName === "pengukuran" && f.checkType === "timestamp_duplicate" && f.affectedCount >= 1
          )
        );
        assert.ok(
          dqScanBody.findings.some(
            f => f.tableName === "pengukuran" && f.checkType === "interval_gap" && f.affectedCount >= 1
          )
        );

        // Fase 2: Query Lab schema hints, SELECT/EXPLAIN, rejection of DML, Saved Queries CRUD
        const hintsRes = await fetch(`${baseUrl}/query/schema-hints?databaseId=${dbLab.id}`, {
          headers: adminHeaders
        });
        assert.equal(hintsRes.status, 200);
        const hintsBody = await hintsRes.json();
        assert.ok(hintsBody.tables.some(t => t.tableName === "pengukuran"));

        const explainExecRes = await fetch(`${baseUrl}/query/execute`, {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({
            connectionId: dbLab.connection_id,
            schemaName: dbLab.schema_name,
            sql: "EXPLAIN SELECT * FROM pengukuran WHERE id_parameter = 1 LIMIT 5",
            mode: "explain"
          })
        });
        assert.equal(explainExecRes.status, 200);
        ranTrackedQuery = true;
        const explainBody = await explainExecRes.json();
        assert.equal(explainBody.mode, "explain");
        assert.ok(explainBody.rows.length >= 1);

        const dmlRejectRes = await fetch(`${baseUrl}/query/execute`, {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({
            connectionId: dbLab.connection_id,
            schemaName: dbLab.schema_name,
            sql: "DELETE FROM pengukuran WHERE id_parameter = 1"
          })
        });
        assert.equal(dmlRejectRes.status, 400);

        const adminPiiQueryRes = await fetch(`${baseUrl}/query/execute`, {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({
            connectionId: dbLab.connection_id,
            schemaName: dbLab.schema_name,
            sql: "SELECT id_pengguna, email AS alias_e, password AS alias_p FROM pengguna LIMIT 2"
          })
        });
        assert.equal(adminPiiQueryRes.status, 200);
        const adminPiiQueryBody = await adminPiiQueryRes.json();
        assert.ok(adminPiiQueryBody.maskedColumns.includes("alias_p"));
        assert.ok(adminPiiQueryBody.rows.every(r => r.alias_p === "[TERLINDUNGI]"));

        const saveQueryRes = await fetch(`${baseUrl}/query/saved`, {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({
            connectionId: dbLab.connection_id,
            schemaName: dbLab.schema_name,
            title: `QA_SAVED_${ts}`,
            sqlText: "SELECT id_parameter, COUNT(*) AS total FROM pengukuran GROUP BY id_parameter LIMIT 20"
          })
        });
        assert.equal(saveQueryRes.status, 201);
        const savedId = (await saveQueryRes.json()).query.id;

        const listSavedRes = await fetch(`${baseUrl}/query/saved`, { headers: adminHeaders });
        assert.equal(listSavedRes.status, 200);
        assert.ok((await listSavedRes.json()).queries.some(q => q.id === savedId));

        assert.equal(
          (await fetch(`${baseUrl}/query/saved/${savedId}`, { method: "DELETE", headers: adminHeaders })).status,
          200
        );
      }
    }

    // 12. Alarm acknowledgment with note persists to DB and surfaces in /bootstrap
    const ackRes = await fetch(`${baseUrl}/alarms/acknowledge`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        fingerprint: testAckFingerprint,
        priority: "HIGH",
        reason: "QA Test Alarm Ack",
        servers: ["Testing"],
        note: `QA_ACK_NOTE_${ts}`
      })
    });
    assert.equal(ackRes.status, 200);
    const ackBody = await ackRes.json();
    assert.equal(ackBody.ok, true);
    assert.equal(ackBody.fingerprint, testAckFingerprint);
    assert.equal(ackBody.acknowledgedBy, process.env.ADMIN_USERNAME);
    assert.equal(ackBody.note, `QA_ACK_NOTE_${ts}`);

    const bootAfterAckRes = await fetch(`${baseUrl}/bootstrap`, { headers: adminHeaders });
    assert.equal(bootAfterAckRes.status, 200);
    const bootAfterAck = await bootAfterAckRes.json();
    assert.ok(bootAfterAck.alarmAcks && bootAfterAck.alarmAcks[testAckFingerprint]);
    assert.equal(bootAfterAck.alarmAcks[testAckFingerprint].acknowledgedBy, process.env.ADMIN_USERNAME);
    assert.equal(bootAfterAck.alarmAcks[testAckFingerprint].note, `QA_ACK_NOTE_${ts}`);

    // 13. Non-admin lifecycle, granular connection RBAC, password guard, role/status/reset, logout replay & delete
    const createTempRes = await fetch(`${baseUrl}/users`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        username: tempUsername,
        password: tempPassword,
        role: "user"
      })
    });
    assert.equal(createTempRes.status, 201);
    const createTempBody = await createTempRes.json();
    const tempUserId = createTempBody.id;
    assert.ok(Number.isInteger(tempUserId) && tempUserId > 0);

    // Cannot restrict admin accounts
    const adminAccessDenyRes = await fetch(`${baseUrl}/users/${adminId}/access`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ restrictConnections: true, connectionIds: [] })
    });
    assert.equal(adminAccessDenyRes.status, 400);

    const userLoginRes = await fetch(`${baseUrl}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: tempUsername, password: tempPassword })
    });
    assert.equal(userLoginRes.status, 200);
    const userCookie = userLoginRes.headers.get("set-cookie").split(";")[0];
    const userHeaders = {
      Cookie: userCookie,
      "Content-Type": "application/json",
      "X-Requested-With": "DBViewer"
    };

    const userBootRes = await fetch(`${baseUrl}/bootstrap`, { headers: userHeaders });
    assert.equal(userBootRes.status, 200);
    const userBoot = await userBootRes.json();
    for (const c of userBoot.connections) {
      assert.equal(c.host, null);
      assert.equal(c.port, null);
      assert.equal(c.mysql_username, null);
    }

    const userConnsRes = await fetch(`${baseUrl}/connections`, { headers: userHeaders });
    assert.equal(userConnsRes.status, 200);
    const userConns = await userConnsRes.json();
    for (const c of userConns) {
      assert.equal(c.host, null);
      assert.equal(c.port, null);
      assert.equal(c.mysql_username, null);
    }

    // Granular connection access restriction check
    const restrictZeroRes = await fetch(`${baseUrl}/users/${tempUserId}/access`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ restrictConnections: true, connectionIds: [] })
    });
    assert.equal(restrictZeroRes.status, 200);

    const emptyBoot = await (await fetch(`${baseUrl}/bootstrap`, { headers: userHeaders })).json();
    assert.equal(emptyBoot.connections.length, 0);
    assert.equal(emptyBoot.databases.length, 0);
    assert.equal(emptyBoot.stats.tables, 0);
    assert.equal((await (await fetch(`${baseUrl}/databases`, { headers: userHeaders })).json()).length, 0);

    const emptyOverview = await (
      await fetch(`${baseUrl}/overview/health-summary?refresh=1`, { headers: userHeaders })
    ).json();
    assert.equal(emptyOverview.summary.monitoredTables, 0);

    const userDictPutRes = await fetch(`${baseUrl}/dictionary`, {
      method: "PUT",
      headers: userHeaders,
      body: JSON.stringify({
        connectionId: 1,
        schemaName: "db_monitoring_lab",
        tableName: "pengukuran",
        description: "should be forbidden"
      })
    });
    assert.equal(userDictPutRes.status, 403);

    if (sampleDb) {
      assert.equal(
        (await fetch(`${baseUrl}/databases/${sampleDb.id}/tables`, { headers: userHeaders })).status,
        403
      );
      if (sampleTable) {
        assert.equal(
          (await fetch(`${baseUrl}/tables/${sampleTable.id}/rows`, { headers: userHeaders })).status,
          403
        );
      }
      const grantOneRes = await fetch(`${baseUrl}/users/${tempUserId}/access`, {
        method: "PUT",
        headers: adminHeaders,
        body: JSON.stringify({ restrictConnections: true, connectionIds: [sampleDb.connection_id] })
      });
      assert.equal(grantOneRes.status, 200);
      const grantedDbs = await (await fetch(`${baseUrl}/databases`, { headers: userHeaders })).json();
      assert.ok(grantedDbs.some(d => d.id === sampleDb.id));
      if (sampleTable) {
        assert.equal(
          (await fetch(`${baseUrl}/tables/${sampleTable.id}/rows?limit=5`, { headers: userHeaders })).status,
          200
        );
        ranTrackedQuery = true;
      }
    }

    // Non-admin without canRunSql is denied Query Lab
    assert.equal(
      (await fetch(`${baseUrl}/query/execute`, {
        method: "POST",
        headers: userHeaders,
        body: JSON.stringify({ connectionId: 1, sql: "SELECT 1" })
      })).status,
      403
    );

    // Restore unrestricted access AND enable canRunSql to test PII masking & Query Lab anti-bypass
    await fetch(`${baseUrl}/users/${tempUserId}/access`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ restrictConnections: false, connectionIds: [], canRunSql: true })
    });
    const userMeAfterSql = await (await fetch(`${baseUrl}/auth/me`, { headers: userHeaders })).json();
    assert.equal(userMeAfterSql.user.can_run_sql, true);

    const dbLabForMask = dbs.find(d => d.schema_name === "db_monitoring_lab");
    if (dbLabForMask) {
      const labTbls = await (
        await fetch(`${baseUrl}/databases/${dbLabForMask.id}/tables`, { headers: adminHeaders })
      ).json();
      const penggunaTbl = labTbls.find(t => t.table_name === "pengguna");
      if (penggunaTbl) {
        const userPiiBody = await (
          await fetch(`${baseUrl}/tables/${penggunaTbl.id}/rows?limit=5`, { headers: userHeaders })
        ).json();
        assert.ok(userPiiBody.maskedColumns.includes("password"));
        assert.ok(userPiiBody.maskedColumns.includes("email"));
        assert.ok(userPiiBody.rows.every(r => r.password === "[TERLINDUNGI]" && String(r.email).includes("***")));

        // Anti-bypass Query Lab test for non-admin with alias renaming PII columns
        const userAliasSqlRes = await fetch(`${baseUrl}/query/execute`, {
          method: "POST",
          headers: userHeaders,
          body: JSON.stringify({
            connectionId: dbLabForMask.connection_id,
            schemaName: dbLabForMask.schema_name,
            sql: "SELECT id_pengguna, email AS alias_email, password AS alias_secret FROM pengguna LIMIT 2"
          })
        });
        assert.equal(userAliasSqlRes.status, 200);
        const userAliasSqlBody = await userAliasSqlRes.json();
        assert.ok(userAliasSqlBody.maskedColumns.includes("alias_email"));
        assert.ok(userAliasSqlBody.maskedColumns.includes("alias_secret"));
        assert.ok(
          userAliasSqlBody.rows.every(
            r => r.alias_secret === "[TERLINDUNGI]" && String(r.alias_email).includes("***")
          )
        );

        const adminPiiBody = await (
          await fetch(`${baseUrl}/tables/${penggunaTbl.id}/rows?limit=5`, { headers: adminHeaders })
        ).json();
        assert.ok(adminPiiBody.maskedColumns.includes("password"));
        assert.ok(adminPiiBody.rows.every(r => r.password === "[TERLINDUNGI]"));

        // Non-admin search oracle on masked column must be blocked (search & structured filters)
        const oracleEmailRes = await fetch(
          `${baseUrl}/tables/${penggunaTbl.id}/rows?searchColumn=email&search=a`,
          { headers: userHeaders }
        );
        assert.equal(oracleEmailRes.status, 400);

        const oracleFilterRes = await fetch(
          `${baseUrl}/tables/${penggunaTbl.id}/rows?filters=${encodeURIComponent(
            JSON.stringify([{ column: "email", op: "contains", value: "a" }])
          )}`,
          { headers: userHeaders }
        );
        assert.equal(oracleFilterRes.status, 400);

        const userExportPiiRes = await fetch(
          `${baseUrl}/tables/${penggunaTbl.id}/export?format=csv`,
          { headers: userHeaders }
        );
        assert.equal(userExportPiiRes.status, 200);
        const exportedCsv = await userExportPiiRes.text();
        assert.ok(exportedCsv.includes("[TERLINDUNGI]"));
        assert.ok(exportedCsv.includes("***"));
      }
    }

    assert.equal((await fetch(`${baseUrl}/users`, { headers: userHeaders })).status, 403);
    assert.equal((await fetch(`${baseUrl}/activity`, { headers: userHeaders })).status, 403);

    // Fase 2: Telemetry ingestion + admin-only observability snapshot
    const telOkRes = await fetch(`${baseUrl}/telemetry/event`, {
      method: "POST",
      headers: userHeaders,
      body: JSON.stringify({ eventName: "tab_view", target: `qa_target_${ts}`, meta: { tab: "analytics" } })
    });
    assert.equal(telOkRes.status, 200);
    const telBadRes = await fetch(`${baseUrl}/telemetry/event`, {
      method: "POST",
      headers: userHeaders,
      body: JSON.stringify({ eventName: "invalid_event_name" })
    });
    assert.equal(telBadRes.status, 400);

    assert.equal((await fetch(`${baseUrl}/observability/metrics`, { headers: userHeaders })).status, 403);
    assert.equal((await fetch(`${baseUrl}/data-quality/scan`, { method: "POST", headers: userHeaders })).status, 403);
    assert.equal(
      (await fetch(`${baseUrl}/analytics/rollup/refresh`, {
        method: "POST",
        headers: userHeaders,
        body: JSON.stringify({ tableId: 1, granularity: "day" })
      })).status,
      403
    );

    const userDqSummaryRes = await fetch(`${baseUrl}/data-quality/summary`, { headers: userHeaders });
    assert.equal(userDqSummaryRes.status, 200);
    const userDqSummary = await userDqSummaryRes.json();
    for (const f of userDqSummary.findings || []) {
      if (f.columnName === "email" || f.columnName === "password") {
        assert.deepEqual(f.filterSuggestion, []);
      }
    }

    const obsRes = await fetch(`${baseUrl}/observability/metrics`, { headers: adminHeaders });
    assert.equal(obsRes.status, 200);
    const obsBody = await obsRes.json();
    assert.ok(obsBody.runtime && typeof obsBody.runtime.totalQueries === "number");
    if (ranTrackedQuery) {
      assert.ok(obsBody.runtime.totalQueries > 0);
    } else {
      assert.ok(obsBody.runtime.totalQueries >= 0);
    }
    assert.ok(obsBody.usage7d.events.some(e => e.eventName === "tab_view"));
    assert.ok(obsBody.rollupCache && typeof obsBody.rollupCache.totalBuckets === "number");
    if (ranRollupRefresh) {
      assert.ok(obsBody.rollupCache.totalBuckets > 0);
    } else {
      assert.ok(obsBody.rollupCache.totalBuckets >= 0);
    }
    assert.ok(obsBody.dataQuality && typeof obsBody.dataQuality.lastScanTablesCount === "number");

    // Wrong current password returns 400 INVALID_CURRENT_PASSWORD (not 401 session failure)
    const wrongCurrPassRes = await fetch(`${baseUrl}/auth/change-password`, {
      method: "POST",
      headers: userHeaders,
      body: JSON.stringify({ currentPassword: "WrongCurrentPassword123", newPassword: tempPassword2 })
    });
    assert.equal(wrongCurrPassRes.status, 400);
    assert.equal((await wrongCurrPassRes.json()).code, "INVALID_CURRENT_PASSWORD");

    const samePassRes = await fetch(`${baseUrl}/auth/change-password`, {
      method: "POST",
      headers: userHeaders,
      body: JSON.stringify({ currentPassword: tempPassword, newPassword: tempPassword })
    });
    assert.equal(samePassRes.status, 400);

    // Admin updates role -> revokes old temp user token
    const rolePromoteRes = await fetch(`${baseUrl}/users/${tempUserId}/role`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ role: "admin" })
    });
    assert.equal(rolePromoteRes.status, 200);
    assert.equal((await fetch(`${baseUrl}/auth/me`, { headers: userHeaders })).status, 401);

    const roleDemoteRes = await fetch(`${baseUrl}/users/${tempUserId}/role`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ role: "user" })
    });
    assert.equal(roleDemoteRes.status, 200);

    // Admin deactivates, reactivates, then resets password
    assert.equal(
      (await fetch(`${baseUrl}/users/${tempUserId}/status`, {
        method: "PATCH",
        headers: adminHeaders,
        body: JSON.stringify({ active: false })
      })).status,
      200
    );
    assert.equal(
      (await fetch(`${baseUrl}/users/${tempUserId}/status`, {
        method: "PATCH",
        headers: adminHeaders,
        body: JSON.stringify({ active: true })
      })).status,
      200
    );
    assert.equal(
      (await fetch(`${baseUrl}/users/${tempUserId}/reset-password`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ newPassword: tempPassword2 })
      })).status,
      200
    );

    // Re-login with reset password and verify logout + replay protection
    const userLogin2Res = await fetch(`${baseUrl}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: tempUsername, password: tempPassword2 })
    });
    assert.equal(userLogin2Res.status, 200);
    const userCookie2 = userLogin2Res.headers.get("set-cookie").split(";")[0];
    const userHeaders2 = {
      Cookie: userCookie2,
      "Content-Type": "application/json",
      "X-Requested-With": "DBViewer"
    };

    assert.equal((await fetch(`${baseUrl}/auth/logout`, { method: "POST", headers: userHeaders2 })).status, 200);
    assert.equal((await fetch(`${baseUrl}/auth/me`, { headers: userHeaders2 })).status, 401);

    const [[tvBeforeReplay]] = await pool.execute("SELECT token_version FROM users WHERE id = ?", [tempUserId]);
    assert.equal((await fetch(`${baseUrl}/auth/logout`, { method: "POST", headers: userHeaders2 })).status, 200);
    const [[tvAfterReplay]] = await pool.execute("SELECT token_version FROM users WHERE id = ?", [tempUserId]);
    assert.equal(Number(tvAfterReplay.token_version), Number(tvBeforeReplay.token_version));

    assert.equal((await fetch(`${baseUrl}/users/${tempUserId}`, { method: "DELETE", headers: adminHeaders })).status, 200);

    // 14. Per-account login limiter isolates brute force without locking out other users on same IP
    for (let i = 0; i < 10; i++) {
      const attemptRes = await fetch(`${baseUrl}/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: probeUsername, password: "WrongPassword123" })
      });
      assert.equal(attemptRes.status, 401);
    }
    const lockedRes = await fetch(`${baseUrl}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: probeUsername, password: "WrongPassword123" })
    });
    assert.equal(lockedRes.status, 429);

    const adminStillAllowedRes = await fetch(`${baseUrl}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: process.env.ADMIN_USERNAME,
        password: process.env.ADMIN_PASSWORD
      })
    });
    assert.equal(adminStillAllowedRes.status, 200);

    // 15. Transactional Last-Admin concurrent deactivation protection
    const createTempAdminRes = await fetch(`${baseUrl}/users`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        username: tempAdminUsername,
        password: tempPassword,
        role: "admin"
      })
    });
    assert.equal(createTempAdminRes.status, 201);
    const tempAdminId = (await createTempAdminRes.json()).id;

    const [[activeAdminCount]] = await pool.query(
      "SELECT COUNT(*) AS total FROM users WHERE role = 'admin' AND active = 1"
    );
    if (Number(activeAdminCount.total) === 2) {
      const admin2LoginRes = await fetch(`${baseUrl}/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: tempAdminUsername, password: tempPassword })
      });
      assert.equal(admin2LoginRes.status, 200);
      const admin2Cookie = admin2LoginRes.headers.get("set-cookie").split(";")[0];
      const admin2Headers = {
        Cookie: admin2Cookie,
        "Content-Type": "application/json",
        "X-Requested-With": "DBViewer"
      };

      const [r1, r2] = await Promise.all([
        fetch(`${baseUrl}/users/${tempAdminId}/status`, {
          method: "PATCH",
          headers: adminHeaders,
          body: JSON.stringify({ active: false })
        }),
        fetch(`${baseUrl}/users/${adminId}/status`, {
          method: "PATCH",
          headers: admin2Headers,
          body: JSON.stringify({ active: false })
        })
      ]);

      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [200, 409]);
      const rejectedBody = r1.status === 409 ? await r1.json() : await r2.json();
      assert.equal(rejectedBody.code, "LAST_ADMIN_PROTECTED");

      await pool.execute(
        "UPDATE users SET active = 1, role = 'admin' WHERE username = ?",
        [process.env.ADMIN_USERNAME]
      );
    }
  } finally {
    try {
      await pool.execute(
        "UPDATE users SET active = 1, role = 'admin' WHERE username = ?",
        [process.env.ADMIN_USERNAME]
      );
      await pool.execute("DELETE FROM alarm_acknowledgments WHERE fingerprint = ?", [testAckFingerprint]);
      await pool.execute("DELETE FROM data_dictionary WHERE description LIKE ?", [`QA_DICT_${ts}%`]);
      await pool.execute("DELETE FROM saved_queries WHERE title LIKE ?", [`QA_SAVED_${ts}%`]);
      await pool.execute("DELETE FROM ui_events WHERE target = ?", [`qa_target_${ts}`]);
      await pool.execute("DELETE FROM users WHERE username IN (?, ?)", [tempUsername, tempAdminUsername]);
      if (startLogId > 0) {
        await pool.execute(
          `DELETE FROM activity_logs
           WHERE id > ?
             AND (details LIKE ? OR details LIKE ? OR details LIKE ? OR details LIKE ? OR details LIKE ? OR action IN ('UPDATE_DATA_DICTIONARY', 'QUERY_LAB_EXECUTE', 'DATA_QUALITY_SCAN', 'REFRESH_ANALYTICS_ROLLUP'))`,
          [
            startLogId,
            `%${tempUsername}%`,
            `%${tempAdminUsername}%`,
            `%nonexistent_qa_${ts}%`,
            `%${probeUsername}%`,
            `%${testAckFingerprint}%`
          ]
        );
      }
    } catch {}
    try {
      await pool.end();
    } catch {}
    child.kill("SIGTERM");
    await new Promise(r => setTimeout(r, 400));
  }
});
