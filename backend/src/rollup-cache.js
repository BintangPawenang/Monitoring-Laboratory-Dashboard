const pool = require("./core-db");
const config = require("./config");
const logger = require("./logger");
const { canAccessConnection, getAllowedConnectionIds } = require("./auth");
const { getMaskedColumnMap, isTableDeniedForUser } = require("./privacy");
const {
  QUERY_TIMEOUT_MS,
  getConnectionRow,
  getTableColumns,
  getTableRelations,
  runCancelableQuery
} = require("./connections");
const {
  NUMERIC_TYPES,
  pickTimestampColumn,
  pickUnitDimensionColumn,
  quoteId
} = require("./table-query");

const ROLLUP_MAX_BUCKETS = 5000;

function roundMetric(val) {
  if (val === null || val === undefined) return null;
  const num = Number(val);
  return Number.isFinite(num) ? Number(num.toFixed(3)) : null;
}

function aggregateRollupBuckets(buckets = [], { agg = "avg", activeParameter = null } = {}) {
  const rows = Array.isArray(buckets) ? buckets : [];
  let totalRows = 0;
  let totalSum = 0;
  let hasSum = false;
  let minVal = null;
  let maxVal = null;
  let totalViolations = 0;

  const series = rows.map(b => {
    const cnt = Number(b.rowCount ?? b.row_count ?? 0);
    const sumRaw = b.sumValue ?? b.sum_value;
    const minRaw = b.minValue ?? b.min_value;
    const maxRaw = b.maxValue ?? b.max_value;
    const viol = Number(b.violationCount ?? b.violation_count ?? 0);

    const bSum = sumRaw !== null && sumRaw !== undefined ? Number(sumRaw) : null;
    const bMin = minRaw !== null && minRaw !== undefined ? Number(minRaw) : null;
    const bMax = maxRaw !== null && maxRaw !== undefined ? Number(maxRaw) : null;

    totalRows += cnt;
    totalViolations += viol;
    if (bSum !== null && Number.isFinite(bSum)) {
      totalSum += bSum;
      hasSum = true;
    }
    if (bMin !== null && Number.isFinite(bMin)) {
      minVal = minVal === null ? bMin : Math.min(minVal, bMin);
    }
    if (bMax !== null && Number.isFinite(bMax)) {
      maxVal = maxVal === null ? bMax : Math.max(maxVal, bMax);
    }

    let bucketVal = null;
    if (agg === "count") {
      bucketVal = cnt;
    } else if (agg === "sum") {
      bucketVal = bSum !== null ? roundMetric(bSum) : null;
    } else if (agg === "min") {
      bucketVal = bMin !== null ? roundMetric(bMin) : null;
    } else if (agg === "max") {
      bucketVal = bMax !== null ? roundMetric(bMax) : null;
    } else {
      bucketVal = cnt > 0 && bSum !== null ? roundMetric(bSum / cnt) : null;
    }

    return {
      bucket: String(b.bucket),
      value: bucketVal,
      count: cnt,
      violationCount: viol
    };
  });

  const avgRaw = totalRows > 0 && hasSum ? totalSum / totalRows : null;
  let kpiVal = null;
  if (agg === "count") {
    kpiVal = totalRows;
  } else if (agg === "sum") {
    kpiVal = hasSum ? totalSum : null;
  } else if (agg === "min") {
    kpiVal = minVal;
  } else if (agg === "max") {
    kpiVal = maxVal;
  } else {
    kpiVal = avgRaw;
  }

  const hasThreshold = Boolean(
    activeParameter &&
    ((activeParameter.minParam !== null && activeParameter.minParam !== undefined) ||
      (activeParameter.maxParam !== null && activeParameter.maxParam !== undefined))
  );

  return {
    kpi: {
      value: kpiVal !== null && kpiVal !== undefined ? Number(kpiVal) : null,
      rowCount: totalRows,
      min: minVal !== null ? Number(minVal) : null,
      max: maxVal !== null ? Number(maxVal) : null,
      avg: avgRaw !== null ? Number(avgRaw) : null,
      violationCount: totalViolations,
      violationRatePct: totalRows > 0 && hasThreshold
        ? Number(((totalViolations / totalRows) * 100).toFixed(1))
        : 0
    },
    series
  };
}

