const crypto = require("node:crypto");
const express = require("express");
const { z } = require("zod");
const pool = require("../core-db");
const config = require("../config");
const logger = require("../logger");
const { adminRequired, canAccessConnection, getAllowedConnectionIds } = require("../auth");
const { getMaskedColumnMap, isTableDeniedForUser } = require("../privacy");
const {
  QUERY_TIMEOUT_MS,
  getConnectionRow,
  getEstimatedTableRows,
  getTableColumns,
  getSchemaRelations,
  getTableRelations,
  runCancelableQuery
} = require("../connections");
const {
  TIME_TYPES,
  BINARY_TYPES,
  NUMERIC_TYPES,
  buildColumnPredicate,
  buildTableQuerySpec,
  pickTimestampColumn,
  pickUnitDimensionColumn,
  quoteId
} = require("../table-query");
const { logActivity } = require("../activity");
const { recordQueryMetric, getObservabilitySnapshot } = require("../observability");
const {
  runDataQualityScan,
  getDataQualitySummaryForUser,
  getDataQualityStatus
} = require("../data-quality");
const {
  aggregateRollupBuckets,
  sliceBucketsByWindow,
  queryFreshRollupCache,
  refreshTableRollup,
  getRollupCacheStatus
} = require("../rollup-cache");
const { asyncRoute, parseBoundedInt, parsePositiveIntId } = require("../middleware/validate");

const OVERVIEW_CACHE_TTL_MS = 15000;
const ANALYTICS_QUERY_CACHE_TTL_MS = 15000;
const DQ_MANUAL_REFRESH_COOLDOWN_MS = 15000;
const SCAN_TIMEOUT_MS = 2000;
const overviewCache = new Map();
const analyticsQueryCache = new Map();
let lastDqManualRefreshMs = 0;

const TELEMETRY_EVENTS = new Set([
  "tab_view",
  "filter_applied",
  "fk_jump_clicked",
  "analytics_drilldown_clicked",
  "analytics_query_run",
  "query_lab_executed",
  "report_snapshot_opened",
  "report_snapshot_printed",
  "export_triggered",
  "data_quality_scanned",
  "rollup_refreshed"
]);

const FAIL_KEYWORDS = new Set([
  "tidak lolos",
  "fail",
  "failed",
  "error",
  "fault",
  "alarm",
  "ng",
  "rusak",
  "offline"
]);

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

function pickLabelColumn(cols, pkCol, maskedColMap) {
  const candidates = cols.filter(c =>
    c.COLUMN_NAME !== pkCol &&
    !maskedColMap?.has(c.COLUMN_NAME) &&
    !NUMERIC_TYPES.has(String(c.DATA_TYPE || "").toLowerCase()) &&
    /(nama|name|ruang|lab|alat|param|judul|title|lokasi|label|kode)/i.test(c.COLUMN_NAME)
  );
  return candidates[0]?.COLUMN_NAME || null;
}

