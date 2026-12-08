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

const PASS_KEYWORDS = new Set([
  "lolos",
  "pass",
  "passed",
  "ok",
  "normal",
  "baik",
  "online",
  "aktif",
  "dalam batas toleransi"
]);
const NUMERIC_DATA_TYPES = new Set([
  "int",
  "tinyint",
  "smallint",
  "mediumint",
  "bigint",
  "decimal",
  "numeric",
  "float",
  "double"
]);
const UNIT_DIMENSION_CANDIDATES = ["satuan", "parameter", "id_parameter", "id_alat"];
const ID_OR_YEAR_COL_RE = /^(id_|.*_id$|tahun_|year)/i;
const MEASURE_COL_RE = /(nilai|hasil|suhu|kelembap|tekanan|cahaya|kualitas|rata|avg|min|max|value|amount|total|score|rate)/i;
const VALID_SEARCH_MODES = new Set(["contains", "prefix", "exact"]);
const VALID_FILTER_OPS = new Set([
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "between",
  "contains",
  "prefix",
  "is_null",
  "not_null"
]);

export const FILTER_OPERATORS_BY_TYPE = {
  numeric: [
    { value: "eq", label: "=" },
    { value: "neq", label: "!=" },
    { value: "gt", label: ">" },
    { value: "gte", label: ">=" },
    { value: "lt", label: "<" },
    { value: "lte", label: "<=" },
    { value: "between", label: "Di antara" },
    { value: "is_null", label: "Kosong (NULL)" },
    { value: "not_null", label: "Terisi (NOT NULL)" }
  ],
  datetime: [
    { value: "between", label: "Rentang waktu" },
    { value: "gte", label: "Mulai (>=)" },
    { value: "lte", label: "Sampai (<=)" },
    { value: "gt", label: "Setelah (>)" },
    { value: "lt", label: "Sebelum (<)" },
    { value: "eq", label: "Persis (=)" },
    { value: "is_null", label: "Kosong (NULL)" },
    { value: "not_null", label: "Terisi (NOT NULL)" }
  ],
  date: [
    { value: "between", label: "Rentang tanggal" },
    { value: "gte", label: "Mulai (>=)" },
    { value: "lte", label: "Sampai (<=)" },
    { value: "gt", label: "Setelah (>)" },
    { value: "lt", label: "Sebelum (<)" },
    { value: "eq", label: "Persis (=)" },
    { value: "is_null", label: "Kosong (NULL)" },
    { value: "not_null", label: "Terisi (NOT NULL)" }
  ],
  text: [
    { value: "contains", label: "Mengandung" },
    { value: "prefix", label: "Awalan" },
    { value: "eq", label: "Persis (=)" },
    { value: "neq", label: "Tidak sama (!=)" },
    { value: "is_null", label: "Kosong (NULL)" },
    { value: "not_null", label: "Terisi (NOT NULL)" }
  ]
};