function isWholeBucketDateBoundary(raw, granularity, bound = "start") {
  if (!raw) return true;
  const s = String(raw).trim();
  if (granularity === "day") {
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return true;
    return bound === "end"
      ? /^\d{4}-\d{2}-\d{2}[T ]23:59:59$/.test(s)
      : /^\d{4}-\d{2}-\d{2}[T ]00:00:00$/.test(s);
  }
  if (granularity === "hour") {
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return true;
    return bound === "end"
      ? /^\d{4}-\d{2}-\d{2}[T ]\d{2}:59:59$/.test(s)
      : /^\d{4}-\d{2}-\d{2}[T ]\d{2}:00:00$/.test(s);
  }
  return false;
}

function sliceBucketsByWindow(allBuckets, granularity, fromSql, toSql) {
  return allBuckets.filter(b => {
    const key = String(b.bucket);
    if (granularity === "day") {
      const fromDay = fromSql ? fromSql.slice(0, 10) : null;
      const toDay = toSql ? toSql.slice(0, 10) : null;
      if (fromDay && key < fromDay) return false;
      if (toDay && key > toDay) return false;
      return true;
    }
    const fromHr = fromSql ? `${fromSql.slice(0, 13)}:00:00` : null;
    const toHr = toSql ? `${toSql.slice(0, 13)}:00:00` : null;
    if (fromHr && key < fromHr) return false;
    if (toHr && key > toHr) return false;
    return true;
  });
}

async function queryFreshRollupCache({
  tableId,
  granularity,
  valueColumn,
  parameterColumn = "",
  parameterId = "",
  dateFrom = null,
  dateTo = null,
  maxAgeSeconds = config.rollupMaxAgeSeconds
}) {
  if (granularity !== "day" && granularity !== "hour") {
    return { hit: false };
  }
  if (!valueColumn) {
    return { hit: false };
  }
  if (
    !isWholeBucketDateBoundary(dateFrom, granularity, "start") ||
    !isWholeBucketDateBoundary(dateTo, granularity, "end")
  ) {
    return { hit: false };
  }

  const [freshCheck] = await pool.execute(
    `SELECT COUNT(*) AS cnt,
            MAX(refreshed_at) AS maxRefreshed,
            TIMESTAMPDIFF(SECOND, MAX(refreshed_at), NOW()) AS ageSec
     FROM analytics_rollup_cache
     WHERE table_id = ?
       AND granularity = ?
       AND value_column = ?
       AND parameter_column = ?
       AND parameter_id = ?`,
    [
      Number(tableId),
      granularity,
      valueColumn,
      parameterColumn || "",
      parameterId || ""
    ]
  );

  const meta = freshCheck[0];
  const cnt = Number(meta?.cnt || 0);
  const ageSec = meta?.ageSec !== null && meta?.ageSec !== undefined ? Number(meta.ageSec) : Infinity;
  if (cnt <= 0 || cnt >= ROLLUP_MAX_BUCKETS || ageSec > maxAgeSeconds) {
    return { hit: false };
  }

  const [rows] = await pool.execute(
    `SELECT bucket, row_count, sum_value, min_value, max_value, violation_count
     FROM analytics_rollup_cache
     WHERE table_id = ?
       AND granularity = ?
       AND value_column = ?
       AND parameter_column = ?
       AND parameter_id = ?
     ORDER BY bucket ASC
     LIMIT 5000`,
    [
      Number(tableId),
      granularity,
      valueColumn,
      parameterColumn || "",
      parameterId || ""
    ]
  );

  return {
    hit: true,
    refreshedAt: meta.maxRefreshed ? new Date(meta.maxRefreshed).toISOString() : new Date().toISOString(),
    allBuckets: rows.map(r => ({
      bucket: String(r.bucket),
      rowCount: Number(r.row_count || 0),
      sumValue: r.sum_value !== null && r.sum_value !== undefined ? Number(r.sum_value) : null,
      minValue: r.min_value !== null && r.min_value !== undefined ? Number(r.min_value) : null,
      maxValue: r.max_value !== null && r.max_value !== undefined ? Number(r.max_value) : null,
      violationCount: Number(r.violation_count || 0)
    }))
  };
}

