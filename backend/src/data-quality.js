const pool = require("./core-db");
const config = require("./config");
const logger = require("./logger");
const { getAllowedConnectionIds } = require("./auth");
const { classifyColumnSensitivity, isTableDeniedForUser } = require("./privacy");
const {
  getConnectionRow,
  getTableColumns,
  getSchemaRelations,
  runCancelableQuery
} = require("./connections");
const { NUMERIC_TYPES, STRING_TYPES, pickTimestampColumn, quoteId } = require("./table-query");

const SCAN_TIMEOUT_MS = 2500;
const MAX_SCAN_TABLES = 30;
const INITIAL_DELAY_MS = 15000;

let startupTimer = null;
let intervalTimer = null;
let inFlightScan = null;
let lastScanStartedAt = null;
let lastScanFinishedAt = null;
let lastScanTablesCount = 0;
let lastScanError = null;

function evaluateDataQualityMetrics({
  varcharHits = [],
  nullMetrics = [],
  duplicateStats = null,
  gapStats = null,
  thresholdHits = [],
  gapThresholdSec = 15,
  nullSpikePct = 20
} = {}) {
  const findings = [];

  for (const hit of varcharHits) {
    const affected = Number(hit?.affectedCount || 0);
    const total = Number(hit?.totalRows || 0);
    const maxLen = Number(hit?.maxLen || 0);
    const observed = Number(hit?.observedMaxLen || 0);
    if (affected <= 0 || !hit?.columnName) continue;
    const isHigh = /(email|mail|kode|code|username|id_)/i.test(hit.columnName);
    const pct = total > 0 ? Number(((affected / total) * 100).toFixed(1)) : 0;
    findings.push({
      checkType: "varchar_truncation",
      severity: isHigh ? "high" : "medium",
      columnName: hit.columnName,
      affectedCount: affected,
      totalRows: total,
      metricValue: observed || maxLen,
      summaryText: `${affected} baris pada ${hit.columnName} mencapai batas VARCHAR(${maxLen}) — nilai berisiko terpotong.`,
      details: {
        columnName: hit.columnName,
        maxLength: maxLen,
        observedMaxLen: observed || maxLen,
        affectedPct: pct
      }
    });
  }

  for (const nm of nullMetrics) {
    const nullCount = Number(nm?.nullCount || 0);
    const total = Number(nm?.totalRows || 0);
    if (total < 5 || nullCount <= 0 || !nm?.columnName) continue;
    const pct = Number(((nullCount / total) * 100).toFixed(1));
    if (pct < nullSpikePct) continue;
    findings.push({
      checkType: "null_spike",
      severity: pct >= 50 ? "high" : "medium",
      columnName: nm.columnName,
      affectedCount: nullCount,
      totalRows: total,
      metricValue: pct,
      summaryText: `${nullCount} dari ${total} baris (${pct}%) bernilai NULL pada kolom ${nm.columnName}.`,
      details: {
        columnName: nm.columnName,
        nullPct: pct,
        thresholdPct: nullSpikePct
      }
    });
  }

  if (duplicateStats && Number(duplicateStats.extraRows || 0) > 0 && duplicateStats.timeColumn) {
    const extra = Number(duplicateStats.extraRows);
    const groups = Number(duplicateStats.groupCount || 0);
    const total = Number(duplicateStats.totalRows || 0);
    const keyCols = Array.isArray(duplicateStats.keyColumns) ? duplicateStats.keyColumns : [];
    const keyLabel = keyCols.length
      ? `${keyCols.join(", ")} + ${duplicateStats.timeColumn}`
      : duplicateStats.timeColumn;
    findings.push({
      checkType: "timestamp_duplicate",
      severity: extra >= 10 ? "high" : "medium",
      columnName: duplicateStats.timeColumn,
      affectedCount: extra,
      totalRows: total,
      metricValue: groups,
      summaryText: `Ditemukan ${extra} baris duplikat timestamp pada (${keyLabel}) di ${groups} titik waktu.`,
      details: {
        timeColumn: duplicateStats.timeColumn,
        keyColumns: keyCols,
        duplicateGroups: groups,
        extraRows: extra
      }
    });
  }

  if (gapStats && Number(gapStats.gapCount || 0) > 0 && gapStats.timeColumn) {
    const gapCount = Number(gapStats.gapCount);
    const maxGapSec = Math.round(Number(gapStats.maxGapSec || 0));
    const avgGapSec = Math.round(Number(gapStats.avgGapSec || 0));
    const sampleSize = Number(gapStats.sampleSize || 0);
    findings.push({
      checkType: "interval_gap",
      severity: maxGapSec >= gapThresholdSec * 4 || gapCount >= 10 ? "high" : "medium",
      columnName: gapStats.timeColumn,
      affectedCount: gapCount,
      totalRows: sampleSize,
      metricValue: maxGapSec,
      summaryText: `Terdeteksi ${gapCount} jeda pengiriman >${gapThresholdSec} dtk pada ${gapStats.timeColumn} (jeda maks. ${maxGapSec} dtk).`,
      details: {
        timeColumn: gapStats.timeColumn,
        thresholdSec: gapThresholdSec,
        maxGapSec,
        avgGapSec,
        sampleSize
      }
    });
  }

  for (const th of thresholdHits) {
    const violations = Number(th?.violationCount || 0);
    const total = Number(th?.totalRows || 0);
    if (violations <= 0 || !th?.valueColumn) continue;
    const paramIdStr = String(th.paramId ?? "");
    const paramLabel = th.paramName ? String(th.paramName) : paramIdStr;
    const unit = th.unit ? ` ${th.unit}` : "";
    const colKey = paramIdStr
      ? `${th.valueColumn}:${paramIdStr}`.slice(0, 128)
      : String(th.valueColumn).slice(0, 128);
    findings.push({
      checkType: "threshold_violation",
      severity: "high",
      columnName: colKey,
      affectedCount: violations,
      totalRows: total,
      metricValue: total > 0 ? Number(((violations / total) * 100).toFixed(1)) : violations,
      summaryText: `${violations} baris ${th.valueColumn} (${paramLabel}) di luar batas [${th.minParam ?? "-"} .. ${th.maxParam ?? "-"}]${unit}.`,
      details: {
        valueColumn: th.valueColumn,
        fkColumn: th.fkColumn || null,
        paramId: paramIdStr,
        paramName: paramLabel,
        unit: th.unit || "",
        minParam: th.minParam ?? null,
        maxParam: th.maxParam ?? null
      }
    });
  }

  return findings;
}