export function formatRelativeDuration(ageSeconds) {
  if (typeof ageSeconds !== "number" || !Number.isFinite(ageSeconds)) return "-";
  const sec = Math.max(0, Math.floor(ageSeconds));
  if (sec < 60) return `${sec} dtk`;
  const mins = Math.floor(sec / 60);
  if (mins < 60) return `${mins} menit`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} jam`;
  const days = Math.floor(hours / 24);
  return `${days} hari`;
}

export function getColumnFilterKind(colMeta) {
  const dt = String(colMeta?.DATA_TYPE || "").toLowerCase();
  if (dt === "datetime" || dt === "timestamp") return "datetime";
  if (dt === "date") return "date";
  if (NUMERIC_DATA_TYPES.has(dt)) return "numeric";
  return "text";
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function toLocalYmd(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function toLocalYmdHms(d) {
  return `${toLocalYmd(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function buildDatePresetRange(preset, kind = "datetime", now = new Date()) {
  const end = new Date(now.getTime());
  if (preset === "today") {
    const startDate = toLocalYmd(end);
    return kind === "date"
      ? { value: startDate, valueTo: startDate }
      : { value: `${startDate} 00:00:00`, valueTo: `${startDate} 23:59:59` };
  }
  if (preset === "24h") {
    const start = new Date(end.getTime() - 24 * 60 * 60 * 1000);
    return kind === "date"
      ? { value: toLocalYmd(start), valueTo: toLocalYmd(end) }
      : { value: toLocalYmdHms(start), valueTo: toLocalYmdHms(end) };
  }
  const start = new Date(end.getTime() - 6 * 24 * 60 * 60 * 1000);
  const startYmd = toLocalYmd(start);
  const endYmd = toLocalYmd(end);
  return kind === "date"
    ? { value: startYmd, valueTo: endYmd }
    : { value: `${startYmd} 00:00:00`, valueTo: `${endYmd} 23:59:59` };
}

export function sanitizeFilters(rawFilters) {
  if (!Array.isArray(rawFilters)) return [];
  const out = [];
  for (const item of rawFilters) {
    if (out.length >= 8) break;
    const column = typeof item?.column === "string" ? item.column.trim().slice(0, 128) : "";
    const op = typeof item?.op === "string" ? item.op.trim() : "";
    if (!column || !VALID_FILTER_OPS.has(op)) continue;
    if (op === "is_null" || op === "not_null") {
      out.push({ column, op });
      continue;
    }
    const value = item?.value !== undefined && item?.value !== null ? String(item.value).trim().slice(0, 200) : "";
    if (!value) continue;
    if (op === "between") {
      const valueTo = item?.valueTo !== undefined && item?.valueTo !== null ? String(item.valueTo).trim().slice(0, 200) : "";
      if (!valueTo) continue;
      out.push({ column, op, value, valueTo });
    } else {
      out.push({ column, op, value });
    }
  }
  return out;
}

export function parseSortSpecs(rawSort, fallbackSortBy = "", fallbackSortDir = "desc") {
  const specs = [];
  const seen = new Set();
  if (typeof rawSort === "string" && rawSort.trim()) {
    for (const token of rawSort.split(",")) {
      if (specs.length >= 3) break;
      const trimmed = token.trim();
      if (!trimmed) continue;
      const lastColon = trimmed.lastIndexOf(":");
      const col = lastColon > 0 ? trimmed.slice(0, lastColon).trim() : trimmed;
      const rawDir = lastColon > 0 ? trimmed.slice(lastColon + 1).trim().toLowerCase() : "desc";
      if (!col || seen.has(col)) continue;
      seen.add(col);
      specs.push({ column: col, dir: rawDir === "asc" ? "asc" : "desc" });
    }
  }
  if (specs.length === 0 && fallbackSortBy) {
    specs.push({
      column: fallbackSortBy,
      dir: fallbackSortDir === "asc" ? "asc" : "desc"
    });
  }
  return specs;
}

export function serializeSortSpecs(sortSpecs = []) {
  return (sortSpecs || [])
    .slice(0, 3)
    .filter(s => s?.column)
    .map(s => `${s.column}:${s.dir === "asc" ? "asc" : "desc"}`)
    .join(",");
}

export function formatAgeSeconds(ageSeconds) {
  if (typeof ageSeconds !== "number" || !Number.isFinite(ageSeconds)) return null;
  if (ageSeconds <= 5 * 60) return null;
  const mins = Math.floor(ageSeconds / 60);
  if (mins < 60) return `${mins} menit`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} jam`;
  const days = Math.floor(hours / 24);
  return `${days} hari`;
}

export function escapeCsvCell(val) {
  let str = val === null || val === undefined ? "" : String(val);
  if (/^[\s]*[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

export function formatCellValue(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

export function getSemanticStatus(formatted) {
  if (!formatted) return null;
  const lower = formatted.trim().toLowerCase();
  if (FAIL_KEYWORDS.has(lower)) return "fail";
  if (PASS_KEYWORDS.has(lower)) return "pass";
  return null;
}

export function buildTableSchemaSig(tableId, tableName, cols) {
  const colNames = (cols || []).map(c => c.COLUMN_NAME).join("|");
  return `${tableId ?? ""}:${tableName || ""}:${colNames}`;
}

export function computeActivityPollMs(pollIntervalMs) {
  const ms = Number(pollIntervalMs);
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.max(9000, ms);
}

export function validateActivityDateRange(fromDate, toDate) {
  if (fromDate && toDate && fromDate > toDate) {
    return "Tanggal mulai (Dari) tidak boleh lebih besar dari tanggal akhir (Sampai).";
  }
  return "";
}

export function parseWorkspaceUrl(
  search,
  allowedTabs = ["overview", "databases", "connections"],
  limitOptions = [25, 50, 100]
) {
  const params = new URLSearchParams(search || "");
  const reqTab = params.get("tab") || "overview";
  const tab = allowedTabs.includes(reqTab) ? reqTab : "overview";
  const dbIdRaw = Number(params.get("db"));
  const tableIdRaw = Number(params.get("table"));
  const pageRaw = Number(params.get("page"));
  const limitRaw = Number(params.get("limit"));
  const rawMode = String(params.get("searchMode") || "contains").toLowerCase();

  let filters = [];
  const rawFilters = params.get("filters");
  if (rawFilters) {
    try {
      filters = sanitizeFilters(JSON.parse(rawFilters));
    } catch {
      filters = [];
    }
  }

  const fallbackSortBy = params.get("sortBy") || "";
  const fallbackSortDir = params.get("sortDir") === "asc" ? "asc" : "desc";
  const rawSort = params.get("sort") || "";
  const sortSpecs = parseSortSpecs(rawSort, fallbackSortBy, fallbackSortDir);
  const sortBy = sortSpecs[0]?.column || fallbackSortBy;
  const sortDir = sortSpecs[0]?.dir || fallbackSortDir;

  return {
    tab,
    dbId: Number.isInteger(dbIdRaw) && dbIdRaw > 0 ? dbIdRaw : 0,
    tableId: Number.isInteger(tableIdRaw) && tableIdRaw > 0 ? tableIdRaw : 0,
    page: Number.isInteger(pageRaw) && pageRaw > 0 ? pageRaw : 1,
    limit: limitOptions.includes(limitRaw) ? limitRaw : 50,
    search: params.get("search") || "",
    searchColumn: params.get("searchColumn") || "",
    searchMode: VALID_SEARCH_MODES.has(rawMode) ? rawMode : "contains",
    sortBy,
    sortDir,
    filters,
    sortSpecs
  };
}

export function buildWorkspaceUrl(pathname, state) {
  const {
    tab,
    selectedDb,
    selectedTable,
    page,
    limit,
    appliedTableSearch,
    searchColumn,
    searchMode,
    sortBy,
    sortDir,
    filters = [],
    sortSpecs = []
  } = state;

  const params = new URLSearchParams();
  if (tab && tab !== "overview") params.set("tab", tab);
  if (tab === "databases" && selectedDb) params.set("db", String(selectedDb.id));
  if (tab === "databases" && selectedTable) {
    params.set("table", String(selectedTable.id));
    if (page > 1) params.set("page", String(page));
    if (limit !== 50) params.set("limit", String(limit));
    if (appliedTableSearch) params.set("search", appliedTableSearch);
    if (searchColumn) params.set("searchColumn", searchColumn);
    if (searchMode && searchMode !== "contains") params.set("searchMode", searchMode);
    const cleanFilters = sanitizeFilters(filters);
    if (cleanFilters.length > 0) {
      params.set("filters", JSON.stringify(cleanFilters));
    }
    const cleanSortSpecs = (sortSpecs || []).slice(0, 3).filter(s => s?.column);
    if (cleanSortSpecs.length > 1) {
      params.set("sort", serializeSortSpecs(cleanSortSpecs));
    } else if (cleanSortSpecs.length === 1) {
      params.set("sortBy", cleanSortSpecs[0].column);
      params.set("sortDir", cleanSortSpecs[0].dir === "asc" ? "asc" : "desc");
    } else if (sortBy) {
      params.set("sortBy", sortBy);
      params.set("sortDir", sortDir);
    } else if (sortDir !== "desc") {
      params.set("sortDir", sortDir);
    }
  }

  const navSig = `${tab}|${tab === "databases" && selectedDb ? selectedDb.id : ""}|${
    tab === "databases" && selectedTable ? selectedTable.id : ""
  }`;
  const qs = params.toString();
  const url = qs ? `${pathname || "/"}?${qs}` : (pathname || "/");
  return { url, navSig };
}

export function rankNumericMetricColumns(cols = [], maskedColumns = []) {
  const maskedSet = new Set(maskedColumns || []);
  const numeric = (cols || []).filter(
    c =>
      NUMERIC_DATA_TYPES.has(String(c?.DATA_TYPE || "").toLowerCase()) &&
      !maskedSet.has(c?.COLUMN_NAME)
  );
  const scored = numeric.map(c => {
    const name = String(c.COLUMN_NAME || "");
    const isKey = c.COLUMN_KEY === "PRI" || c.COLUMN_KEY === "MUL";
    const isIdOrYear = isKey || ID_OR_YEAR_COL_RE.test(name);
    const isMeasure = MEASURE_COL_RE.test(name);
    const score = isIdOrYear ? (c.COLUMN_KEY === "PRI" ? 0 : 1) : isMeasure ? 4 : 3;
    return { col: c, score };
  });
  scored.sort((a, b) => b.score - a.score);
  const ordered = scored.map(x => x.col);
  const bestMeasurement = scored.find(x => x.score >= 3)?.col?.COLUMN_NAME || null;
  return {
    columns: ordered,
    defaultColumn: bestMeasurement,
    hasMeasurementColumns: Boolean(bestMeasurement)
  };
}

export function detectMixedUnitsInRows(rows = [], cols = []) {
  if (!rows?.length || !cols?.length) {
    return { column: null, distinctCount: 0, mixed: false, unitValue: null, samples: [] };
  }
  let dimCol = null;
  for (const candidate of UNIT_DIMENSION_CANDIDATES) {
    const found = cols.find(c => String(c?.COLUMN_NAME || "").toLowerCase() === candidate);
    if (found) {
      dimCol = found.COLUMN_NAME;
      break;
    }
  }
  if (!dimCol) {
    return { column: null, distinctCount: 0, mixed: false, unitValue: null, samples: [] };
  }
  const distinct = new Set();
  for (const r of rows) {
    const v = r?.[dimCol];
    if (v !== null && v !== undefined && String(v).trim() !== "") {
      distinct.add(String(v));
    }
  }
  const list = Array.from(distinct);
  return {
    column: dimCol,
    distinctCount: list.length,
    mixed: list.length > 1,
    unitValue: list.length === 1 ? list[0] : null,
    samples: list.slice(0, 3)
  };
}

export function formatMetricNumber(val) {
  if (val === null || val === undefined || val === "") return "-";
  const num = Number(val);
  if (!Number.isFinite(num)) return "-";
  return Number.isInteger(num) ? String(num) : num.toFixed(2).replace(/\.?0+$/, "");
}

export function formatLocalTzLabel(date = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat("id-ID", { timeZoneName: "short" }).formatToParts(date);
    const tz = parts.find(p => p.type === "timeZoneName")?.value;
    if (tz) return tz;
  } catch {}
  const off = -date.getTimezoneOffset();
  if (off === 0) return "UTC";
  const sign = off > 0 ? "+" : "-";
  const h = Math.floor(Math.abs(off) / 60);
  const m = Math.abs(off) % 60;
  return m ? `UTC${sign}${h}:${String(m).padStart(2, "0")}` : `UTC${sign}${h}`;
}

export function getAllowedWorkspaceTabs(user) {
  const tabs = ["overview", "analytics", "databases", "connections"];
  if (user?.role === "admin" || user?.can_run_sql) {
    tabs.push("querylab");
  }
  if (user?.role === "admin") {
    tabs.push("users", "activity");
  }
  return tabs;
}

export function formatDeltaBadge(deltaAbs, deltaPct, unit = "") {
  if (deltaAbs === null || deltaAbs === undefined || !Number.isFinite(Number(deltaAbs))) {
    return null;
  }
  const absNum = Number(deltaAbs);
  const direction = absNum > 0 ? "up" : absNum < 0 ? "down" : "flat";
  const sign = absNum > 0 ? "+" : "";
  const absText = `${sign}${formatMetricNumber(absNum)}${unit ? ` ${unit}` : ""}`;
  let pctText = "";
  if (deltaPct !== null && deltaPct !== undefined && Number.isFinite(Number(deltaPct))) {
    const pctNum = Number(deltaPct);
    const pctSign = pctNum > 0 ? "+" : "";
    pctText = ` (${pctSign}${pctNum.toFixed(1).replace(/\.0$/, "")}%)`;
  }
  return {
    direction,
    text: `${absText}${pctText}`,
    absText,
    pctText
  };
}

export function computeChartDomain(values = [], minThreshold = null, maxThreshold = null) {
  const nums = (values || [])
    .map(v => Number(v))
    .filter(v => Number.isFinite(v));
  if (minThreshold !== null && minThreshold !== undefined && Number.isFinite(Number(minThreshold))) {
    nums.push(Number(minThreshold));
  }
  if (maxThreshold !== null && maxThreshold !== undefined && Number.isFinite(Number(maxThreshold))) {
    nums.push(Number(maxThreshold));
  }
  if (!nums.length) {
    return { min: 0, max: 1 };
  }
  let lo = Math.min(...nums);
  let hi = Math.max(...nums);
  if (lo === hi) {
    const pad = lo === 0 ? 1 : Math.abs(lo) * 0.1;
    lo -= pad;
    hi += pad;
  } else {
    const pad = (hi - lo) * 0.08;
    lo -= pad;
    hi += pad;
  }
  return {
    min: Number(lo.toFixed(4)),
    max: Number(hi.toFixed(4))
  };
}

export function computeVirtualWindow({
  scrollTop = 0,
  viewportHeight = 540,
  totalRows = 0,
  rowHeight = 38,
  overscan = 10,
  threshold = 100
} = {}) {
  const total = Math.max(0, Number(totalRows) || 0);
  const rh = Math.max(20, Number(rowHeight) || 38);
  const vh = Math.max(rh, Number(viewportHeight) || 540);
  const os = Math.max(0, Number(overscan) || 0);

  if (total <= threshold) {
    return {
      enabled: false,
      startIndex: 0,
      endIndex: total,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      visibleCount: total
    };
  }

  const st = Math.max(0, Number(scrollTop) || 0);
  const firstVisible = Math.floor(st / rh);
  const visibleRows = Math.ceil(vh / rh);
  const startIndex = Math.max(0, Math.min(total, firstVisible - os));
  const endIndex = Math.max(startIndex, Math.min(total, firstVisible + visibleRows + os));

  return {
    enabled: true,
    startIndex,
    endIndex,
    topSpacerPx: startIndex * rh,
    bottomSpacerPx: Math.max(0, (total - endIndex) * rh),
    visibleCount: endIndex - startIndex
  };
}
