const { z } = require("zod");
const { escapeLike } = require("./middleware/validate");

const quoteId = name => "`" + String(name).replace(/`/g, "``") + "`";

const TIME_TYPES = new Set(["timestamp", "datetime", "date"]);
const DATE_TIME_ONLY = new Set(["timestamp", "datetime"]);
const FILTER_DATE_TYPES = new Set(["timestamp", "datetime", "date", "time", "year"]);
const STRING_TYPES = new Set([
  "char",
  "varchar",
  "tinytext",
  "text",
  "mediumtext",
  "longtext",
  "enum",
  "set"
]);
const NUMERIC_TYPES = new Set([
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
const BINARY_TYPES = new Set([
  "blob",
  "tinyblob",
  "mediumblob",
  "longblob",
  "binary",
  "varbinary",
  "geometry",
  "point",
  "linestring",
  "polygon",
  "multipoint",
  "multilinestring",
  "multipolygon",
  "geometrycollection"
]);
const SEARCH_MODES = new Set(["contains", "prefix", "exact"]);
const FILTER_OPERATORS = [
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
];

const filterClauseSchema = z.object({
  column: z.string().trim().min(1).max(128),
  op: z.enum(FILTER_OPERATORS),
  value: z.union([z.string(), z.number()]).optional().transform(v =>
    v === undefined || v === null ? "" : String(v).trim().slice(0, 200)
  ),
  valueTo: z.union([z.string(), z.number()]).optional().transform(v =>
    v === undefined || v === null ? "" : String(v).trim().slice(0, 200)
  )
});
const filtersArraySchema = z.array(filterClauseSchema).max(8);

function buildColumnPredicate(colMeta, quotedCol, search, escapedSearch, searchMode) {
  const colType = String(colMeta?.DATA_TYPE || "").toLowerCase();
  if (searchMode === "exact") {
    const canCompareDirect =
      STRING_TYPES.has(colType) ||
      (NUMERIC_TYPES.has(colType) && /^-?\d+(\.\d+)?$/.test(search));
    return {
      sql: canCompareDirect ? `${quotedCol} = ?` : `CAST(${quotedCol} AS CHAR) = ?`,
      param: search
    };
  }
  if (searchMode === "prefix") {
    const expr = STRING_TYPES.has(colType)
      ? `${quotedCol} LIKE ? ESCAPE '\\\\'`
      : `CAST(${quotedCol} AS CHAR) LIKE ? ESCAPE '\\\\'`;
    return {
      sql: expr,
      param: `${escapedSearch}%`
    };
  }
  return {
    sql: `CAST(${quotedCol} AS CHAR) LIKE ? ESCAPE '\\\\'`,
    param: `%${escapedSearch}%`
  };
}

function parseFiltersParam(rawFilters) {
  if (rawFilters === undefined || rawFilters === null || rawFilters === "") {
    return { filters: [] };
  }
  let rawParsed = rawFilters;
  if (typeof rawFilters === "string") {
    const trimmed = rawFilters.trim();
    if (!trimmed) return { filters: [] };
    if (trimmed.length > 4096) {
      return { error: "Parameter filter terlalu panjang (maksimal 4.096 karakter)." };
    }
    try {
      rawParsed = JSON.parse(trimmed);
    } catch {
      return { error: "Format parameter filter JSON tidak valid." };
    }
  }
  const parsed = filtersArraySchema.safeParse(rawParsed);
  if (!parsed.success) {
    return { error: "Struktur filter tidak valid atau melebihi 8 klausa." };
  }
  return { filters: parsed.data };
}

function isValidYmd(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

function normalizeTemporalValue(colType, rawVal, bound = "start", expandDateOnly = false) {
  const cleaned = String(rawVal || "").trim().replace("T", " ");
  if (!cleaned) return null;

  if (colType === "year") {
    return /^\d{4}$/.test(cleaned) ? cleaned : null;
  }

  if (colType === "time") {
    if (!/^\d{2}:\d{2}(?::\d{2})?$/.test(cleaned)) return null;
    const parts = cleaned.split(":").map(Number);
    if (parts[0] > 23 || parts[1] > 59 || (parts[2] !== undefined && parts[2] > 59)) return null;
    return cleaned.length === 5 ? `${cleaned}:${bound === "end" ? "59" : "00"}` : cleaned;
  }

  if (colType === "date") {
    if (!isValidYmd(cleaned)) return null;
    return cleaned;
  }

  // datetime or timestamp
  const match = /^(\d{4}-\d{2}-\d{2})(?: (\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(cleaned);
  if (!match) return null;
  if (!isValidYmd(match[1])) return null;
  if (match[2] !== undefined) {
    const hh = Number(match[2]);
    const mm = Number(match[3]);
    const ss = match[4] !== undefined ? Number(match[4]) : null;
    if (hh > 23 || mm > 59 || (ss !== null && ss > 59)) return null;
    if (ss === null) {
      return `${match[1]} ${match[2]}:${match[3]}:${bound === "end" ? "59" : "00"}`;
    }
    return `${match[1]} ${match[2]}:${match[3]}:${match[4]}`;
  }
  if (expandDateOnly) {
    return `${match[1]} ${bound === "end" ? "23:59:59" : "00:00:00"}`;
  }
  return match[1];
}

function compileFilterClause(f, colMeta, maskedColMap) {
  if (!colMeta) {
    return { error: `Kolom filter "${f.column}" tidak ditemukan pada tabel ini.` };
  }
  if (maskedColMap?.has(f.column)) {
    return { error: "Filter pada kolom terlindungi/PII tidak diizinkan." };
  }
  const colType = String(colMeta.DATA_TYPE || "").toLowerCase();
  if (BINARY_TYPES.has(colType)) {
    return { error: `Filter tidak didukung pada kolom biner/BLOB (${f.column}).` };
  }

  const quotedCol = quoteId(f.column);
  const op = f.op;

  if (op === "is_null") {
    return {
      sql: `${quotedCol} IS NULL`,
      params: [],
      normalized: { column: f.column, op }
    };
  }
  if (op === "not_null") {
    return {
      sql: `${quotedCol} IS NOT NULL`,
      params: [],
      normalized: { column: f.column, op }
    };
  }

  const val = String(f.value || "").trim();
  if (!val) {
    return { error: `Nilai filter wajib diisi untuk kolom ${f.column}.` };
  }

  if (op === "contains" || op === "prefix") {
    const pred = buildColumnPredicate(colMeta, quotedCol, val, escapeLike(val), op);
    return {
      sql: pred.sql,
      params: [pred.param],
      normalized: { column: f.column, op, value: val }
    };
  }

  if (op === "eq" || op === "neq") {
    if (FILTER_DATE_TYPES.has(colType)) {
      const norm = normalizeTemporalValue(colType, val, "start", false);
      if (!norm) {
        return { error: `Format tanggal/waktu filter tidak valid untuk kolom ${f.column}.` };
      }
      const sqlOp = op === "eq" ? "=" : "!=";
      return {
        sql: `${quotedCol} ${sqlOp} ?`,
        params: [norm],
        normalized: { column: f.column, op, value: val }
      };
    }
    const isNumLiteral = /^-?\d+(\.\d+)?$/.test(val);
    const canDirect = STRING_TYPES.has(colType) || (NUMERIC_TYPES.has(colType) && isNumLiteral);
    const sqlOp = op === "eq" ? "=" : "!=";
    return {
      sql: canDirect ? `${quotedCol} ${sqlOp} ?` : `CAST(${quotedCol} AS CHAR) ${sqlOp} ?`,
      params: [val],
      normalized: { column: f.column, op, value: val }
    };
  }

  // Range / comparison operators: gt, gte, lt, lte, between
  const isNumeric = NUMERIC_TYPES.has(colType);
  const isTemporal = FILTER_DATE_TYPES.has(colType);
  if (!isNumeric && !isTemporal) {
    return { error: `Operator perbandingan (${op}) hanya didukung untuk kolom angka atau tanggal/waktu.` };
  }

  if (isNumeric) {
    if (!/^-?\d+(\.\d+)?$/.test(val)) {
      return { error: `Nilai filter pada kolom angka ${f.column} harus berupa angka valid.` };
    }
    if (op === "between") {
      const valTo = String(f.valueTo || "").trim();
      if (!valTo || !/^-?\d+(\.\d+)?$/.test(valTo)) {
        return { error: `Nilai batas akhir (Sampai) pada ${f.column} harus berupa angka valid.` };
      }
      if (Number(val) > Number(valTo)) {
        return { error: `Rentang angka pada ${f.column} tidak valid (nilai awal > nilai akhir).` };
      }
      return {
        sql: `${quotedCol} BETWEEN ? AND ?`,
        params: [val, valTo],
        normalized: { column: f.column, op, value: val, valueTo: valTo }
      };
    }
    const opMap = { gt: ">", gte: ">=", lt: "<", lte: "<=" };
    return {
      sql: `${quotedCol} ${opMap[op]} ?`,
      params: [val],
      normalized: { column: f.column, op, value: val }
    };
  }

  // Temporal comparisons
  if (op === "between") {
    const valTo = String(f.valueTo || "").trim();
    if (!valTo) {
      return { error: `Tanggal/waktu akhir wajib diisi untuk operator BETWEEN pada ${f.column}.` };
    }
    const startNorm = normalizeTemporalValue(colType, val, "start", true);
    const endNorm = normalizeTemporalValue(colType, valTo, "end", true);
    if (!startNorm || !endNorm) {
      return { error: `Format rentang tanggal/waktu tidak valid untuk ${f.column}.` };
    }
    if (startNorm > endNorm) {
      return { error: `Rentang waktu pada ${f.column} terbalik (mulai > akhir).` };
    }
    return {
      sql: `${quotedCol} BETWEEN ? AND ?`,
      params: [startNorm, endNorm],
      normalized: { column: f.column, op, value: val, valueTo: valTo }
    };
  }

  const normSingle = normalizeTemporalValue(
    colType,
    val,
    op === "lte" || op === "gt" ? "end" : "start",
    false
  );
  if (!normSingle) {
    return { error: `Format tanggal/waktu tidak valid untuk ${f.column}.` };
  }
  const opMap = { gt: ">", gte: ">=", lt: "<", lte: "<=" };
  return {
    sql: `${quotedCol} ${opMap[op]} ?`,
    params: [normSingle],
    normalized: { column: f.column, op, value: val }
  };
}

function parseSortParam(query, colMap, cols, priCols, timeCol) {
  const defaultCol = priCols[0] || timeCol || cols[0]?.COLUMN_NAME || null;
  const fallbackDir = String(query?.sortDir || "").toLowerCase() === "asc" ? "ASC" : "DESC";
  const requestedSortBy = typeof query?.sortBy === "string" && colMap.has(query.sortBy)
    ? query.sortBy
    : null;

  const sortSpecs = [];
  const seen = new Set();

  if (typeof query?.sort === "string" && query.sort.trim()) {
    const tokens = query.sort.split(",").map(x => x.trim()).filter(Boolean);
    for (const token of tokens) {
      if (sortSpecs.length >= 3) break;
      const lastColon = token.lastIndexOf(":");
      let colName = token;
      let rawDir = "desc";
      if (lastColon > 0) {
        colName = token.slice(0, lastColon).trim();
        rawDir = token.slice(lastColon + 1).trim().toLowerCase();
      }
      if (!colMap.has(colName) || seen.has(colName)) continue;
      seen.add(colName);
      sortSpecs.push({
        column: colName,
        dir: rawDir === "asc" ? "ASC" : "DESC"
      });
    }
  }

  if (sortSpecs.length === 0 && (requestedSortBy || defaultCol)) {
    sortSpecs.push({
      column: requestedSortBy || defaultCol,
      dir: fallbackDir
    });
  }

  return {
    requestedSortBy: sortSpecs[0]?.column && (query?.sort || requestedSortBy) ? sortSpecs[0].column : null,
    sortSpecs
  };
}

function buildTableQuerySpec(cols, query = {}, maskedColMap = null) {
  const colMap = new Map(cols.map(c => [c.COLUMN_NAME, c]));
  const priCols = cols.filter(c => c.COLUMN_KEY === "PRI").map(c => c.COLUMN_NAME);
  const priCol = priCols[0] || null;
  const singlePriCol = priCols.length === 1 ? priCols[0] : null;
  const fallbackIdCol = priCols.length === 0
    ? (cols.find(c => /^id_/i.test(String(c.COLUMN_NAME || "")))?.COLUMN_NAME || null)
    : null;
  const timeCol = cols.find(c => TIME_TYPES.has(String(c.DATA_TYPE || "").toLowerCase()))?.COLUMN_NAME || null;

  const { requestedSortBy, sortSpecs } = parseSortParam(query, colMap, cols, priCols, timeCol);
  const primarySort = sortSpecs[0] || null;
  const sortBy = primarySort?.column || null;
  const sortDir = primarySort?.dir || "DESC";

  let orderBy = "";
  if (sortSpecs.length > 0) {
    const orderedPairs = [...sortSpecs];
    const usedCols = new Set(orderedPairs.map(s => s.column));
    for (const pk of priCols) {
      if (!usedCols.has(pk)) {
        orderedPairs.push({ column: pk, dir: sortDir });
        usedCols.add(pk);
      }
    }
    if (priCols.length === 0 && fallbackIdCol && !usedCols.has(fallbackIdCol)) {
      orderedPairs.push({ column: fallbackIdCol, dir: sortDir });
      usedCols.add(fallbackIdCol);
    }
    orderBy = ` ORDER BY ${orderedPairs.map(s => `${quoteId(s.column)} ${s.dir}`).join(", ")}`;
  }

  const search = String(query.search || "").trim().slice(0, 100);
  const requestedSearchCol = typeof query.searchColumn === "string" ? query.searchColumn.trim() : "";
  const activeSearchCol = requestedSearchCol && colMap.has(requestedSearchCol) ? requestedSearchCol : "";

  const rawSearchMode = String(query.searchMode || "contains").trim().toLowerCase();
  const searchMode = SEARCH_MODES.has(rawSearchMode) ? rawSearchMode : "contains";

  if (search && activeSearchCol) {
    if (maskedColMap?.has(activeSearchCol)) {
      return { validationError: "Pencarian pada kolom terlindungi/PII tidak diizinkan." };
    }
    const colType = String(colMap.get(activeSearchCol)?.DATA_TYPE || "").toLowerCase();
    if (BINARY_TYPES.has(colType)) {
      return { validationError: "Pencarian teks tidak didukung pada kolom biner/BLOB." };
    }
  }

  const parsedFilters = parseFiltersParam(query.filters);
  if (parsedFilters.error) {
    return { validationError: parsedFilters.error };
  }

  const whereClauses = [];
  const params = [];

  if (search && cols.length) {
    const escapedSearch = escapeLike(search);
    if (activeSearchCol) {
      const pred = buildColumnPredicate(
        colMap.get(activeSearchCol),
        quoteId(activeSearchCol),
        search,
        escapedSearch,
        searchMode
      );
      whereClauses.push(pred.sql);
      params.push(pred.param);
    } else {
      const searchableCols = cols.filter(
        c =>
          !BINARY_TYPES.has(String(c.DATA_TYPE || "").toLowerCase()) &&
          !maskedColMap?.has(c.COLUMN_NAME)
      );
      if (!searchableCols.length) {
        return {
          validationError: "Tidak ada kolom terbuka yang dapat dicari teks pada tabel ini."
        };
      }
      const predicates = searchableCols.map(c =>
        buildColumnPredicate(c, quoteId(c.COLUMN_NAME), search, escapedSearch, searchMode)
      );
      whereClauses.push(predicates.map(p => p.sql).join(" OR "));
      params.push(...predicates.map(p => p.param));
    }
  }

  const normalizedFilters = [];
  for (const f of parsedFilters.filters) {
    const compiled = compileFilterClause(f, colMap.get(f.column), maskedColMap);
    if (compiled.error) {
      return { validationError: compiled.error };
    }
    whereClauses.push(compiled.sql);
    params.push(...compiled.params);
    normalizedFilters.push(compiled.normalized);
  }

  const whereBody = whereClauses.length === 1
    ? whereClauses[0]
    : whereClauses.length > 1
      ? whereClauses.map(c => `(${c})`).join(" AND ")
      : "";
  const where = whereBody ? ` WHERE ${whereBody}` : "";

  return {
    priCol,
    priCols,
    singlePriCol,
    fallbackIdCol,
    timeCol,
    requestedSortBy,
    sortBy,
    sortDir,
    sortSpecs: sortSpecs.map(s => ({ column: s.column, dir: s.dir.toLowerCase() })),
    orderBy,
    search,
    activeSearchCol,
    searchMode,
    filters: normalizedFilters,
    whereBody,
    where,
    params
  };
}

function pickTimestampColumn(cols, { allowDateFallback = false } = {}) {
  const dateTimeCols = cols.filter(c => DATE_TIME_ONLY.has(String(c.DATA_TYPE || "").toLowerCase()));
  const poolCols = dateTimeCols.length > 0
    ? dateTimeCols
    : allowDateFallback
      ? cols.filter(c => String(c.DATA_TYPE || "").toLowerCase() === "date")
      : [];
  if (!poolCols.length) return null;
  const preferred = poolCols.find(c =>
    /(updated|recorded|measured|logged|timestamp|waktu|tanggal|created)/i.test(c.COLUMN_NAME) &&
    !/(birth|lahir|expir|kadaluarsa)/i.test(c.COLUMN_NAME)
  );
  if (preferred) return preferred;
  const nonBirth = poolCols.find(c => !/(birth|lahir|expir|kadaluarsa)/i.test(c.COLUMN_NAME));
  return nonBirth || poolCols[0];
}

function pickUnitDimensionColumn(cols, targetCol, maskedColMap) {
  const preferred = ["satuan", "parameter", "id_parameter", "id_alat"];
  for (const key of preferred) {
    const found = cols.find(c =>
      String(c.COLUMN_NAME || "").toLowerCase() === key &&
      c.COLUMN_NAME !== targetCol &&
      !maskedColMap?.has(c.COLUMN_NAME)
    );
    if (found) return found.COLUMN_NAME;
  }
  return null;
}

module.exports = {
  quoteId,
  TIME_TYPES,
  DATE_TIME_ONLY,
  FILTER_DATE_TYPES,
  STRING_TYPES,
  NUMERIC_TYPES,
  BINARY_TYPES,
  SEARCH_MODES,
  FILTER_OPERATORS,
  parseFiltersParam,
  buildColumnPredicate,
  buildTableQuerySpec,
  pickTimestampColumn,
  pickUnitDimensionColumn
};