async function runWithConcurrency(items, concurrency, worker) {
  if (!items.length) return;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let idx = 0;
  const workers = Array.from({ length: limit }, async () => {
    while (idx < items.length) {
      const current = items[idx++];
      await worker(current);
    }
  });
  await Promise.all(workers);
}

async function scanSingleTableQuality(connRow, tbl, cols, rels, tableColsMap) {
  const qSchema = quoteId(tbl.schema_name);
  const qTable = quoteId(tbl.table_name);

  // 1. Combined VARCHAR boundary & NULL spike aggregate scan (never extracts raw cell values)
  const varcharCols = cols
    .filter(c => {
      const dt = String(c.DATA_TYPE || "").toLowerCase();
      const maxLen = Number(c.CHARACTER_MAXIMUM_LENGTH || 0);
      const isSecret = classifyColumnSensitivity(c.COLUMN_NAME) === "secret";
      return (
        !isSecret &&
        (dt === "varchar" || dt === "char") &&
        STRING_TYPES.has(dt) &&
        maxLen >= 10 &&
        maxLen <= 255
      );
    })
    .slice(0, 10);

  const nullableCols = cols
    .filter(c => c.IS_NULLABLE === "YES" && c.COLUMN_KEY !== "PRI")
    .slice(0, 12);

  let totalRows = 0;
  const varcharHits = [];
  const nullMetrics = [];

  if (varcharCols.length > 0 || nullableCols.length > 0 || cols.length > 0) {
    const selectParts = ["COUNT(*) AS totalRows"];
    varcharCols.forEach((c, idx) => {
      const qCol = quoteId(c.COLUMN_NAME);
      const maxLen = Number(c.CHARACTER_MAXIMUM_LENGTH);
      selectParts.push(
        `SUM(CASE WHEN ${qCol} IS NOT NULL AND CHAR_LENGTH(${qCol}) >= ${maxLen} THEN 1 ELSE 0 END) AS vh_${idx}`,
        `COALESCE(MAX(CHAR_LENGTH(${qCol})), 0) AS vm_${idx}`
      );
    });
    nullableCols.forEach((c, idx) => {
      const qCol = quoteId(c.COLUMN_NAME);
      selectParts.push(`SUM(CASE WHEN ${qCol} IS NULL THEN 1 ELSE 0 END) AS nl_${idx}`);
    });

    const [aggRows] = await runCancelableQuery(
      connRow,
      `SELECT ${selectParts.join(", ")} FROM ${qSchema}.${qTable}`,
      [],
      { timeout: SCAN_TIMEOUT_MS }
    );
    const agg = aggRows[0] || {};
    totalRows = Number(agg.totalRows || 0);

    if (totalRows > 0) {
      varcharCols.forEach((c, idx) => {
        const affectedCount = Number(agg[`vh_${idx}`] || 0);
        if (affectedCount > 0) {
          varcharHits.push({
            columnName: c.COLUMN_NAME,
            maxLen: Number(c.CHARACTER_MAXIMUM_LENGTH),
            observedMaxLen: Number(agg[`vm_${idx}`] || 0),
            affectedCount,
            totalRows
          });
        }
      });
      nullableCols.forEach((c, idx) => {
        const nullCount = Number(agg[`nl_${idx}`] || 0);
        if (nullCount > 0) {
          nullMetrics.push({
            columnName: c.COLUMN_NAME,
            nullCount,
            totalRows
          });
        }
      });
    }
  }

  // 2. Timestamp duplicates & telemetry interval gap (> 3x SLA)
  const timeCol = pickTimestampColumn(cols, { allowDateFallback: false });
  let duplicateStats = null;
  let gapStats = null;

  if (timeCol && totalRows > 1) {
    const qTime = quoteId(timeCol.COLUMN_NAME);
    const tableOutgoing = rels.filter(
      r => r.sourceSchema === tbl.schema_name && r.sourceTable === tbl.table_name
    );
    const fkCols = [];
    for (const r of tableOutgoing) {
      if (r.sourceColumn !== timeCol.COLUMN_NAME && !fkCols.includes(r.sourceColumn)) {
        fkCols.push(r.sourceColumn);
      }
      if (fkCols.length >= 2) break;
    }

    const groupCols = [...fkCols, timeCol.COLUMN_NAME];
    const groupSql = groupCols.map(quoteId).join(", ");

    try {
      const [dupRows] = await runCancelableQuery(
        connRow,
        `SELECT COUNT(*) AS dupGroups, COALESCE(SUM(cnt - 1), 0) AS extraRows
         FROM (
           SELECT COUNT(*) AS cnt
           FROM ${qSchema}.${qTable}
           WHERE ${qTime} IS NOT NULL
           GROUP BY ${groupSql}
           HAVING cnt > 1
           LIMIT 500
         ) d`,
        [],
        { timeout: SCAN_TIMEOUT_MS }
      );
      const d = dupRows[0] || {};
      const extraRows = Number(d.extraRows || 0);
      if (extraRows > 0) {
        duplicateStats = {
          timeColumn: timeCol.COLUMN_NAME,
          keyColumns: fkCols,
          groupCount: Number(d.dupGroups || 0),
          extraRows,
          totalRows
        };
      }
    } catch {}

    // Interval gap window query over most recent 5,000 rows
    const innerCols = groupCols.map(quoteId).join(", ");
    const partClause = fkCols.length
      ? `PARTITION BY ${fkCols.map(k => `t.${quoteId(k)}`).join(", ")} `
      : "";
    try {
      const [gapRows] = await runCancelableQuery(
        connRow,
        `SELECT COUNT(*) AS gapCount,
                COALESCE(MAX(gapSec), 0) AS maxGapSec,
                COALESCE(AVG(gapSec), 0) AS avgGapSec
         FROM (
           SELECT TIMESTAMPDIFF(
             SECOND,
             LAG(t.${qTime}) OVER (${partClause}ORDER BY t.${qTime}),
             t.${qTime}
           ) AS gapSec
           FROM (
             SELECT ${innerCols}
             FROM ${qSchema}.${qTable}
             WHERE ${qTime} IS NOT NULL
             ORDER BY ${qTime} DESC
             LIMIT 5000
           ) t
         ) g
         WHERE gapSec > ?`,
        [config.dataQualityGapThresholdSec],
        { timeout: SCAN_TIMEOUT_MS }
      );
      const gr = gapRows[0] || {};
      const gapCount = Number(gr.gapCount || 0);
      if (gapCount > 0) {
        gapStats = {
          timeColumn: timeCol.COLUMN_NAME,
          gapCount,
          maxGapSec: Number(gr.maxGapSec || 0),
          avgGapSec: Number(gr.avgGapSec || 0),
          sampleSize: Math.min(totalRows, 5000)
        };
      }
    } catch {
      // Older servers without window functions skip interval gap gracefully
    }
  }

  // 3. Generic parameter threshold check (min_param / max_param on FK parent)
  const thresholdHits = [];
  const tableOutgoing = rels.filter(
    r => r.sourceSchema === tbl.schema_name && r.sourceTable === tbl.table_name
  );
  const valColMeta = cols.find(
    c =>
      NUMERIC_TYPES.has(String(c.DATA_TYPE || "").toLowerCase()) &&
      c.COLUMN_KEY !== "PRI" &&
      c.COLUMN_KEY !== "MUL" &&
      /(nilai|value|hasil|measurement)/i.test(c.COLUMN_NAME)
  );

  if (valColMeta && totalRows > 0) {
    const checkedParents = new Set();
    for (const rel of tableOutgoing) {
      const pKey = `${tbl.connection_id}:${rel.targetSchema}.${rel.targetTable}`;
      if (checkedParents.has(pKey)) continue;
      checkedParents.add(pKey);
      const parentCols = tableColsMap.get(pKey) || [];
      const minCol = parentCols.find(c => String(c.COLUMN_NAME).toLowerCase() === "min_param")?.COLUMN_NAME;
      const maxCol = parentCols.find(c => String(c.COLUMN_NAME).toLowerCase() === "max_param")?.COLUMN_NAME;
      if (!minCol || !maxCol) continue;

      const nameCol =
        parentCols.find(c =>
          c.COLUMN_NAME !== rel.targetColumn &&
          !classifyColumnSensitivity(c.COLUMN_NAME) &&
          /(nama|name|param|label)/i.test(c.COLUMN_NAME)
        )?.COLUMN_NAME || null;
      const unitCol =
        parentCols.find(c => /^(satuan|unit)$/i.test(c.COLUMN_NAME))?.COLUMN_NAME || null;

      try {
        const [tRows] = await runCancelableQuery(
          connRow,
          `SELECT p.${quoteId(rel.targetColumn)} AS paramId,
                  ${nameCol ? `p.${quoteId(nameCol)}` : "NULL"} AS paramName,
                  ${unitCol ? `p.${quoteId(unitCol)}` : "NULL"} AS unit,
                  p.${quoteId(minCol)} AS minParam,
                  p.${quoteId(maxCol)} AS maxParam,
                  COUNT(*) AS totalRows,
                  SUM(CASE
                    WHEN (p.${quoteId(minCol)} IS NOT NULL AND c.${quoteId(valColMeta.COLUMN_NAME)} < p.${quoteId(minCol)})
                      OR (p.${quoteId(maxCol)} IS NOT NULL AND c.${quoteId(valColMeta.COLUMN_NAME)} > p.${quoteId(maxCol)})
                    THEN 1 ELSE 0 END) AS violationCount
           FROM ${qSchema}.${qTable} c
           JOIN ${quoteId(rel.targetSchema)}.${quoteId(rel.targetTable)} p
             ON p.${quoteId(rel.targetColumn)} = c.${quoteId(rel.sourceColumn)}
           GROUP BY p.${quoteId(rel.targetColumn)}${nameCol ? `, p.${quoteId(nameCol)}` : ""}${unitCol ? `, p.${quoteId(unitCol)}` : ""}, p.${quoteId(minCol)}, p.${quoteId(maxCol)}
           HAVING violationCount > 0
           LIMIT 25`,
          [],
          { timeout: SCAN_TIMEOUT_MS }
        );
        for (const tr of tRows) {
          thresholdHits.push({
            valueColumn: valColMeta.COLUMN_NAME,
            fkColumn: rel.sourceColumn,
            paramId: String(tr.paramId),
            paramName: tr.paramName ? String(tr.paramName) : String(tr.paramId),
            unit: tr.unit ? String(tr.unit) : "",
            minParam: tr.minParam !== null ? Number(tr.minParam) : null,
            maxParam: tr.maxParam !== null ? Number(tr.maxParam) : null,
            totalRows: Number(tr.totalRows || 0),
            violationCount: Number(tr.violationCount || 0)
          });
        }
      } catch {}
    }
  }

  return evaluateDataQualityMetrics({
    varcharHits,
    nullMetrics,
    duplicateStats,
    gapStats,
    thresholdHits,
    gapThresholdSec: config.dataQualityGapThresholdSec,
    nullSpikePct: config.dataQualityNullSpikePct
  });
}

