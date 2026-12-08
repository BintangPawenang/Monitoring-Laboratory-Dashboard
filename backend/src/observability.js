const config = require("./config");
const logger = require("./logger");

const MAX_DURATION_SAMPLES = 500;
const MAX_RECENT_SLOW = 20;
const MAX_SENSITIVE_VIEW_KEYS = 2000;

const durationSamples = [];
const recentSlowQueries = [];
const errorBreakdown = new Map();
const sensitiveViewCache = new Map();

let totalQueries = 0;
let slowQueryCount = 0;
let queryErrorCount = 0;
let exportCount = 0;
let exportTruncatedCount = 0;

function recordQueryMetric({
  reqId = null,
  endpoint = "",
  tableId = null,
  connectionId = null,
  durationMs = 0,
  usedCursor = false,
  filtersCount = 0,
  ok = true,
  errorCode = null
} = {}) {
  const dur = Math.max(0, Math.round(Number(durationMs) || 0));
  totalQueries += 1;

  durationSamples.push(dur);
  if (durationSamples.length > MAX_DURATION_SAMPLES) {
    durationSamples.shift();
  }

  if (!ok) {
    queryErrorCount += 1;
    const codeKey = String(errorCode || "UNKNOWN");
    errorBreakdown.set(codeKey, (errorBreakdown.get(codeKey) || 0) + 1);
  }

  if (dur >= config.slowQueryMs) {
    slowQueryCount += 1;
    const item = {
      ts: new Date().toISOString(),
      endpoint,
      tableId: tableId ? Number(tableId) : null,
      connectionId: connectionId ? Number(connectionId) : null,
      durationMs: dur,
      usedCursor: Boolean(usedCursor),
      filtersCount: Number(filtersCount || 0)
    };
    recentSlowQueries.unshift(item);
    if (recentSlowQueries.length > MAX_RECENT_SLOW) {
      recentSlowQueries.pop();
    }
    logger.warn("slow_query", {
      reqId,
      ...item
    });
  }
}

function recordExportMetric({ truncated = false } = {}) {
  exportCount += 1;
  if (truncated) {
    exportTruncatedCount += 1;
  }
}

function percentile(sortedNums, p) {
  if (!sortedNums.length) return 0;
  const idx = Math.min(
    sortedNums.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedNums.length) - 1)
  );
  return sortedNums[idx];
}

function getObservabilitySnapshot() {
  const sorted = [...durationSamples].sort((a, b) => a - b);
  return {
    totalQueries,
    sampleSize: sorted.length,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    maxMs: sorted.length ? sorted[sorted.length - 1] : 0,
    slowQueryCount,
    slowQueryThresholdMs: config.slowQueryMs,
    queryErrorCount,
    errorBreakdown: Object.fromEntries(errorBreakdown.entries()),
    exportCount,
    exportTruncatedCount,
    recentSlowQueries: [...recentSlowQueries]
  };
}

function shouldLogSensitiveTableView(userId, tableId, windowMs = 300000) {
  if (!userId || !tableId) return false;
  const now = Date.now();
  if (sensitiveViewCache.size > MAX_SENSITIVE_VIEW_KEYS) {
    for (const [k, exp] of sensitiveViewCache.entries()) {
      if (exp <= now) sensitiveViewCache.delete(k);
    }
    if (sensitiveViewCache.size > MAX_SENSITIVE_VIEW_KEYS) {
      sensitiveViewCache.clear();
    }
  }
  const key = `${userId}:${tableId}`;
  const exp = sensitiveViewCache.get(key) || 0;
  if (exp > now) return false;
  sensitiveViewCache.set(key, now + Math.max(1000, windowMs));
  return true;
}

function resetObservabilityForTest() {
  durationSamples.length = 0;
  recentSlowQueries.length = 0;
  errorBreakdown.clear();
  sensitiveViewCache.clear();
  totalQueries = 0;
  slowQueryCount = 0;
  queryErrorCount = 0;
  exportCount = 0;
  exportTruncatedCount = 0;
}

module.exports = {
  recordQueryMetric,
  recordExportMetric,
  getObservabilitySnapshot,
  shouldLogSensitiveTableView,
  resetObservabilityForTest
};