async function upsertRollupBuckets({
  connectionId,
  tableId,
  granularity,
  valueColumn,
  parameterColumn = "",
  parameterId = "",
  buckets = []
}) {
  await pool.execute(
    `DELETE FROM analytics_rollup_cache
     WHERE table_id = ?
       AND granularity = ?
       AND value_column = ?
       AND parameter_column = ?
       AND parameter_id = ?`,
    [Number(tableId), granularity, valueColumn, parameterColumn || "", parameterId || ""]
  );

  for (const b of buckets) {
    await pool.execute(
      `INSERT INTO analytics_rollup_cache
        (connection_id, table_id, granularity, value_column, parameter_column, parameter_id, bucket, row_count, sum_value, min_value, max_value, violation_count, refreshed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
       ON DUPLICATE KEY UPDATE
         row_count = VALUES(row_count),
         sum_value = VALUES(sum_value),
         min_value = VALUES(min_value),
         max_value = VALUES(max_value),
         violation_count = VALUES(violation_count),
         refreshed_at = NOW()`,
      [
        Number(connectionId),
        Number(tableId),
        granularity,
        valueColumn,
        parameterColumn || "",
        parameterId || "",
        String(b.bucket),
        Number(b.rowCount || 0),
        b.sumValue !== null && b.sumValue !== undefined ? Number(b.sumValue) : null,
        b.minValue !== null && b.minValue !== undefined ? Number(b.minValue) : null,
        b.maxValue !== null && b.maxValue !== undefined ? Number(b.maxValue) : null,
        Number(b.violationCount || 0)
      ]
    );
  }
}

function buildGranularityBucketExpr(qTimeCol, granularity) {
  if (granularity === "hour") {
    return `DATE_FORMAT(${qTimeCol}, '%Y-%m-%d %H:00:00')`;
  }
  return `DATE_FORMAT(${qTimeCol}, '%Y-%m-%d')`;
}