async function runDataQualityScan({ connectionIds = null } = {}) {
  if (inFlightScan) {
    return inFlightScan;
  }

  inFlightScan = (async () => {
    lastScanStartedAt = new Date().toISOString();
    lastScanError = null;
    try {
      const normalizedIds = Array.isArray(connectionIds) && connectionIds.length
        ? connectionIds.map(Number).filter(n => Number.isInteger(n) && n > 0)
        : null;

      const [rawTables] = normalizedIds
        ? await pool.query(
            `SELECT t.id AS table_id, t.table_name, t.table_type,
                    d.id AS database_id, d.schema_name,
                    c.id AS connection_id, c.connection_name
             FROM discovered_tables t
             JOIN discovered_databases d ON d.id = t.database_id
             JOIN server_connections c ON c.id = d.connection_id
             WHERE t.table_type = 'BASE TABLE'
               AND c.status = 'connected'
               AND c.id IN (?)
             ORDER BY c.id, d.schema_name, t.table_name
             LIMIT ?`,
            [normalizedIds, MAX_SCAN_TABLES]
          )
        : await pool.query(
            `SELECT t.id AS table_id, t.table_name, t.table_type,
                    d.id AS database_id, d.schema_name,
                    c.id AS connection_id, c.connection_name
             FROM discovered_tables t
             JOIN discovered_databases d ON d.id = t.database_id
             JOIN server_connections c ON c.id = d.connection_id
             WHERE t.table_type = 'BASE TABLE'
               AND c.status = 'connected'
             ORDER BY c.id, d.schema_name, t.table_name
             LIMIT ?`,
            [MAX_SCAN_TABLES]
          );

      const tables = rawTables.map(t => ({
        ...t,
        table_id: Number(t.table_id),
        database_id: Number(t.database_id),
        connection_id: Number(t.connection_id)
      }));

      const connRowMap = new Map();
      const relsBySchema = new Map();
      const tableColsMap = new Map();

      await Promise.all(
        Array.from(new Set(tables.map(t => t.connection_id))).map(async cid => {
          try {
            connRowMap.set(cid, await getConnectionRow(cid));
          } catch {}
        })
      );

      const uniqueSchemas = Array.from(
        new Map(tables.map(t => [`${t.connection_id}:${t.schema_name}`, t])).values()
      );
      await Promise.all(
        uniqueSchemas.map(async s => {
          const connRow = connRowMap.get(s.connection_id);
          if (!connRow) return;
          try {
            const rels = await getSchemaRelations(connRow, s.schema_name);
            relsBySchema.set(`${s.connection_id}:${s.schema_name}`, rels);
          } catch {
            relsBySchema.set(`${s.connection_id}:${s.schema_name}`, []);
          }
        })
      );

      await runWithConcurrency(tables, 3, async tbl => {
        const connRow = connRowMap.get(tbl.connection_id);
        if (!connRow) return;
        try {
          const cols = await getTableColumns(connRow, tbl.schema_name, tbl.table_name);
          if (cols.length) {
            tableColsMap.set(`${tbl.connection_id}:${tbl.schema_name}.${tbl.table_name}`, cols);
          }
        } catch {}
      });

      let scannedCount = 0;
      let findingsTotal = 0;

      await runWithConcurrency(tables, 2, async tbl => {
        const connRow = connRowMap.get(tbl.connection_id);
        const cols = tableColsMap.get(`${tbl.connection_id}:${tbl.schema_name}.${tbl.table_name}`) || [];
        if (!connRow || !cols.length) return;
        const rels = relsBySchema.get(`${tbl.connection_id}:${tbl.schema_name}`) || [];
        try {
          const tableFindings = await scanSingleTableQuality(
            connRow,
            tbl,
            cols,
            rels,
            tableColsMap
          );
          scannedCount += 1;
          findingsTotal += tableFindings.length;

          await pool.execute("DELETE FROM data_quality_checks WHERE table_id = ?", [tbl.table_id]);
          for (const f of tableFindings) {
            await pool.execute(
              `INSERT INTO data_quality_checks
                (connection_id, database_id, table_id, schema_name, table_name, check_type, severity, column_name, affected_count, total_rows, metric_value, summary_text, details_json, checked_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
               ON DUPLICATE KEY UPDATE
                 severity = VALUES(severity),
                 affected_count = VALUES(affected_count),
                 total_rows = VALUES(total_rows),
                 metric_value = VALUES(metric_value),
                 summary_text = VALUES(summary_text),
                 details_json = VALUES(details_json),
                 checked_at = NOW()`,
              [
                tbl.connection_id,
                tbl.database_id,
                tbl.table_id,
                tbl.schema_name,
                tbl.table_name,
                f.checkType,
                f.severity,
                f.columnName,
                f.affectedCount,
                f.totalRows,
                f.metricValue,
                f.summaryText,
                JSON.stringify(f.details || {})
              ]
            );
          }
        } catch (err) {
          logger.warn("Data quality table scan skipped", {
            table: `${tbl.schema_name}.${tbl.table_name}`,
            message: err.message
          });
        }
      });

      lastScanTablesCount = scannedCount;
      lastScanFinishedAt = new Date().toISOString();
      return { scannedTables: scannedCount, findingsCount: findingsTotal };
    } catch (err) {
      lastScanError = err.message;
      logger.error("Data quality background scan error", { message: err.message });
      return { scannedTables: 0, findingsCount: 0, error: err.message };
    } finally {
      inFlightScan = null;
    }
  })();

  return inFlightScan;
}