function createAnalyticsRouter({ adminMutationLimiter = null } = {}) {
  const router = express.Router();
  const mutationLimiters = adminMutationLimiter ? [adminMutationLimiter] : [];

  router.get("/overview/health-summary", asyncRoute(async (req, res) => {
    res.set("Cache-Control", "no-store");

    const slaSeconds =
      parseBoundedInt(req.query.slaSeconds, { min: 10, max: 86400 }) ||
      config.freshnessSlaSeconds;
    const forceRefresh = req.query.refresh === "1";

    const allowedIds = getAllowedConnectionIds(req.user);
    if (allowedIds !== null && allowedIds.length === 0) {
      return res.json({
        summary: {
          monitoredTables: 0,
          realtimeTables: 0,
          freshTables: 0,
          staleTables: 0,
          emptyTables: 0,
          totalStatusFailures: 0,
          totalThresholdViolations: 0,
          silentEntitiesTotal: 0
        },
        freshness: [],
        coverage: [],
        statusAlerts: [],
        thresholdViolations: [],
        slaSeconds,
        generatedAt: new Date().toISOString()
      });
    }

    const scopeKey = allowedIds === null ? "all" : [...allowedIds].sort((a, b) => a - b).join(",");
    const cacheKey = `${req.user.role}:${scopeKey}:${slaSeconds}`;
    if (!forceRefresh) {
      const cached = overviewCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        return res.json(cached.payload);
      }
    }

    const [rawTables] = allowedIds === null
      ? await pool.query(
          `SELECT t.id AS table_id, t.table_name, t.table_type,
                  d.id AS database_id, d.schema_name,
                  c.id AS connection_id, c.connection_name
           FROM discovered_tables t
           JOIN discovered_databases d ON d.id = t.database_id
           JOIN server_connections c ON c.id = d.connection_id
           WHERE t.table_type = 'BASE TABLE'
             AND c.status = 'connected'
           ORDER BY c.id, d.schema_name, t.table_name
           LIMIT 60`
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
             AND c.id IN (?)
           ORDER BY c.id, d.schema_name, t.table_name
           LIMIT 60`,
          [allowedIds]
        );

    const accessibleTables = rawTables
      .map(t => ({
        ...t,
        table_id: Number(t.table_id),
        database_id: Number(t.database_id),
        connection_id: Number(t.connection_id)
      }))
      .filter(t => !isTableDeniedForUser(t.schema_name, t.table_name, req.user, config.sensitiveDenyTables))
      .slice(0, 40);

    const connRowMap = new Map();
    const schemaRelationsMap = new Map();
    const tableColsMap = new Map();
    const tableMetaBySchemaTable = new Map();

    for (const tbl of accessibleTables) {
      tableMetaBySchemaTable.set(`${tbl.connection_id}:${tbl.schema_name}.${tbl.table_name}`, tbl);
    }

    const uniqueConnIds = Array.from(new Set(accessibleTables.map(t => t.connection_id)));
    await Promise.all(uniqueConnIds.map(async cid => {
      try {
        connRowMap.set(cid, await getConnectionRow(cid));
      } catch {}
    }));

    const uniqueSchemas = Array.from(
      new Map(accessibleTables.map(t => [`${t.connection_id}:${t.schema_name}`, t])).values()
    );
    await Promise.all(uniqueSchemas.map(async item => {
      const connRow = connRowMap.get(item.connection_id);
      if (!connRow) return;
      try {
        const rels = await getSchemaRelations(connRow, item.schema_name);
        schemaRelationsMap.set(`${item.connection_id}:${item.schema_name}`, rels);
      } catch {
        schemaRelationsMap.set(`${item.connection_id}:${item.schema_name}`, []);
      }
    }));

    const freshness = [];
    const statusAlerts = [];
    const coverage = [];
    const thresholdViolations = [];

    const clientAborted = () => Boolean(res.destroyed || res.writableEnded);

    await runWithConcurrency(accessibleTables, 3, async tbl => {
      if (clientAborted()) return;
      const connRow = connRowMap.get(tbl.connection_id);
      if (!connRow) return;
      const tblKey = `${tbl.connection_id}:${tbl.schema_name}.${tbl.table_name}`;

      let cols = [];
      try {
        cols = await getTableColumns(connRow, tbl.schema_name, tbl.table_name);
        tableColsMap.set(tblKey, cols);
      } catch {
        return;
      }
      if (!cols.length || clientAborted()) return;

      const maskedColMap = getMaskedColumnMap(cols, req.user, config.piiMaskingEnabled);
      const qSchema = quoteId(tbl.schema_name);
      const qTable = quoteId(tbl.table_name);

      // 1. Freshness check on datetime/timestamp (fallback to date column)
      const timeCol = pickTimestampColumn(cols, { allowDateFallback: true });
      if (timeCol) {
        const precision = String(timeCol.DATA_TYPE || "").toLowerCase() === "date" ? "date" : "datetime";
        const qTimeCol = quoteId(timeCol.COLUMN_NAME);
        try {
          const [[fRow]] = await runCancelableQuery(
            connRow,
            `SELECT MAX(${qTimeCol}) AS latestTs,
                    TIMESTAMPDIFF(SECOND, MAX(${qTimeCol}), NOW()) AS ageSeconds,
                    COUNT(*) AS rowCount
             FROM ${qSchema}.${qTable}`,
            [],
            { timeout: SCAN_TIMEOUT_MS, res }
          );
          const rowCount = Math.max(0, Number(fRow?.rowCount || 0));
          const ageSeconds =
            fRow?.ageSeconds !== null && fRow?.ageSeconds !== undefined && Number.isFinite(Number(fRow.ageSeconds))
              ? Math.max(0, Number(fRow.ageSeconds))
              : null;
          let status = "fresh";
          if (rowCount === 0) {
            status = "empty";
          } else if (precision === "date") {
            status = "date_only";
          } else if (ageSeconds !== null && ageSeconds > slaSeconds) {
            status = "stale";
          }
          freshness.push({
            tableId: tbl.table_id,
            databaseId: tbl.database_id,
            connectionId: tbl.connection_id,
            connectionName: tbl.connection_name,
            schemaName: tbl.schema_name,
            tableName: tbl.table_name,
            timeColumn: timeCol.COLUMN_NAME,
            precision,
            latestTimestamp: fRow?.latestTs ? String(fRow.latestTs) : null,
            ageSeconds,
            rowCount,
            status
          });
        } catch (err) {
          if (err.code === "QUERY_ABORTED") return;
        }
      }

      // 2. Semantic status anomaly check (prioritize explicit status/state columns over note/hasil)
      const statusCandidates = cols.filter(
        c =>
          !maskedColMap.has(c.COLUMN_NAME) &&
          !NUMERIC_TYPES.has(String(c.DATA_TYPE || "").toLowerCase()) &&
          /(status|hasil|kondisi|keterangan|result|state)/i.test(c.COLUMN_NAME)
      );
      const statusCol =
        statusCandidates.find(c => /^(status|state)$/i.test(c.COLUMN_NAME)) ||
        statusCandidates.find(c => /(status|state)/i.test(c.COLUMN_NAME)) ||
        statusCandidates[0] ||
        null;
      if (statusCol && !clientAborted()) {
        const qStatusCol = quoteId(statusCol.COLUMN_NAME);
        try {
          const [grpRows] = await runCancelableQuery(
            connRow,
            `SELECT CAST(${qStatusCol} AS CHAR) AS val, COUNT(*) AS cnt
             FROM ${qSchema}.${qTable}
             GROUP BY ${qStatusCol}
             LIMIT 25`,
            [],
            { timeout: SCAN_TIMEOUT_MS, res }
          );
          const totalRows = grpRows.reduce((acc, r) => acc + Math.max(0, Number(r.cnt || 0)), 0);
          for (const g of grpRows) {
            const valStr = g.val === null || g.val === undefined ? "" : String(g.val).trim();
            if (!valStr) continue;
            if (FAIL_KEYWORDS.has(valStr.toLowerCase())) {
              const failCount = Math.max(0, Number(g.cnt || 0));
              if (failCount > 0) {
                statusAlerts.push({
                  tableId: tbl.table_id,
                  databaseId: tbl.database_id,
                  connectionId: tbl.connection_id,
                  connectionName: tbl.connection_name,
                  schemaName: tbl.schema_name,
                  tableName: tbl.table_name,
                  columnName: statusCol.COLUMN_NAME,
                  failValue: valStr,
                  failCount,
                  totalRows,
                  failRatePct: totalRows > 0 ? Number(((failCount / totalRows) * 100).toFixed(1)) : 0,
                  filterSuggestion: [{ column: statusCol.COLUMN_NAME, op: "eq", value: valStr }]
                });
              }
            }
          }
        } catch (err) {
          if (err.code === "QUERY_ABORTED") return;
        }
      }
    });

    if (clientAborted()) return;

    // 3. Entity Coverage & Threshold Violations across schema relationships
    const seenCoverageKeys = new Set();
    const seenThresholdKeys = new Set();
    const timeTableKeys = new Set(
      freshness.map(f => `${f.connectionId}:${f.schemaName}.${f.tableName}`)
    );

    const schemaGroups = Array.from(schemaRelationsMap.entries());
    await runWithConcurrency(schemaGroups, 2, async ([schemaKey, rels]) => {
      if (clientAborted() || !rels.length) return;
      const colonIdx = schemaKey.indexOf(":");
      const connectionId = Number(schemaKey.slice(0, colonIdx));
      const schemaName = schemaKey.slice(colonIdx + 1);
      const connRow = connRowMap.get(connectionId);
      if (!connRow) return;

      const qSchema = quoteId(schemaName);

      // Helper to group FK pairs per child -> parent table edge
      const edgeMap = new Map();
      for (const r of rels) {
        if (r.sourceSchema !== schemaName || r.targetSchema !== schemaName) continue;
        const cKey = `${connectionId}:${schemaName}.${r.sourceTable}`;
        const pKey = `${connectionId}:${schemaName}.${r.targetTable}`;
        if (!timeTableKeys.has(cKey) || !tableMetaBySchemaTable.has(pKey)) continue;
        const edgeKey = `${r.sourceTable}->${r.targetTable}`;
        if (!edgeMap.has(edgeKey)) {
          edgeMap.set(edgeKey, {
            sourceSchema: r.sourceSchema,
            sourceTable: r.sourceTable,
            targetSchema: r.targetSchema,
            targetTable: r.targetTable,
            joinPairs: []
          });
        }
        const edge = edgeMap.get(edgeKey);
        if (
          !edge.joinPairs.some(
            p => p.sourceColumn === r.sourceColumn && p.targetColumn === r.targetColumn
          )
        ) {
          edge.joinPairs.push({ sourceColumn: r.sourceColumn, targetColumn: r.targetColumn });
        }
      }

      const edges = Array.from(edgeMap.values());
      for (const edge of edges) {
        if (clientAborted()) return;
        const primaryPair =
          edge.joinPairs.find(jp => !/param/i.test(jp.targetColumn)) || edge.joinPairs[0];
        const covKey = `${connectionId}:${schemaName}:${edge.targetTable}:${edge.sourceTable}`;
        if (seenCoverageKeys.has(covKey)) continue;
        seenCoverageKeys.add(covKey);

        const parentMeta = tableMetaBySchemaTable.get(`${connectionId}:${schemaName}.${edge.targetTable}`);
        const childMeta = tableMetaBySchemaTable.get(`${connectionId}:${schemaName}.${edge.sourceTable}`);
        const parentCols = tableColsMap.get(`${connectionId}:${schemaName}.${edge.targetTable}`) || [];
        const childCols = tableColsMap.get(`${connectionId}:${schemaName}.${edge.sourceTable}`) || [];
        if (!parentMeta || !childMeta || !parentCols.length || !childCols.length) continue;

        const parentMask = getMaskedColumnMap(parentCols, req.user, config.piiMaskingEnabled);
        if (parentMask.has(primaryPair.targetColumn)) continue;
        const labelCol = pickLabelColumn(parentCols, primaryPair.targetColumn, parentMask);

        try {
          const [[cntRow]] = await runCancelableQuery(
            connRow,
            `SELECT COUNT(DISTINCT ${quoteId(primaryPair.targetColumn)}) AS totalParents
             FROM ${qSchema}.${quoteId(edge.targetTable)}`,
            [],
            { timeout: SCAN_TIMEOUT_MS, res }
          );
          const totalParents = Number(cntRow?.totalParents || 0);
          if (totalParents > 0 && totalParents <= 500) {
            const labelExpr = labelCol ? `, MAX(${quoteId(labelCol)}) AS entityLabel` : "";
            const subSelect = edge.joinPairs
              .map((jp, idx) => `${quoteId(jp.sourceColumn)} AS fk${idx}`)
              .join(", ");
            const onCond = edge.joinPairs
              .map((jp, idx) => `c.fk${idx} = p.${quoteId(jp.targetColumn)}`)
              .join(" AND ");
            const [covRows] = await runCancelableQuery(
              connRow,
              `SELECT p.${quoteId(primaryPair.targetColumn)} AS entityId${labelExpr},
                      CASE WHEN COUNT(c.fk0) > 0 THEN 1 ELSE 0 END AS isActive
               FROM ${qSchema}.${quoteId(edge.targetTable)} p
               LEFT JOIN (
                 SELECT DISTINCT ${subSelect}
                 FROM ${qSchema}.${quoteId(edge.sourceTable)}
               ) c ON ${onCond}
               GROUP BY p.${quoteId(primaryPair.targetColumn)}
               ORDER BY p.${quoteId(primaryPair.targetColumn)}
               LIMIT 500`,
              [],
              { timeout: SCAN_TIMEOUT_MS, res }
            );
            const activeEntities = covRows.filter(r => Number(r.isActive) === 1).length;
            const totalEntities = covRows.length;
            const silentList = covRows
              .filter(r => Number(r.isActive) === 0)
              .slice(0, 8)
              .map(r => ({
                id: String(r.entityId),
                label: r.entityLabel ? String(r.entityLabel) : null
              }));

            coverage.push({
              hop: 1,
              connectionId,
              connectionName: childMeta.connection_name,
              databaseId: childMeta.database_id,
              schemaName,
              entityTable: edge.targetTable,
              entityTableId: parentMeta.table_id,
              activityTable: edge.sourceTable,
              activityTableId: childMeta.table_id,
              joinColumn: primaryPair.targetColumn,
              totalEntities,
              activeEntities,
              silentEntities: Math.max(0, totalEntities - activeEntities),
              silentSamples: silentList
            });
          }
        } catch (err) {
          if (err.code === "QUERY_ABORTED") return;
        }

        // Check 2-hop parent -> grandParent coverage (e.g. pengukuran -> sensor -> laboratorium)
        const parentOutgoing = rels.filter(
          r2 =>
            r2.sourceSchema === schemaName &&
            r2.sourceTable === edge.targetTable &&
            r2.targetSchema === schemaName &&
            r2.targetTable !== edge.sourceTable &&
            r2.targetTable !== edge.targetTable
        );
        for (const gpRel of parentOutgoing) {
          if (clientAborted()) return;
          const cov2Key = `${connectionId}:${schemaName}:2hop:${gpRel.targetTable}:${edge.sourceTable}`;
          if (seenCoverageKeys.has(cov2Key)) continue;
          const hasDirect = edges.some(d => d.targetTable === gpRel.targetTable);
          if (hasDirect) continue;
          seenCoverageKeys.add(cov2Key);

          const gpMeta = tableMetaBySchemaTable.get(`${connectionId}:${schemaName}.${gpRel.targetTable}`);
          const gpCols = tableColsMap.get(`${connectionId}:${schemaName}.${gpRel.targetTable}`) || [];
          if (!gpMeta || !gpCols.length) continue;

          const gpMask = getMaskedColumnMap(gpCols, req.user, config.piiMaskingEnabled);
          if (gpMask.has(gpRel.targetColumn)) continue;
          const gpLabelCol = pickLabelColumn(gpCols, gpRel.targetColumn, gpMask);

          try {
            const [[gpCnt]] = await runCancelableQuery(
              connRow,
              `SELECT COUNT(DISTINCT ${quoteId(gpRel.targetColumn)}) AS totalGp
               FROM ${qSchema}.${quoteId(gpRel.targetTable)}`,
              [],
              { timeout: SCAN_TIMEOUT_MS, res }
            );
            const totalGp = Number(gpCnt?.totalGp || 0);
            if (totalGp > 0 && totalGp <= 500) {
              const gpLabelExpr = gpLabelCol ? `, MAX(${quoteId(gpLabelCol)}) AS entityLabel` : "";
              const pcOn = edge.joinPairs
                .map(jp => `c.${quoteId(jp.sourceColumn)} = p.${quoteId(jp.targetColumn)}`)
                .join(" AND ");
              const [gpRows] = await runCancelableQuery(
                connRow,
                `SELECT gp.${quoteId(gpRel.targetColumn)} AS entityId${gpLabelExpr},
                        CASE WHEN COUNT(act.gpKey) > 0 THEN 1 ELSE 0 END AS isActive
                 FROM ${qSchema}.${quoteId(gpRel.targetTable)} gp
                 LEFT JOIN (
                   SELECT DISTINCT p.${quoteId(gpRel.sourceColumn)} AS gpKey
                   FROM ${qSchema}.${quoteId(edge.targetTable)} p
                   JOIN ${qSchema}.${quoteId(edge.sourceTable)} c
                     ON ${pcOn}
                 ) act ON act.gpKey = gp.${quoteId(gpRel.targetColumn)}
                 GROUP BY gp.${quoteId(gpRel.targetColumn)}
                 ORDER BY gp.${quoteId(gpRel.targetColumn)}
                 LIMIT 500`,
                [],
                { timeout: SCAN_TIMEOUT_MS, res }
              );
              const activeEntities = gpRows.filter(r => Number(r.isActive) === 1).length;
              const totalEntities = gpRows.length;
              const silentList = gpRows
                .filter(r => Number(r.isActive) === 0)
                .slice(0, 8)
                .map(r => ({
                  id: String(r.entityId),
                  label: r.entityLabel ? String(r.entityLabel) : null
                }));

              coverage.push({
                hop: 2,
                connectionId,
                connectionName: childMeta.connection_name,
                databaseId: childMeta.database_id,
                schemaName,
                entityTable: gpRel.targetTable,
                entityTableId: gpMeta.table_id,
                viaTable: edge.targetTable,
                activityTable: edge.sourceTable,
                activityTableId: childMeta.table_id,
                joinColumn: gpRel.targetColumn,
                totalEntities,
                activeEntities,
                silentEntities: Math.max(0, totalEntities - activeEntities),
                silentSamples: silentList
              });
            }
          } catch (err) {
            if (err.code === "QUERY_ABORTED") return;
          }
        }
      }

      // 4. Generic threshold violations (min_param / max_param)
      for (const edge of edges) {
        if (clientAborted()) return;
        const rel = edge.joinPairs[0];
        if (!rel) continue;
        const pKey = `${connectionId}:${schemaName}.${edge.targetTable}`;
        const cKey = `${connectionId}:${schemaName}.${edge.sourceTable}`;
        const parentCols = tableColsMap.get(pKey) || [];
        const childCols = tableColsMap.get(cKey) || [];
        const minCol = parentCols.find(c => String(c.COLUMN_NAME).toLowerCase() === "min_param")?.COLUMN_NAME;
        const maxCol = parentCols.find(c => String(c.COLUMN_NAME).toLowerCase() === "max_param")?.COLUMN_NAME;
        if (!minCol || !maxCol) continue;

        const valColMeta = childCols.find(c =>
          NUMERIC_TYPES.has(String(c.DATA_TYPE || "").toLowerCase()) &&
          c.COLUMN_KEY !== "PRI" &&
          c.COLUMN_KEY !== "MUL" &&
          /(nilai|value|hasil|measurement)/i.test(c.COLUMN_NAME)
        );
        if (!valColMeta) continue;

        const thrKey = `${connectionId}:${schemaName}:${edge.sourceTable}:${edge.targetTable}:${valColMeta.COLUMN_NAME}`;
        if (seenThresholdKeys.has(thrKey)) continue;
        seenThresholdKeys.add(thrKey);

        const parentMeta = tableMetaBySchemaTable.get(pKey);
        const childMeta = tableMetaBySchemaTable.get(cKey);
        const pMask = getMaskedColumnMap(parentCols, req.user, config.piiMaskingEnabled);
        const nameCol = pickLabelColumn(parentCols, rel.targetColumn, pMask);
        const unitCol = parentCols.find(c => /^(satuan|unit)$/i.test(c.COLUMN_NAME))?.COLUMN_NAME || null;

        try {
          const selectParts = [
            `p.${quoteId(rel.targetColumn)} AS paramId`,
            nameCol ? `p.${quoteId(nameCol)} AS paramName` : "NULL AS paramName",
            unitCol ? `p.${quoteId(unitCol)} AS unit` : "NULL AS unit",
            `p.${quoteId(minCol)} AS minParam`,
            `p.${quoteId(maxCol)} AS maxParam`,
            "COUNT(*) AS totalRows",
            `SUM(CASE WHEN (p.${quoteId(minCol)} IS NOT NULL AND c.${quoteId(valColMeta.COLUMN_NAME)} < p.${quoteId(minCol)}) OR (p.${quoteId(maxCol)} IS NOT NULL AND c.${quoteId(valColMeta.COLUMN_NAME)} > p.${quoteId(maxCol)}) THEN 1 ELSE 0 END) AS violationCount`
          ];
          const [tRows] = await runCancelableQuery(
            connRow,
            `SELECT ${selectParts.join(", ")}
             FROM ${qSchema}.${quoteId(edge.sourceTable)} c
             JOIN ${qSchema}.${quoteId(edge.targetTable)} p
               ON p.${quoteId(rel.targetColumn)} = c.${quoteId(rel.sourceColumn)}
             GROUP BY p.${quoteId(rel.targetColumn)}${nameCol ? `, p.${quoteId(nameCol)}` : ""}${unitCol ? `, p.${quoteId(unitCol)}` : ""}, p.${quoteId(minCol)}, p.${quoteId(maxCol)}
             HAVING violationCount > 0
             ORDER BY violationCount DESC
             LIMIT 10`,
            [],
            { timeout: SCAN_TIMEOUT_MS, res }
          );
          for (const tr of tRows) {
            thresholdViolations.push({
              tableId: childMeta.table_id,
              databaseId: childMeta.database_id,
              connectionId,
              connectionName: childMeta.connection_name,
              schemaName,
              tableName: edge.sourceTable,
              valueColumn: valColMeta.COLUMN_NAME,
              fkColumn: rel.sourceColumn,
              paramTable: parentMeta.table_name,
              paramId: String(tr.paramId),
              paramName: tr.paramName ? String(tr.paramName) : String(tr.paramId),
              unit: tr.unit ? String(tr.unit) : "",
              minParam: tr.minParam !== null ? Number(tr.minParam) : null,
              maxParam: tr.maxParam !== null ? Number(tr.maxParam) : null,
              totalRows: Number(tr.totalRows || 0),
              violationCount: Number(tr.violationCount || 0),
              filterSuggestion: [{ column: rel.sourceColumn, op: "eq", value: String(tr.paramId) }]
            });
          }
        } catch (err) {
          if (err.code === "QUERY_ABORTED") return;
          logger.warn("Threshold scan failed", { table: edge.sourceTable, message: err.message });
        }
      }
    });

    if (clientAborted()) return;

    freshness.sort((a, b) => {
      const rank = { stale: 0, empty: 1, date_only: 2, fresh: 3 };
      if (rank[a.status] !== rank[b.status]) return rank[a.status] - rank[b.status];
      return (b.ageSeconds || 0) - (a.ageSeconds || 0);
    });
    coverage.sort((a, b) => b.silentEntities - a.silentEntities || a.hop - b.hop);
    statusAlerts.sort((a, b) => b.failCount - a.failCount);

    const realtimeList = freshness.filter(f => f.precision === "datetime" && f.status !== "empty");
    const summary = {
      monitoredTables: accessibleTables.length,
      realtimeTables: realtimeList.length,
      freshTables: freshness.filter(f => f.status === "fresh").length,
      staleTables: freshness.filter(f => f.status === "stale").length,
      emptyTables: freshness.filter(f => f.status === "empty").length,
      totalStatusFailures: statusAlerts.reduce((acc, a) => acc + a.failCount, 0),
      totalThresholdViolations: thresholdViolations.reduce((acc, v) => acc + v.violationCount, 0),
      silentEntitiesTotal: coverage.reduce((acc, c) => acc + c.silentEntities, 0)
    };

    const payload = {
      summary,
      freshness,
      coverage,
      statusAlerts,
      thresholdViolations,
      slaSeconds,
      generatedAt: new Date().toISOString()
    };

    if (overviewCache.size > 100) overviewCache.clear();
    overviewCache.set(cacheKey, { payload, expiresAt: Date.now() + OVERVIEW_CACHE_TTL_MS });

    res.json(payload);
  }));

  const analyticsFilterSchema = z.object({
    column: z.string().trim().min(1).max(128),
    op: z.string().trim().min(1).max(32),
    value: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
    valueTo: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional()
  });

  const analyticsQuerySchema = z.object({
    tableId: z.coerce.number().int().positive(),
    timeColumn: z.string().trim().min(1).max(128).nullable().optional(),
    valueColumn: z.string().trim().min(1).max(128).nullable().optional(),
    groupBy: z.string().trim().min(1).max(128).nullable().optional(),
    granularity: z.enum(["hour", "day", "week", "month"]).optional().default("day"),
    agg: z.enum(["avg", "min", "max", "sum", "count"]).optional().default("avg"),
    parameterId: z.union([z.string(), z.number(), z.null()]).optional(),
    parameterColumn: z.string().trim().min(1).max(128).nullable().optional(),
    dateFrom: z.string().trim().max(40).nullable().optional(),
    dateTo: z.string().trim().max(40).nullable().optional(),
    comparePrevious: z.boolean().optional().default(true),
    filters: z.array(analyticsFilterSchema).max(10).optional().default([]),
    includeZeroEntities: z.boolean().optional().default(true),
    refresh: z.boolean().optional().default(false)
  });

  function parseAnalyticsDate(raw, bound = "start") {
    if (raw === null || raw === undefined) return null;
    const s = String(raw).trim();
    if (!s) return null;

    let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    if (m) {
      const y = Number(m[1]);
      const mo = Number(m[2]);
      const d = Number(m[3]);
      const hh = bound === "end" ? 23 : 0;
      const mm = bound === "end" ? 59 : 0;
      const ss = bound === "end" ? 59 : 0;
      const ms = Date.UTC(y, mo - 1, d, hh, mm, ss);
      const dt = new Date(ms);
      if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
        return null;
      }
      return {
        ms,
        sqlDatetime: `${m[1]}-${m[2]}-${m[3]} ${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`,
        sqlDate: `${m[1]}-${m[2]}-${m[3]}`
      };
    }

    m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/i.exec(s);
    if (!m) return null;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    const hh = Number(m[4]);
    const mm = Number(m[5]);
    const ss = m[6] ? Number(m[6]) : bound === "end" ? 59 : 0;
    if (hh > 23 || mm > 59 || ss > 59) return null;
    const ms = Date.UTC(y, mo - 1, d, hh, mm, ss);
    const dt = new Date(ms);
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
      return null;
    }
    return {
      ms,
      sqlDatetime: `${m[1]}-${m[2]}-${m[3]} ${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`,
      sqlDate: `${m[1]}-${m[2]}-${m[3]}`
    };
  }

  function formatUtcMsToSql(ms, dateOnly = false) {
    const dt = new Date(ms);
    const pad = n => String(n).padStart(2, "0");
    const dPart = `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
    if (dateOnly) return dPart;
    return `${dPart} ${pad(dt.getUTCHours())}:${pad(dt.getUTCMinutes())}:${pad(dt.getUTCSeconds())}`;
  }

  function pickDefaultValueColumn(cols, maskedColMap) {
    const numericCols = cols.filter(c =>
      NUMERIC_TYPES.has(String(c.DATA_TYPE || "").toLowerCase()) &&
      !maskedColMap.has(c.COLUMN_NAME)
    );
    const nonKeyCols = numericCols.filter(c => c.COLUMN_KEY !== "PRI" && c.COLUMN_KEY !== "MUL");
    const preferred = nonKeyCols.find(c =>
      /(nilai|value|hasil|measurement|score|rate|total|amount|suhu|kelembaban|ph|ppm)/i.test(c.COLUMN_NAME)
    );
    return preferred || nonKeyCols[0] || numericCols[0] || null;
  }

  function buildBucketExpr(qTimeCol, granularity) {
    switch (granularity) {
      case "hour":
        return `DATE_FORMAT(${qTimeCol}, '%Y-%m-%d %H:00:00')`;
      case "week":
        return `DATE_FORMAT(DATE_SUB(${qTimeCol}, INTERVAL WEEKDAY(${qTimeCol}) DAY), '%Y-%m-%d')`;
      case "month":
        return `DATE_FORMAT(${qTimeCol}, '%Y-%m-01')`;
      case "day":
      default:
        return `DATE_FORMAT(${qTimeCol}, '%Y-%m-%d')`;
    }
  }

  function buildAggExpr(agg, qValCol) {
    if (agg === "count" || !qValCol) return "COUNT(*)";
    if (agg === "min") return `MIN(${qValCol})`;
    if (agg === "max") return `MAX(${qValCol})`;
    if (agg === "sum") return `SUM(${qValCol})`;
    return `AVG(${qValCol})`;
  }

  function buildViolationExpr(qValCol, activeParam) {
    if (!qValCol || !activeParam) return { sql: "0", params: [] };
    const hasMin = activeParam.minParam !== null && activeParam.minParam !== undefined;
    const hasMax = activeParam.maxParam !== null && activeParam.maxParam !== undefined;
    if (!hasMin && !hasMax) return { sql: "0", params: [] };
    const conds = [];
    const params = [];
    if (hasMin) {
      conds.push(`${qValCol} < ?`);
      params.push(Number(activeParam.minParam));
    }
    if (hasMax) {
      conds.push(`${qValCol} > ?`);
      params.push(Number(activeParam.maxParam));
    }
    return {
      sql: `SUM(CASE WHEN (${conds.join(" OR ")}) THEN 1 ELSE 0 END)`,
      params
    };
  }

  router.post("/analytics/query", asyncRoute(async (req, res) => {
    res.set("Cache-Control", "no-store");
    const parsed = analyticsQuerySchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || "Payload analitik tidak valid." });
    }
    const input = parsed.data;

    const [tRows] = await pool.query(
      `SELECT t.id AS table_id, t.table_name, t.table_type, t.database_id,
              d.schema_name, d.connection_id, c.connection_name
       FROM discovered_tables t
       JOIN discovered_databases d ON d.id = t.database_id
       JOIN server_connections c ON c.id = d.connection_id
       WHERE t.id = ?
       LIMIT 1`,
      [input.tableId]
    );
    if (!tRows.length) {
      return res.status(404).json({ error: "Tabel tidak ditemukan." });
    }
    const t = {
      ...tRows[0],
      table_id: Number(tRows[0].table_id),
      database_id: Number(tRows[0].database_id),
      connection_id: Number(tRows[0].connection_id)
    };

    if (!canAccessConnection(req.user, t.connection_id)) {
      return res.status(403).json({ error: "Anda tidak memiliki izin ke server ini." });
    }
    if (isTableDeniedForUser(t.schema_name, t.table_name, req.user, config.sensitiveDenyTables)) {
      return res.status(403).json({
        error: "Tabel sensitif dibatasi untuk peran Anda.",
        code: "TABLE_ACCESS_DENIED"
      });
    }

    const cacheSig = crypto
      .createHash("sha256")
      .update(JSON.stringify({ role: req.user.role, uid: req.user.id, input }))
      .digest("hex");
    if (!input.refresh) {
      const cached = analyticsQueryCache.get(cacheSig);
      if (cached && cached.expiresAt > Date.now()) {
        return res.json(cached.payload);
      }
    }

    const connRow = await getConnectionRow(t.connection_id);
    const cols = await getTableColumns(connRow, t.schema_name, t.table_name);
    if (!cols.length) {
      return res.status(404).json({ error: "Kolom tabel tidak ditemukan di server sumber." });
    }
    const maskedColMap = getMaskedColumnMap(cols, req.user, config.piiMaskingEnabled);
    const colMap = new Map(cols.map(c => [c.COLUMN_NAME, c]));
    const { outgoing } = await getTableRelations(connRow, t.schema_name, t.table_name);

    const timeColumns = cols.filter(c =>
      TIME_TYPES.has(String(c.DATA_TYPE || "").toLowerCase()) &&
      !maskedColMap.has(c.COLUMN_NAME)
    );
    const numericColumns = cols.filter(c =>
      NUMERIC_TYPES.has(String(c.DATA_TYPE || "").toLowerCase()) &&
      !maskedColMap.has(c.COLUMN_NAME)
    );
    const groupableColumns = cols.filter(c =>
      !BINARY_TYPES.has(String(c.DATA_TYPE || "").toLowerCase()) &&
      !maskedColMap.has(c.COLUMN_NAME)
    );

    let timeCol = null;
    if (input.timeColumn) {
      const found = colMap.get(input.timeColumn);
      if (!found || maskedColMap.has(found.COLUMN_NAME) || !TIME_TYPES.has(String(found.DATA_TYPE || "").toLowerCase())) {
        return res.status(400).json({ error: `Kolom waktu '${input.timeColumn}' tidak valid atau dibatasi.` });
      }
      timeCol = found;
    } else {
      timeCol = pickTimestampColumn(cols, { allowDateFallback: true });
      if (timeCol && maskedColMap.has(timeCol.COLUMN_NAME)) timeCol = null;
    }

    let agg = input.agg;
    let valueCol = null;
    if (input.valueColumn) {
      const found = colMap.get(input.valueColumn);
      if (!found || maskedColMap.has(found.COLUMN_NAME)) {
        return res.status(400).json({ error: `Kolom nilai '${input.valueColumn}' tidak valid atau dibatasi.` });
      }
      if (agg !== "count" && !NUMERIC_TYPES.has(String(found.DATA_TYPE || "").toLowerCase())) {
        return res.status(400).json({ error: `Agregasi ${agg.toUpperCase()} hanya mendukung kolom numerik.` });
      }
      valueCol = found;
    } else if (agg !== "count") {
      valueCol = pickDefaultValueColumn(cols, maskedColMap);
      if (!valueCol) {
        agg = "count";
      }
    }

    let groupCol = null;
    if (input.groupBy) {
      const found = colMap.get(input.groupBy);
      if (!found || maskedColMap.has(found.COLUMN_NAME) || BINARY_TYPES.has(String(found.DATA_TYPE || "").toLowerCase())) {
        return res.status(400).json({ error: `Kolom pengelompokan '${input.groupBy}' tidak valid atau dibatasi.` });
      }
      groupCol = found;
    }

    const fromParsed = parseAnalyticsDate(input.dateFrom, "start");
    const toParsed = parseAnalyticsDate(input.dateTo, "end");
    if (input.dateFrom && !fromParsed) {
      return res.status(400).json({ error: "Format dateFrom tidak valid (gunakan YYYY-MM-DD)." });
    }
    if (input.dateTo && !toParsed) {
      return res.status(400).json({ error: "Format dateTo tidak valid (gunakan YYYY-MM-DD)." });
    }
    if (fromParsed && toParsed && fromParsed.ms > toParsed.ms) {
      return res.status(400).json({ error: "Rentang tanggal terbalik (dateFrom > dateTo)." });
    }

    const filterClauses = [];
    const filterParams = [];
    for (const f of input.filters) {
      const built = buildColumnPredicate(f, colMap, maskedColMap);
      if (built.error) {
        return res.status(400).json({ error: built.error });
      }
      filterClauses.push(built.sql);
      filterParams.push(...built.params);
    }

    // Detect unit/parameter dimension & threshold enrichment
    let unitDimCol = null;
    if (input.parameterColumn) {
      const found = colMap.get(input.parameterColumn);
      if (!found || maskedColMap.has(found.COLUMN_NAME)) {
        return res.status(400).json({ error: `Kolom parameter '${input.parameterColumn}' tidak valid.` });
      }
      unitDimCol = found.COLUMN_NAME;
    } else {
      unitDimCol = pickUnitDimensionColumn(cols, valueCol?.COLUMN_NAME || null, maskedColMap);
    }

    const qSchema = quoteId(t.schema_name);
    const qTable = quoteId(t.table_name);
    const availableParameters = [];

    if (unitDimCol) {
      const paramFk = outgoing.find(r => r.sourceColumn === unitDimCol);
      const qUnitCol = quoteId(unitDimCol);
      try {
        const [countRows] = await runCancelableQuery(
          connRow,
          `SELECT CAST(${qUnitCol} AS CHAR) AS paramId, COUNT(*) AS cnt
           FROM ${qSchema}.${qTable}
           WHERE ${qUnitCol} IS NOT NULL
           GROUP BY ${qUnitCol}
           LIMIT 100`,
          [],
          { timeout: SCAN_TIMEOUT_MS, res }
        );
        const countById = new Map(countRows.map(r => [String(r.paramId), Number(r.cnt || 0)]));

        if (
          paramFk &&
          !isTableDeniedForUser(paramFk.targetSchema, paramFk.targetTable, req.user, config.sensitiveDenyTables)
        ) {
          const pCols = await getTableColumns(connRow, paramFk.targetSchema, paramFk.targetTable);
          const pMask = getMaskedColumnMap(pCols, req.user, config.piiMaskingEnabled);
          const pLabelCol = pickLabelColumn(pCols, paramFk.targetColumn, pMask);
          const pUnitCol = pCols.find(c => /^(satuan|unit)$/i.test(c.COLUMN_NAME))?.COLUMN_NAME || null;
          const pMinCol = pCols.find(c => String(c.COLUMN_NAME).toLowerCase() === "min_param")?.COLUMN_NAME || null;
          const pMaxCol = pCols.find(c => String(c.COLUMN_NAME).toLowerCase() === "max_param")?.COLUMN_NAME || null;
          const pSelect = [
            `CAST(${quoteId(paramFk.targetColumn)} AS CHAR) AS id`,
            pLabelCol ? `CAST(${quoteId(pLabelCol)} AS CHAR) AS label` : "NULL AS label",
            pUnitCol ? `CAST(${quoteId(pUnitCol)} AS CHAR) AS unit` : "NULL AS unit",
            pMinCol ? `${quoteId(pMinCol)} AS minParam` : "NULL AS minParam",
            pMaxCol ? `${quoteId(pMaxCol)} AS maxParam` : "NULL AS maxParam"
          ];
          const [pRows] = await runCancelableQuery(
            connRow,
            `SELECT ${pSelect.join(", ")}
             FROM ${quoteId(paramFk.targetSchema)}.${quoteId(paramFk.targetTable)}
             ORDER BY ${quoteId(paramFk.targetColumn)}
             LIMIT 100`,
            [],
            { timeout: SCAN_TIMEOUT_MS, res }
          );
          for (const pr of pRows) {
            const idStr = String(pr.id);
            availableParameters.push({
              id: idStr,
              label: pr.label ? String(pr.label) : idStr,
              unit: pr.unit ? String(pr.unit) : "",
              minParam: pr.minParam !== null && pr.minParam !== undefined ? Number(pr.minParam) : null,
              maxParam: pr.maxParam !== null && pr.maxParam !== undefined ? Number(pr.maxParam) : null,
              rowCount: countById.get(idStr) || 0
            });
          }
        } else {
          for (const cr of countRows) {
            const idStr = String(cr.paramId);
            availableParameters.push({
              id: idStr,
              label: idStr,
              unit: unitDimCol.toLowerCase() === "satuan" ? idStr : "",
              minParam: null,
              maxParam: null,
              rowCount: Number(cr.cnt || 0)
            });
          }
        }
      } catch (err) {
        if (err.code === "QUERY_ABORTED") return;
      }
    }

    const reqParamId =
      input.parameterId !== null && input.parameterId !== undefined && String(input.parameterId).trim() !== ""
        ? String(input.parameterId).trim()
        : null;
    const activeParameter = reqParamId
      ? availableParameters.find(p => p.id === reqParamId) || { id: reqParamId, label: reqParamId, unit: "", minParam: null, maxParam: null }
      : availableParameters.length === 1
        ? availableParameters[0]
        : null;

    const presentParams = availableParameters.filter(p => p.rowCount > 0);
    const distinctUnits = new Set(presentParams.map(p => p.unit).filter(Boolean));
    const hasParamFilterInFilters = Boolean(
      unitDimCol && input.filters.some(f => f.column === unitDimCol)
    );
    const shouldBlockUnitGuard =
      Boolean(unitDimCol) &&
      agg !== "count" &&
      !reqParamId &&
      !hasParamFilterInFilters &&
      (distinctUnits.size > 1 || (distinctUnits.size === 0 && presentParams.length > 1));

    const meta = {
      table: {
        id: t.table_id,
        databaseId: t.database_id,
        connectionId: t.connection_id,
        connectionName: t.connection_name,
        schemaName: t.schema_name,
        tableName: t.table_name
      },
      timeColumns: timeColumns.map(c => ({ name: c.COLUMN_NAME, dataType: c.DATA_TYPE })),
      numericColumns: numericColumns.map(c => ({ name: c.COLUMN_NAME, dataType: c.DATA_TYPE })),
      groupableColumns: groupableColumns.map(c => {
        const fk = outgoing.find(r => r.sourceColumn === c.COLUMN_NAME);
        return {
          name: c.COLUMN_NAME,
          dataType: c.DATA_TYPE,
          fkTargetTable: fk ? fk.targetTable : null
        };
      }),
      selected: {
        timeColumn: timeCol?.COLUMN_NAME || null,
        valueColumn: valueCol?.COLUMN_NAME || null,
        groupBy: groupCol?.COLUMN_NAME || null,
        granularity: input.granularity,
        agg,
        parameterColumn: unitDimCol,
        parameterId: activeParameter?.id || reqParamId,
        dateFrom: fromParsed ? fromParsed.sqlDate : null,
        dateTo: toParsed ? toParsed.sqlDate : null
      },
      availableParameters,
      activeParameter
    };

    if (shouldBlockUnitGuard) {
      const payload = {
        meta,
        unitGuard: {
          triggered: true,
          column: unitDimCol,
          distinctUnits: Array.from(distinctUnits),
          message: `Tabel memiliki ${presentParams.length} parameter (${Array.from(distinctUnits).join(", ") || unitDimCol}). Pilih satu parameter agar ${agg.toUpperCase()} tidak mencampur satuan yang berbeda.`
        },
        kpi: null,
        series: [],
        groups: [],
        zeroDataEntities: [],
        comparison: null,
        generatedAt: new Date().toISOString()
      };
      return res.json(payload);
    }

    const baseClauses = [...filterClauses];
    const baseParams = [...filterParams];
    if (reqParamId && unitDimCol) {
      const unitColMeta = colMap.get(unitDimCol);
      const unitIsNumeric =
        unitColMeta &&
        NUMERIC_TYPES.has(String(unitColMeta.DATA_TYPE || "").toLowerCase()) &&
        /^-?\d+(\.\d+)?$/.test(reqParamId);
      baseClauses.push(
        unitIsNumeric
          ? `${quoteId(unitDimCol)} = ?`
          : `CAST(${quoteId(unitDimCol)} AS CHAR) = ?`
      );
      baseParams.push(unitIsNumeric ? Number(reqParamId) : reqParamId);
    }

    const isDateOnlyCol = timeCol && String(timeCol.DATA_TYPE || "").toLowerCase() === "date";
    const dateClauses = [];
    const dateParams = [];
    if (timeCol) {
      const qTimeCol = quoteId(timeCol.COLUMN_NAME);
      if (fromParsed) {
        dateClauses.push(`${qTimeCol} >= ?`);
        dateParams.push(isDateOnlyCol ? fromParsed.sqlDate : fromParsed.sqlDatetime);
      }
      if (toParsed) {
        dateClauses.push(`${qTimeCol} <= ?`);
        dateParams.push(isDateOnlyCol ? toParsed.sqlDate : toParsed.sqlDatetime);
      }
    }

    const allClauses = [...baseClauses, ...dateClauses];
    const allParams = [...baseParams, ...dateParams];
    const whereSql = allClauses.length ? ` WHERE ${allClauses.join(" AND ")}` : "";

    const qValCol = valueCol ? quoteId(valueCol.COLUMN_NAME) : null;
    const aggExpr = buildAggExpr(agg, qValCol);
    const violInfo = buildViolationExpr(qValCol, activeParameter);

    const started = process.hrtime.bigint();

    // Fase 3: Fast-path Materialized Rollup Cache in monitoring_core
    const rollupEligible =
      !input.refresh &&
      !groupCol &&
      input.filters.length === 0 &&
      (input.granularity === "hour" || input.granularity === "day") &&
      Boolean(timeCol) &&
      Boolean(valueCol);

    if (rollupEligible) {
      try {
        const fromSqlBoundary = fromParsed
          ? (isDateOnlyCol ? fromParsed.sqlDate : fromParsed.sqlDatetime)
          : null;
        const toSqlBoundary = toParsed
          ? (isDateOnlyCol ? toParsed.sqlDate : toParsed.sqlDatetime)
          : null;
        const rollupParamId = activeParameter?.id || reqParamId || "";
        const cacheHit = await queryFreshRollupCache({
          tableId: t.table_id,
          granularity: input.granularity,
          valueColumn: valueCol.COLUMN_NAME,
          parameterColumn: unitDimCol || "",
          parameterId: rollupParamId,
          dateFrom: fromSqlBoundary,
          dateTo: toSqlBoundary,
          maxAgeSeconds: config.rollupMaxAgeSeconds
        });

        if (cacheHit.hit) {
          const curBuckets = (fromSqlBoundary || toSqlBoundary)
            ? sliceBucketsByWindow(cacheHit.allBuckets, input.granularity, fromSqlBoundary, toSqlBoundary)
            : cacheHit.allBuckets;
          const { kpi: cachedKpi, series: cachedSeries } = aggregateRollupBuckets(curBuckets, {
            agg,
            activeParameter
          });

          let cachedComparison = null;
          if (input.comparePrevious) {
            if (fromParsed && toParsed) {
              const spanMs = Math.max(1000, toParsed.ms - fromParsed.ms);
              const prevToMs = fromParsed.ms - 1000;
              const prevFromMs = prevToMs - spanMs;
              const prevFromSql = formatUtcMsToSql(prevFromMs, isDateOnlyCol);
              const prevToSql = formatUtcMsToSql(prevToMs, isDateOnlyCol);
              const prevBuckets = sliceBucketsByWindow(
                cacheHit.allBuckets,
                input.granularity,
                prevFromSql,
                prevToSql
              );
              const { kpi: prevKpi } = aggregateRollupBuckets(prevBuckets, {
                agg,
                activeParameter
              });
              const curVal = cachedKpi.value;
              const prevVal = prevKpi.value;
              const deltaAbs =
                curVal !== null && prevVal !== null ? Number((curVal - prevVal).toFixed(3)) : null;
              const deltaPct =
                curVal !== null && prevVal !== null && prevVal !== 0
                  ? Number((((curVal - prevVal) / Math.abs(prevVal)) * 100).toFixed(1))
                  : null;
              cachedComparison = {
                mode: "previous_window",
                currentLabel: `${fromParsed.sqlDate} .. ${toParsed.sqlDate}`,
                previousLabel: `${formatUtcMsToSql(prevFromMs, true)} .. ${formatUtcMsToSql(prevToMs, true)}`,
                currentValue: curVal,
                previousValue: prevVal,
                currentCount: cachedKpi.rowCount,
                previousCount: prevKpi.rowCount,
                deltaAbs,
                deltaPct
              };
            } else if (cachedSeries.length >= 2) {
              const prevBucket = cachedSeries[cachedSeries.length - 2];
              const curBucket = cachedSeries[cachedSeries.length - 1];
              const curVal = curBucket.value;
              const prevVal = prevBucket.value;
              const deltaAbs =
                curVal !== null && prevVal !== null ? Number((curVal - prevVal).toFixed(3)) : null;
              const deltaPct =
                curVal !== null && prevVal !== null && prevVal !== 0
                  ? Number((((curVal - prevVal) / Math.abs(prevVal)) * 100).toFixed(1))
                  : null;
              cachedComparison = {
                mode: "latest_buckets",
                currentLabel: curBucket.bucket,
                previousLabel: prevBucket.bucket,
                currentValue: curVal,
                previousValue: prevVal,
                currentCount: curBucket.count,
                previousCount: prevBucket.count,
                deltaAbs,
                deltaPct
              };
            }
          }

          const durationMs = Number((process.hrtime.bigint() - started) / 1000000n);
          recordQueryMetric({
            reqId: req.id,
            endpoint: "analytics_rollup_hit",
            tableId: t.table_id,
            connectionId: t.connection_id,
            durationMs,
            usedCursor: false,
            filtersCount: input.filters.length + (reqParamId ? 1 : 0) + (fromParsed || toParsed ? 1 : 0),
            ok: true
          });

          const cachedPayload = {
            meta,
            unitGuard: { triggered: false, column: unitDimCol },
            kpi: cachedKpi,
            series: cachedSeries,
            groups: [],
            zeroDataEntities: [],
            comparison: cachedComparison,
            cacheSource: "rollup_cache",
            rollupRefreshedAt: cacheHit.refreshedAt,
            durationMs,
            generatedAt: new Date().toISOString()
          };
          if (analyticsQueryCache.size > 100) analyticsQueryCache.clear();
          analyticsQueryCache.set(cacheSig, {
            payload: cachedPayload,
            expiresAt: Date.now() + ANALYTICS_QUERY_CACHE_TTL_MS
          });
          return res.json(cachedPayload);
        }
      } catch (cacheErr) {
        logger.warn("Analytics rollup lookup failed, falling back to live query", {
          tableId: t.table_id,
          message: cacheErr.message
        });
      }
    }

    try {
      const kpiSelect = [
        `${aggExpr} AS value`,
        "COUNT(*) AS rowCount",
        qValCol ? `MIN(${qValCol}) AS minVal` : "NULL AS minVal",
        qValCol ? `MAX(${qValCol}) AS maxVal` : "NULL AS maxVal",
        qValCol ? `AVG(${qValCol}) AS avgVal` : "NULL AS avgVal",
        `${violInfo.sql} AS violationCount`
      ];

      const [kpiRows] = await runCancelableQuery(
        connRow,
        `SELECT ${kpiSelect.join(", ")} FROM ${qSchema}.${qTable}${whereSql}`,
        [...violInfo.params, ...allParams],
        { timeout: QUERY_TIMEOUT_MS, res }
      );
      const kr = kpiRows[0] || {};
      const rowCount = Number(kr.rowCount || 0);
      const violationCount = Number(kr.violationCount || 0);
      const kpi = {
        value: kr.value !== null && kr.value !== undefined ? Number(kr.value) : null,
        rowCount,
        min: kr.minVal !== null && kr.minVal !== undefined ? Number(kr.minVal) : null,
        max: kr.maxVal !== null && kr.maxVal !== undefined ? Number(kr.maxVal) : null,
        avg: kr.avgVal !== null && kr.avgVal !== undefined ? Number(kr.avgVal) : null,
        violationCount,
        violationRatePct: rowCount > 0 && activeParameter && (activeParameter.minParam !== null || activeParameter.maxParam !== null)
          ? Number(((violationCount / rowCount) * 100).toFixed(1))
          : 0
      };

      let series = [];
      if (timeCol) {
        const qTimeCol = quoteId(timeCol.COLUMN_NAME);
        const bucketExpr = buildBucketExpr(qTimeCol, input.granularity);
        const notNullClause = `${qTimeCol} IS NOT NULL`;
        const tsWhereClauses = [...allClauses, notNullClause];
        const tsWhereSql = ` WHERE ${tsWhereClauses.join(" AND ")}`;
        const [sRows] = await runCancelableQuery(
          connRow,
          `SELECT ${bucketExpr} AS bucket,
                  ${aggExpr} AS value,
                  COUNT(*) AS count,
                  ${violInfo.sql} AS violationCount
           FROM ${qSchema}.${qTable}${tsWhereSql}
           GROUP BY bucket
           ORDER BY bucket ASC
           LIMIT 500`,
          [...violInfo.params, ...allParams],
          { timeout: QUERY_TIMEOUT_MS, res }
        );
        series = sRows.map(r => ({
          bucket: String(r.bucket),
          value: r.value !== null && r.value !== undefined ? Number(Number(r.value).toFixed(3)) : null,
          count: Number(r.count || 0),
          violationCount: Number(r.violationCount || 0)
        }));
      }

      let groups = [];
      let zeroDataEntities = [];
      if (groupCol) {
        const qGroupCol = quoteId(groupCol.COLUMN_NAME);
        const groupWhereClauses = [...allClauses, `${qGroupCol} IS NOT NULL`];
        const groupWhereSql = ` WHERE ${groupWhereClauses.join(" AND ")}`;
        const [gRows] = await runCancelableQuery(
          connRow,
          `SELECT CAST(${qGroupCol} AS CHAR) AS groupKey,
                  ${aggExpr} AS value,
                  COUNT(*) AS count,
                  ${violInfo.sql} AS violationCount
           FROM ${qSchema}.${qTable}${groupWhereSql}
           GROUP BY ${qGroupCol}
           ORDER BY value DESC
           LIMIT 500`,
          [...violInfo.params, ...allParams],
          { timeout: QUERY_TIMEOUT_MS, res }
        );

        const labelByKey = new Map();
        const fkRel = outgoing.find(r => r.sourceColumn === groupCol.COLUMN_NAME);
        const hasFilterOnGroupCol = input.filters.some(f => f.column === groupCol.COLUMN_NAME);

        if (
          fkRel &&
          !isTableDeniedForUser(fkRel.targetSchema, fkRel.targetTable, req.user, config.sensitiveDenyTables)
        ) {
          try {
            const pCols = await getTableColumns(connRow, fkRel.targetSchema, fkRel.targetTable);
            const pMask = getMaskedColumnMap(pCols, req.user, config.piiMaskingEnabled);
            const pLabelCol = pickLabelColumn(pCols, fkRel.targetColumn, pMask);
            const [pRows] = await runCancelableQuery(
              connRow,
              `SELECT CAST(${quoteId(fkRel.targetColumn)} AS CHAR) AS entityId,
                      ${pLabelCol ? `CAST(${quoteId(pLabelCol)} AS CHAR)` : "NULL"} AS entityLabel
               FROM ${quoteId(fkRel.targetSchema)}.${quoteId(fkRel.targetTable)}
               ORDER BY ${quoteId(fkRel.targetColumn)}
               LIMIT 500`,
              [],
              { timeout: SCAN_TIMEOUT_MS, res }
            );
            const presentKeys = new Set(gRows.map(gr => String(gr.groupKey)));
            for (const pr of pRows) {
              const idStr = String(pr.entityId);
              const lbl = pr.entityLabel ? String(pr.entityLabel) : idStr;
              labelByKey.set(idStr, lbl);
              if (input.includeZeroEntities && !hasFilterOnGroupCol && !presentKeys.has(idStr)) {
                zeroDataEntities.push({ id: idStr, label: lbl });
              }
            }
          } catch (err) {
            if (err.code === "QUERY_ABORTED") return;
          }
        }

        groups = gRows.slice(0, 50).map(r => {
          const keyStr = String(r.groupKey);
          return {
            key: keyStr,
            label: labelByKey.get(keyStr) || keyStr,
            value: r.value !== null && r.value !== undefined ? Number(Number(r.value).toFixed(3)) : null,
            count: Number(r.count || 0),
            violationCount: Number(r.violationCount || 0)
          };
        });
      }

      let comparison = null;
      if (input.comparePrevious && timeCol) {
        if (fromParsed && toParsed) {
          const spanMs = Math.max(1000, toParsed.ms - fromParsed.ms);
          const prevToMs = fromParsed.ms - 1000;
          const prevFromMs = prevToMs - spanMs;
          const prevFromSql = formatUtcMsToSql(prevFromMs, isDateOnlyCol);
          const prevToSql = formatUtcMsToSql(prevToMs, isDateOnlyCol);
          const qTimeCol = quoteId(timeCol.COLUMN_NAME);
          const prevClauses = [...baseClauses, `${qTimeCol} >= ?`, `${qTimeCol} <= ?`];
          const prevParams = [...baseParams, prevFromSql, prevToSql];
          const [pKpiRows] = await runCancelableQuery(
            connRow,
            `SELECT ${aggExpr} AS value, COUNT(*) AS rowCount
             FROM ${qSchema}.${qTable}
             WHERE ${prevClauses.join(" AND ")}`,
            prevParams,
            { timeout: SCAN_TIMEOUT_MS, res }
          );
          const prevVal = pKpiRows[0]?.value !== null && pKpiRows[0]?.value !== undefined
            ? Number(pKpiRows[0].value)
            : null;
          const curVal = kpi.value;
          const deltaAbs = curVal !== null && prevVal !== null ? Number((curVal - prevVal).toFixed(3)) : null;
          const deltaPct = curVal !== null && prevVal !== null && prevVal !== 0
            ? Number((((curVal - prevVal) / Math.abs(prevVal)) * 100).toFixed(1))
            : null;
          comparison = {
            mode: "previous_window",
            currentLabel: `${fromParsed.sqlDate} .. ${toParsed.sqlDate}`,
            previousLabel: `${formatUtcMsToSql(prevFromMs, true)} .. ${formatUtcMsToSql(prevToMs, true)}`,
            currentValue: curVal,
            previousValue: prevVal,
            currentCount: rowCount,
            previousCount: Number(pKpiRows[0]?.rowCount || 0),
            deltaAbs,
            deltaPct
          };
        } else if (series.length >= 2) {
          const prevBucket = series[series.length - 2];
          const curBucket = series[series.length - 1];
          const curVal = curBucket.value;
          const prevVal = prevBucket.value;
          const deltaAbs = curVal !== null && prevVal !== null ? Number((curVal - prevVal).toFixed(3)) : null;
          const deltaPct = curVal !== null && prevVal !== null && prevVal !== 0
            ? Number((((curVal - prevVal) / Math.abs(prevVal)) * 100).toFixed(1))
            : null;
          comparison = {
            mode: "latest_buckets",
            currentLabel: curBucket.bucket,
            previousLabel: prevBucket.bucket,
            currentValue: curVal,
            previousValue: prevVal,
            currentCount: curBucket.count,
            previousCount: prevBucket.count,
            deltaAbs,
            deltaPct
          };
        }
      }

      const durationMs = Number((process.hrtime.bigint() - started) / 1000000n);
      recordQueryMetric({
        reqId: req.id,
        endpoint: "analytics_query",
        tableId: t.table_id,
        connectionId: t.connection_id,
        durationMs,
        usedCursor: false,
        filtersCount: input.filters.length + (reqParamId ? 1 : 0) + (fromParsed || toParsed ? 1 : 0),
        ok: true
      });

      const payload = {
        meta,
        unitGuard: { triggered: false, column: unitDimCol },
        kpi,
        series,
        groups,
        zeroDataEntities,
        comparison,
        cacheSource: "live_source",
        durationMs,
        generatedAt: new Date().toISOString()
      };

      if (analyticsQueryCache.size > 100) analyticsQueryCache.clear();
      analyticsQueryCache.set(cacheSig, { payload, expiresAt: Date.now() + ANALYTICS_QUERY_CACHE_TTL_MS });

      if (
        !groupCol &&
        input.filters.length === 0 &&
        (input.granularity === "hour" || input.granularity === "day") &&
        timeCol &&
        valueCol
      ) {
        getEstimatedTableRows(connRow, t.schema_name, t.table_name)
          .then(est => {
            if (est && typeof est.count === "number" && est.count >= config.rollupAutoThresholdRows) {
              return refreshTableRollup({
                tableId: t.table_id,
                granularity: input.granularity,
                valueColumn: valueCol.COLUMN_NAME,
                parameterColumn: unitDimCol || "",
                parameterId: activeParameter?.id || reqParamId || ""
              });
            }
          })
          .catch(() => {});
      }

      res.json(payload);
    } catch (err) {
      if (err.code === "QUERY_ABORTED") return;
      recordQueryMetric({
        reqId: req.id,
        endpoint: "analytics_query",
        tableId: t.table_id,
        connectionId: t.connection_id,
        durationMs: Number((process.hrtime.bigint() - started) / 1000000n),
        usedCursor: false,
        filtersCount: input.filters.length,
        ok: false,
        errorCode: err.code || "ANALYTICS_QUERY_ERROR"
      });
      if (err.code === "PROTOCOL_SEQUENCE_TIMEOUT") {
        return res.status(504).json({
          error: "Query analitik melebihi batas waktu eksekusi. Perkecil rentang tanggal atau filter data.",
          code: err.code
        });
      }
      if (err.code === "ER_TABLEACCESS_DENIED_ERROR" || err.code === "ER_DBACCESS_DENIED_ERROR") {
        return res.status(403).json({
          error: "Akun MySQL sumber tidak memiliki izin membaca tabel ini.",
          code: err.code
        });
      }
      logger.error("Analytics query error", {
        reqId: req.id,
        tableId: t.table_id,
        code: err.code,
        message: err.message
      });
      return res.status(500).json({
        error: "Gagal menjalankan agregasi analitik pada server sumber.",
        code: err.code || "ANALYTICS_QUERY_ERROR"
      });
    }
  }));

  const telemetrySchema = z.object({
    eventName: z.string().trim().min(1).max(64),
    target: z.string().trim().max(160).optional().default(""),
    meta: z.record(z.string().max(64), z.union([z.string().max(160), z.number(), z.boolean(), z.null()])).optional()
  });

  router.post("/telemetry/event", asyncRoute(async (req, res) => {
    const parsed = telemetrySchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || "Event telemetri tidak valid." });
    }
    const { eventName, target, meta } = parsed.data;
    if (!TELEMETRY_EVENTS.has(eventName)) {
      return res.status(400).json({ error: `eventName '${eventName}' tidak dikenali.` });
    }

    let safeMetaJson = null;
    if (meta && typeof meta === "object") {
      const cleaned = {};
      for (const [k, v] of Object.entries(meta)) {
        if (/(sql|password|secret|email|phone|token|nik|alamat)/i.test(k)) continue;
        cleaned[k] = v;
      }
      const serialized = JSON.stringify(cleaned);
      if (serialized.length <= 1024) {
        safeMetaJson = serialized;
      }
    }

    await pool.execute(
      `INSERT INTO ui_events (user_id, event_name, target, meta_json)
       VALUES (?, ?, ?, ?)`,
      [req.user.id, eventName, target || "", safeMetaJson]
    );

    res.json({ ok: true });
  }));

  router.get("/observability/metrics", adminRequired, asyncRoute(async (req, res) => {
    res.set("Cache-Control", "no-store");
    const runtime = getObservabilitySnapshot();

    const [eventRows] = await pool.query(
      `SELECT event_name AS eventName,
              COUNT(*) AS totalCount,
              COUNT(DISTINCT user_id) AS uniqueUsers
       FROM ui_events
       WHERE created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)
       GROUP BY event_name
       ORDER BY totalCount DESC`
    );

    const [actionRows] = await pool.query(
      `SELECT action, COUNT(*) AS totalCount
       FROM activity_logs
       WHERE created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)
       GROUP BY action
       ORDER BY totalCount DESC
       LIMIT 20`
    );

    const [[sqRow]] = await pool.query(
      `SELECT COUNT(*) AS totalSavedQueries FROM saved_queries`
    );
    const [[ackRow]] = await pool.query(
      `SELECT COUNT(*) AS activeAckNotes FROM alarm_acknowledgments WHERE note != '' AND acknowledged_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)`
    );
    const rollupCache = await getRollupCacheStatus(null);
    const dataQuality = getDataQualityStatus();

    res.json({
      runtime,
      usage7d: {
        events: eventRows.map(r => ({
          eventName: r.eventName,
          totalCount: Number(r.totalCount || 0),
          uniqueUsers: Number(r.uniqueUsers || 0)
        })),
        activityActions: actionRows.map(r => ({
          action: r.action,
          totalCount: Number(r.totalCount || 0)
        })),
        savedQueriesCount: Number(sqRow?.totalSavedQueries || 0),
        activeAckNotesCount: Number(ackRow?.activeAckNotes || 0)
      },
      dataQuality,
      rollupCache,
      generatedAt: new Date().toISOString()
    });
  }));

  // Fase 3: Automated Read-Only Data Quality Monitor Endpoints
  router.get("/data-quality/summary", asyncRoute(async (req, res) => {
    res.set("Cache-Control", "no-store");
    const wantRefresh = req.query.refresh === "1";
    const status = getDataQualityStatus();
    if (wantRefresh) {
      const nowMs = Date.now();
      if (!status.lastScanFinishedAt || nowMs - lastDqManualRefreshMs >= DQ_MANUAL_REFRESH_COOLDOWN_MS) {
        lastDqManualRefreshMs = nowMs;
        await runDataQualityScan();
      }
    }
    const summaryPayload = await getDataQualitySummaryForUser(req.user);
    res.json(summaryPayload);
  }));

  router.post("/data-quality/scan", adminRequired, ...mutationLimiters, asyncRoute(async (req, res) => {
    const scanRes = await runDataQualityScan();
    logActivity({
      userId: req.user.id,
      action: "DATA_QUALITY_SCAN",
      details: {
        scannedTables: scanRes.scannedTables,
        findingsCount: scanRes.findingsCount
      },
      ip: req.ip
    });
    const summaryPayload = await getDataQualitySummaryForUser(req.user);
    res.json({ ok: true, scanResult: scanRes, ...summaryPayload });
  }));

  // Fase 3: Admin Materialized Rollup Cache Endpoints
  router.get("/analytics/rollup/status", adminRequired, asyncRoute(async (req, res) => {
    res.set("Cache-Control", "no-store");
    const status = await getRollupCacheStatus(null);
    res.json(status);
  }));

  const rollupRefreshSchema = z.object({
    tableId: z.coerce.number().int().positive(),
    granularity: z.enum(["day", "hour", "both"]).optional().default("both"),
    valueColumn: z.string().trim().min(1).max(128).nullable().optional(),
    parameterColumn: z.string().trim().min(1).max(128).nullable().optional(),
    parameterId: z.union([z.string(), z.number(), z.null()]).optional()
  });

  router.post("/analytics/rollup/refresh", adminRequired, ...mutationLimiters, asyncRoute(async (req, res) => {
    const parsed = rollupRefreshSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || "Payload refresh rollup tidak valid." });
    }
    try {
      const result = await refreshTableRollup({
        ...parsed.data,
        user: req.user
      });
      analyticsQueryCache.clear();
      logActivity({
        userId: req.user.id,
        action: "REFRESH_ANALYTICS_ROLLUP",
        details: {
          tableId: result.tableId,
          schemaName: result.schemaName,
          tableName: result.tableName,
          bucketsWritten: result.bucketsWritten,
          granularities: result.granularitiesRefreshed
        },
        ip: req.ip
      });
      res.json(result);
    } catch (err) {
      if (err.status) {
        return res.status(err.status).json({ error: err.message });
      }
      throw err;
    }
  }));

  return router;
}

module.exports = { createAnalyticsRouter };