async function refreshTableRollup({
  tableId,
  granularity = "both",
  valueColumn = null,
  parameterColumn = null,
  parameterId = null,
  user = null
}) {
  const [tRows] = await pool.query(
    `SELECT t.id AS table_id, t.table_name, t.database_id,
            d.schema_name, d.connection_id
     FROM discovered_tables t
     JOIN discovered_databases d ON d.id = t.database_id
     WHERE t.id = ?
     LIMIT 1`,
    [Number(tableId)]
  );
  if (!tRows.length) {
    const err = new Error("Tabel tidak ditemukan.");
    err.status = 404;
    throw err;
  }
  const t = {
    ...tRows[0],
    table_id: Number(tRows[0].table_id),
    database_id: Number(tRows[0].database_id),
    connection_id: Number(tRows[0].connection_id)
  };

  if (user && !canAccessConnection(user, t.connection_id)) {
    const err = new Error("Anda tidak memiliki akses ke server tabel ini.");
    err.status = 403;
    throw err;
  }
  if (user && isTableDeniedForUser(t.schema_name, t.table_name, user, config.sensitiveDenyTables)) {
    const err = new Error("Tabel sensitif dibatasi untuk peran Anda.");
    err.status = 403;
    throw err;
  }

  const connRow = await getConnectionRow(t.connection_id);
  const cols = await getTableColumns(connRow, t.schema_name, t.table_name);
  if (!cols.length) {
    const err = new Error("Kolom tabel tidak ditemukan di server sumber.");
    err.status = 404;
    throw err;
  }

  const maskedColMap = getMaskedColumnMap(cols, user || { role: "admin" }, config.piiMaskingEnabled);
  const colMap = new Map(cols.map(c => [c.COLUMN_NAME, c]));
  const timeCol = pickTimestampColumn(cols, { allowDateFallback: true });
  if (!timeCol || maskedColMap.has(timeCol.COLUMN_NAME)) {
    const err = new Error("Tabel ini tidak memiliki kolom timestamp/tanggal untuk rollup.");
    err.status = 400;
    throw err;
  }

  let valCol = null;
  if (valueColumn) {
    const found = colMap.get(valueColumn);
    if (!found || maskedColMap.has(found.COLUMN_NAME) || !NUMERIC_TYPES.has(String(found.DATA_TYPE || "").toLowerCase())) {
      const err = new Error(`Kolom nilai '${valueColumn}' tidak valid untuk rollup.`);
      err.status = 400;
      throw err;
    }
    valCol = found;
  } else {
    const numericCols = cols.filter(
      c => NUMERIC_TYPES.has(String(c.DATA_TYPE || "").toLowerCase()) && !maskedColMap.has(c.COLUMN_NAME)
    );
    const nonKeyCols = numericCols.filter(c => c.COLUMN_KEY !== "PRI" && c.COLUMN_KEY !== "MUL");
    valCol =
      nonKeyCols.find(c => /(nilai|value|hasil|measurement|score|rate|total|amount|suhu|kelembaban)/i.test(c.COLUMN_NAME)) ||
      nonKeyCols[0] ||
      numericCols[0] ||
      null;
  }

  if (!valCol) {
    const err = new Error("Tabel ini tidak memiliki kolom numerik non-PII untuk rollup.");
    err.status = 400;
    throw err;
  }

  const unitDimCol =
    parameterColumn && colMap.has(parameterColumn) && !maskedColMap.has(parameterColumn)
      ? parameterColumn
      : pickUnitDimensionColumn(cols, valCol.COLUMN_NAME, maskedColMap);

  const { outgoing } = await getTableRelations(connRow, t.schema_name, t.table_name);
  const qSchema = quoteId(t.schema_name);
  const qTable = quoteId(t.table_name);
  const qTime = quoteId(timeCol.COLUMN_NAME);
  const qVal = quoteId(valCol.COLUMN_NAME);

  const [nullTimeRows] = await runCancelableQuery(
    connRow,
    `SELECT COUNT(*) AS nullTimeCount FROM ${qSchema}.${qTable} WHERE ${qTime} IS NULL LIMIT 1`,
    [],
    { timeout: QUERY_TIMEOUT_MS }
  );
  if (Number(nullTimeRows[0]?.nullTimeCount || 0) > 0) {
    return {
      ok: false,
      skipped: true,
      reason: "Kolom waktu memiliki nilai NULL sehingga rollup cache dinonaktifkan untuk menjaga konsistensi KPI.",
      tableId: t.table_id,
      granularitiesRefreshed: [],
      bucketsWritten: 0,
      refreshedAt: new Date().toISOString()
    };
  }

  let paramMetaMap = new Map();
  let paramFk = null;
  if (unitDimCol) {
    paramFk = outgoing.find(r => r.sourceColumn === unitDimCol) || null;
    if (
      paramFk &&
      !isTableDeniedForUser(paramFk.targetSchema, paramFk.targetTable, user || { role: "admin" }, config.sensitiveDenyTables)
    ) {
      const pCols = await getTableColumns(connRow, paramFk.targetSchema, paramFk.targetTable);
      const pMinCol = pCols.find(c => String(c.COLUMN_NAME).toLowerCase() === "min_param")?.COLUMN_NAME || null;
      const pMaxCol = pCols.find(c => String(c.COLUMN_NAME).toLowerCase() === "max_param")?.COLUMN_NAME || null;
      if (pMinCol || pMaxCol) {
        const [pRows] = await runCancelableQuery(
          connRow,
          `SELECT CAST(${quoteId(paramFk.targetColumn)} AS CHAR) AS id,
                  ${pMinCol ? `${quoteId(pMinCol)}` : "NULL"} AS minParam,
                  ${pMaxCol ? `${quoteId(pMaxCol)}` : "NULL"} AS maxParam
           FROM ${quoteId(paramFk.targetSchema)}.${quoteId(paramFk.targetTable)}
           LIMIT 100`,
          [],
          { timeout: QUERY_TIMEOUT_MS }
        );
        for (const pr of pRows) {
          paramMetaMap.set(String(pr.id), {
            minParam: pr.minParam !== null && pr.minParam !== undefined ? Number(pr.minParam) : null,
            maxParam: pr.maxParam !== null && pr.maxParam !== undefined ? Number(pr.maxParam) : null
          });
        }
      }
    }
  }

  const grans = granularity === "both" ? ["day", "hour"] : [granularity === "hour" ? "hour" : "day"];
  let totalBucketsWritten = 0;

  for (const gran of grans) {
    const bucketExpr = buildGranularityBucketExpr(qTime, gran);
    if (unitDimCol) {
      const qParamCol = quoteId(unitDimCol);
      const paramIsNumeric =
        parameterId !== null &&
        parameterId !== undefined &&
        NUMERIC_TYPES.has(String(colMap.get(unitDimCol)?.DATA_TYPE || "").toLowerCase()) &&
        /^-?\d+(\.\d+)?$/.test(String(parameterId));
      const whereParts = [`${qTime} IS NOT NULL`, `${qParamCol} IS NOT NULL`];
      const queryParams = [];
      if (parameterId !== null && parameterId !== undefined && String(parameterId).trim() !== "") {
        whereParts.push(paramIsNumeric ? `${qParamCol} = ?` : `CAST(${qParamCol} AS CHAR) = ?`);
        queryParams.push(paramIsNumeric ? Number(parameterId) : String(parameterId).trim());
      }

      const [rows] = await runCancelableQuery(
        connRow,
        `SELECT CAST(${qParamCol} AS CHAR) AS paramId,
                ${bucketExpr} AS bucket,
                COUNT(*) AS rowCount,
                COUNT(${qVal}) AS nonNullCount,
                SUM(${qVal}) AS sumVal,
                MIN(${qVal}) AS minVal,
                MAX(${qVal}) AS maxVal
         FROM ${qSchema}.${qTable}
         WHERE ${whereParts.join(" AND ")}
         GROUP BY ${qParamCol}, bucket
         ORDER BY bucket ASC
         LIMIT 5000`,
        queryParams,
        { timeout: QUERY_TIMEOUT_MS }
      );

      if (rows.length >= ROLLUP_MAX_BUCKETS) {
        logger.warn("Rollup bucket cap reached, skipping cache overwrite", { tableId: t.table_id, gran });
        continue;
      }

      const bucketsByParam = new Map();
      const nullMismatchParams = new Set();
      for (const r of rows) {
        const pid = String(r.paramId);
        if (Number(r.nonNullCount || 0) !== Number(r.rowCount || 0)) {
          nullMismatchParams.add(pid);
        }
        if (!bucketsByParam.has(pid)) bucketsByParam.set(pid, []);
        bucketsByParam.get(pid).push(r);
      }

      for (const [pid, pBuckets] of bucketsByParam.entries()) {
        if (nullMismatchParams.has(pid)) continue;
        const thr = paramMetaMap.get(pid) || null;
        let violRowsMap = new Map();
        if (thr && (thr.minParam !== null || thr.maxParam !== null)) {
          const conds = [];
          const vParams = [];
          if (thr.minParam !== null) {
            conds.push(`${qVal} < ?`);
            vParams.push(thr.minParam);
          }
          if (thr.maxParam !== null) {
            conds.push(`${qVal} > ?`);
            vParams.push(thr.maxParam);
          }
          const pidNumeric =
            NUMERIC_TYPES.has(String(colMap.get(unitDimCol)?.DATA_TYPE || "").toLowerCase()) &&
            /^-?\d+(\.\d+)?$/.test(pid);
          vParams.push(pidNumeric ? Number(pid) : pid);

          const [vRows] = await runCancelableQuery(
            connRow,
            `SELECT ${bucketExpr} AS bucket,
                    SUM(CASE WHEN (${conds.join(" OR ")}) THEN 1 ELSE 0 END) AS violCount
             FROM ${qSchema}.${qTable}
             WHERE ${qTime} IS NOT NULL
               AND ${pidNumeric ? `${qParamCol} = ?` : `CAST(${qParamCol} AS CHAR) = ?`}
             GROUP BY bucket
             LIMIT 5000`,
            vParams,
            { timeout: QUERY_TIMEOUT_MS }
          );
          violRowsMap = new Map(vRows.map(vr => [String(vr.bucket), Number(vr.violCount || 0)]));
        }

        const prepared = pBuckets.map(r => ({
          bucket: String(r.bucket),
          rowCount: Number(r.rowCount || 0),
          sumValue: r.sumVal !== null ? Number(r.sumVal) : null,
          minValue: r.minVal !== null ? Number(r.minVal) : null,
          maxValue: r.maxVal !== null ? Number(r.maxVal) : null,
          violationCount: violRowsMap.get(String(r.bucket)) || 0
        }));

        await upsertRollupBuckets({
          connectionId: t.connection_id,
          tableId: t.table_id,
          granularity: gran,
          valueColumn: valCol.COLUMN_NAME,
          parameterColumn: unitDimCol,
          parameterId: pid,
          buckets: prepared
        });
        totalBucketsWritten += prepared.length;
      }
    } else {
      const [rows] = await runCancelableQuery(
        connRow,
        `SELECT ${bucketExpr} AS bucket,
                COUNT(*) AS rowCount,
                COUNT(${qVal}) AS nonNullCount,
                SUM(${qVal}) AS sumVal,
                MIN(${qVal}) AS minVal,
                MAX(${qVal}) AS maxVal
         FROM ${qSchema}.${qTable}
         WHERE ${qTime} IS NOT NULL
         GROUP BY bucket
         ORDER BY bucket ASC
         LIMIT 5000`,
        [],
        { timeout: QUERY_TIMEOUT_MS }
      );
      if (rows.length >= ROLLUP_MAX_BUCKETS) continue;
      if (rows.some(r => Number(r.nonNullCount || 0) !== Number(r.rowCount || 0))) continue;

      const prepared = rows.map(r => ({
        bucket: String(r.bucket),
        rowCount: Number(r.rowCount || 0),
        sumValue: r.sumVal !== null ? Number(r.sumVal) : null,
        minValue: r.minVal !== null ? Number(r.minVal) : null,
        maxValue: r.maxVal !== null ? Number(r.maxVal) : null,
        violationCount: 0
      }));
      await upsertRollupBuckets({
        connectionId: t.connection_id,
        tableId: t.table_id,
        granularity: gran,
        valueColumn: valCol.COLUMN_NAME,
        parameterColumn: "",
        parameterId: "",
        buckets: prepared
      });
      totalBucketsWritten += prepared.length;
    }
  }

  return {
    ok: true,
    tableId: t.table_id,
    schemaName: t.schema_name,
    tableName: t.table_name,
    valueColumn: valCol.COLUMN_NAME,
    parameterColumn: unitDimCol || "",
    granularitiesRefreshed: grans,
    bucketsWritten: totalBucketsWritten,
    refreshedAt: new Date().toISOString()
  };
}