function buildFilterSuggestionForFinding(row, isAdmin) {
  const details = typeof row.details_json === "string"
    ? (() => { try { return JSON.parse(row.details_json); } catch { return {}; } })()
    : (row.details_json || {});

  const checkType = row.check_type;
  if (checkType === "null_spike") {
    const col = details.columnName || row.column_name;
    if (!col) return [];
    if (!isAdmin && config.piiMaskingEnabled && classifyColumnSensitivity(col)) return [];
    return [{ column: col, op: "is_null" }];
  }
  if (checkType === "threshold_violation") {
    if (!details.fkColumn || !details.paramId) return [];
    if (!isAdmin && config.piiMaskingEnabled && classifyColumnSensitivity(details.fkColumn)) return [];
    return [{ column: details.fkColumn, op: "eq", value: String(details.paramId) }];
  }
  return [];
}

async function getDataQualitySummaryForUser(user) {
  const allowedIds = getAllowedConnectionIds(user);
  if (allowedIds !== null && allowedIds.length === 0) {
    return {
      summary: { totalFindings: 0, highCount: 0, mediumCount: 0, affectedTables: 0 },
      findings: [],
      status: getDataQualityStatus(),
      lastCheckedAt: lastScanFinishedAt,
      gapThresholdSec: config.dataQualityGapThresholdSec,
      nullSpikePct: config.dataQualityNullSpikePct
    };
  }

  const [rawRows] = allowedIds === null
    ? await pool.query(
        `SELECT q.*, c.connection_name
         FROM data_quality_checks q
         JOIN server_connections c ON c.id = q.connection_id
         ORDER BY FIELD(q.severity, 'high', 'medium', 'low'), q.affected_count DESC, q.id DESC`
      )
    : await pool.query(
        `SELECT q.*, c.connection_name
         FROM data_quality_checks q
         JOIN server_connections c ON c.id = q.connection_id
         WHERE q.connection_id IN (?)
         ORDER BY FIELD(q.severity, 'high', 'medium', 'low'), q.affected_count DESC, q.id DESC`,
        [allowedIds]
      );

  const isAdmin = user?.role === "admin";
  const visibleRows = rawRows.filter(
    r => !isTableDeniedForUser(r.schema_name, r.table_name, user, config.sensitiveDenyTables)
  );

  let latestChecked = null;
  const affectedTables = new Set();
  const findings = visibleRows.map(r => {
    const checkedIso = r.checked_at ? new Date(r.checked_at).toISOString() : null;
    if (checkedIso && (!latestChecked || checkedIso > latestChecked)) {
      latestChecked = checkedIso;
    }
    const tid = Number(r.table_id);
    affectedTables.add(tid);
    const details = typeof r.details_json === "string"
      ? (() => { try { return JSON.parse(r.details_json); } catch { return {}; } })()
      : (r.details_json || {});
    return {
      id: Number(r.id),
      connectionId: Number(r.connection_id),
      connectionName: r.connection_name,
      databaseId: Number(r.database_id),
      tableId: tid,
      schemaName: r.schema_name,
      tableName: r.table_name,
      checkType: r.check_type,
      severity: r.severity,
      columnName: r.column_name,
      affectedCount: Number(r.affected_count || 0),
      totalRows: Number(r.total_rows || 0),
      metricValue: r.metric_value !== null && r.metric_value !== undefined ? Number(r.metric_value) : null,
      summaryText: r.summary_text,
      details,
      checkedAt: checkedIso,
      filterSuggestion: buildFilterSuggestionForFinding(r, isAdmin),
      sortBySuggestion: details.timeColumn || details.valueColumn || ""
    };
  });

  return {
    summary: {
      totalFindings: findings.length,
      highCount: findings.filter(f => f.severity === "high").length,
      mediumCount: findings.filter(f => f.severity === "medium").length,
      affectedTables: affectedTables.size
    },
    findings,
    status: getDataQualityStatus(),
    lastCheckedAt: latestChecked || lastScanFinishedAt,
    gapThresholdSec: config.dataQualityGapThresholdSec,
    nullSpikePct: config.dataQualityNullSpikePct
  };
}

function getDataQualityStatus() {
  return {
    intervalMs: config.dataQualityIntervalMs,
    gapThresholdSec: config.dataQualityGapThresholdSec,
    nullSpikePct: config.dataQualityNullSpikePct,
    running: Boolean(inFlightScan),
    lastScanStartedAt,
    lastScanFinishedAt,
    lastScanTablesCount,
    lastScanError
  };
}

function startDataQualityMonitor(intervalMs = config.dataQualityIntervalMs) {
  stopDataQualityMonitor();
  if (!intervalMs || intervalMs <= 0) return;

  startupTimer = setTimeout(() => {
    startupTimer = null;
    runDataQualityScan().catch(() => {});
  }, INITIAL_DELAY_MS);
  if (typeof startupTimer.unref === "function") startupTimer.unref();

  intervalTimer = setInterval(() => {
    runDataQualityScan().catch(() => {});
  }, intervalMs);
  if (typeof intervalTimer.unref === "function") intervalTimer.unref();
}

function stopDataQualityMonitor() {
  if (startupTimer) {
    clearTimeout(startupTimer);
    startupTimer = null;
  }
  if (intervalTimer) {
    clearInterval(intervalTimer);
    intervalTimer = null;
  }
}

module.exports = {
  evaluateDataQualityMetrics,
  runDataQualityScan,
  getDataQualitySummaryForUser,
  getDataQualityStatus,
  startDataQualityMonitor,
  stopDataQualityMonitor
};