async function getRollupCacheStatus(allowedIds = null) {
  if (allowedIds !== null && allowedIds.length === 0) {
    return { cachedTables: 0, totalBuckets: 0, lastRefreshedAt: null, tables: [] };
  }

  const [rows] = allowedIds === null
    ? await pool.query(
        `SELECT r.table_id, t.table_name, d.schema_name, c.connection_name,
                r.granularity, r.value_column,
                COUNT(*) AS bucketCount,
                SUM(r.row_count) AS totalRowsCovered,
                MAX(r.refreshed_at) AS lastRefreshedAt
         FROM analytics_rollup_cache r
         JOIN discovered_tables t ON t.id = r.table_id
         JOIN discovered_databases d ON d.id = t.database_id
         JOIN server_connections c ON c.id = r.connection_id
         GROUP BY r.table_id, t.table_name, d.schema_name, c.connection_name, r.granularity, r.value_column
         ORDER BY lastRefreshedAt DESC`
      )
    : await pool.query(
        `SELECT r.table_id, t.table_name, d.schema_name, c.connection_name,
                r.granularity, r.value_column,
                COUNT(*) AS bucketCount,
                SUM(r.row_count) AS totalRowsCovered,
                MAX(r.refreshed_at) AS lastRefreshedAt
         FROM analytics_rollup_cache r
         JOIN discovered_tables t ON t.id = r.table_id
         JOIN discovered_databases d ON d.id = t.database_id
         JOIN server_connections c ON c.id = r.connection_id
         WHERE r.connection_id IN (?)
         GROUP BY r.table_id, t.table_name, d.schema_name, c.connection_name, r.granularity, r.value_column
         ORDER BY lastRefreshedAt DESC`,
        [allowedIds]
      );

  const uniqueTables = new Set();
  let totalBuckets = 0;
  let lastRefreshedAt = null;
  const tables = rows.map(r => {
    const tid = Number(r.table_id);
    uniqueTables.add(tid);
    const bCnt = Number(r.bucketCount || 0);
    totalBuckets += bCnt;
    const refIso = r.lastRefreshedAt ? new Date(r.lastRefreshedAt).toISOString() : null;
    if (refIso && (!lastRefreshedAt || refIso > lastRefreshedAt)) {
      lastRefreshedAt = refIso;
    }
    return {
      tableId: tid,
      schemaName: r.schema_name,
      tableName: r.table_name,
      connectionName: r.connection_name,
      granularity: r.granularity,
      valueColumn: r.value_column,
      bucketCount: bCnt,
      totalRowsCovered: Number(r.totalRowsCovered || 0),
      lastRefreshedAt: refIso
    };
  });

  return {
    cachedTables: uniqueTables.size,
    totalBuckets,
    lastRefreshedAt,
    tables
  };
}

module.exports = {
  aggregateRollupBuckets,
  sliceBucketsByWindow,
  queryFreshRollupCache,
  refreshTableRollup,
  getRollupCacheStatus
};
