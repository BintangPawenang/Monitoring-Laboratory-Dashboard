const { isTableDeniedForUser } = require("./privacy");

const MAX_SQL_LENGTH = 8000;

const FORBIDDEN_KEYWORDS = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "REPLACE",
  "DROP",
  "ALTER",
  "CREATE",
  "TRUNCATE",
  "RENAME",
  "GRANT",
  "REVOKE",
  "LOCK",
  "UNLOCK",
  "CALL",
  "DO",
  "SET",
  "HANDLER",
  "LOAD",
  "OUTFILE",
  "DUMPFILE",
  "INTO",
  "PREPARE",
  "EXECUTE",
  "DEALLOCATE",
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  "SAVEPOINT",
  "START",
  "FLUSH",
  "RESET",
  "PURGE",
  "KILL",
  "SHUTDOWN",
  "INSTALL",
  "UNINSTALL",
  "USE",
  "SHOW",
  "ANALYZE",
  "OPTIMIZE",
  "REPAIR",
  "CHECK",
  "CHECKSUM",
  "DESCRIBE",
  "DESC"
]);

const FORBIDDEN_FUNCTIONS = new Set([
  "SLEEP",
  "BENCHMARK",
  "LOAD_FILE",
  "GET_LOCK",
  "RELEASE_LOCK",
  "IS_FREE_LOCK",
  "IS_USED_LOCK",
  "MASTER_POS_WAIT",
  "SYS_EXEC",
  "SYS_EVAL"
]);

const SENSITIVE_SYSTEM_SCHEMAS = new Set(["mysql", "sys", "performance_schema"]);
const SENSITIVE_INFO_SCHEMA_TABLES = new Set([
  "user_privileges",
  "schema_privileges",
  "table_privileges",
  "column_privileges"
]);

function scanAndTokenizeSql(rawSql) {
  const sql = String(rawSql || "");
  const tokens = [];
  let i = 0;
  let depth = 0;

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1] || "";

    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    // Disallow SQL comments anywhere outside literals
    if (ch === "#" || (ch === "-" && next === "-") || (ch === "/" && next === "*")) {
      return { error: "Komentar SQL (--, #, /* */) tidak diizinkan demi keamanan." };
    }

    // String literals ('...' or "...")
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let j = i + 1;
      let closed = false;
      while (j < sql.length) {
        if (sql[j] === "\\") {
          j += 2;
          continue;
        }
        if (sql[j] === quote) {
          if (sql[j + 1] === quote) {
            j += 2;
            continue;
          }
          closed = true;
          j += 1;
          break;
        }
        j += 1;
      }
      if (!closed) {
        return { error: "Literal string SQL tidak ditutup dengan tanda kutip yang sesuai." };
      }
      tokens.push({ type: "string", raw: sql.slice(i, j), depth, start: i, end: j });
      i = j;
      continue;
    }

    // Backtick identifiers (`...`)
    if (ch === "`") {
      let j = i + 1;
      let closed = false;
      let val = "";
      while (j < sql.length) {
        if (sql[j] === "`") {
          if (sql[j + 1] === "`") {
            val += "`";
            j += 2;
            continue;
          }
          closed = true;
          j += 1;
          break;
        }
        val += sql[j];
        j += 1;
      }
      if (!closed) {
        return { error: "Identifier backtick SQL tidak ditutup dengan benar." };
      }
      tokens.push({ type: "ident", value: val, depth, start: i, end: j });
      i = j;
      continue;
    }

    if (ch === "(") {
      tokens.push({ type: "lparen", value: "(", depth, start: i, end: i + 1 });
      depth += 1;
      i += 1;
      continue;
    }

    if (ch === ")") {
      depth -= 1;
      if (depth < 0) {
        return { error: "Tanda kurung tutup ')' berlebih pada query SQL." };
      }
      tokens.push({ type: "rparen", value: ")", depth, start: i, end: i + 1 });
      i += 1;
      continue;
    }

    if (ch === ";" || ch === "," || ch === ".") {
      tokens.push({ type: "punct", value: ch, depth, start: i, end: i + 1 });
      i += 1;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < sql.length && /[A-Za-z0-9_$]/.test(sql[j])) j += 1;
      const word = sql.slice(i, j);
      tokens.push({
        type: "word",
        value: word,
        upper: word.toUpperCase(),
        depth,
        start: i,
        end: j
      });
      i = j;
      continue;
    }

    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < sql.length && /[0-9.]/.test(sql[j])) j += 1;
      tokens.push({ type: "number", value: sql.slice(i, j), depth, start: i, end: j });
      i = j;
      continue;
    }

    tokens.push({ type: "symbol", value: ch, depth, start: i, end: i + 1 });
    i += 1;
  }

  if (depth !== 0) {
    return { error: "Tanda kurung buka '(' tidak seimbang dengan tanda kurung tutup ')'." };
  }
  return { tokens };
}

function stripTrailingSemicolon(rawSql, tokens) {
  let cleanTokens = [...tokens];
  const semiIndices = [];
  cleanTokens.forEach((t, idx) => {
    if (t.type === "punct" && t.value === ";") semiIndices.push(idx);
  });
  if (semiIndices.length > 1) {
    return { error: "Multi-statement SQL (lebih dari satu ';') tidak diizinkan." };
  }
  let cleanSql = rawSql.trim();
  if (semiIndices.length === 1) {
    const semiIdx = semiIndices[0];
    if (semiIdx !== cleanTokens.length - 1) {
      return { error: "Multi-statement SQL (tanda ';' di tengah query) tidak diizinkan." };
    }
    const semiToken = cleanTokens[semiIdx];
    cleanSql = rawSql.slice(0, semiToken.start).trim();
    cleanTokens = cleanTokens.slice(0, -1);
  }
  return { cleanSql, cleanTokens };
}

function validateReadOnlySql(
  rawSql,
  { mode = "select", maxRows = 1000, denyTables = [], isAdmin = false, defaultSchema = "" } = {}
) {
  const input = String(rawSql || "").trim();
  if (!input) {
    return { valid: false, error: "Query SQL wajib diisi." };
  }
  if (input.length > MAX_SQL_LENGTH) {
    return { valid: false, error: `Query terlalu panjang (maksimal ${MAX_SQL_LENGTH} karakter).` };
  }

  const scan = scanAndTokenizeSql(input);
  if (scan.error) {
    return { valid: false, error: scan.error };
  }
  const stripped = stripTrailingSemicolon(input, scan.tokens);
  if (stripped.error) {
    return { valid: false, error: stripped.error };
  }
  const tokens = stripped.cleanTokens;
  let cleanSql = stripped.cleanSql;
  if (!tokens.length || !cleanSql) {
    return { valid: false, error: "Query SQL kosong atau tidak valid." };
  }

  const normalizedMode = mode === "explain" ? "explain" : "select";
  const first = tokens[0];
  let stmtTokens = tokens;

  if (normalizedMode === "explain") {
    if (first.type !== "word") {
      return { valid: false, error: "Query EXPLAIN harus diawali kata kunci EXPLAIN SELECT." };
    }
    if (first.upper === "EXPLAIN") {
      stmtTokens = tokens.slice(1);
    } else {
      cleanSql = `EXPLAIN ${cleanSql}`;
    }
    if (!stmtTokens.length) {
      return { valid: false, error: "EXPLAIN harus diikuti statement SELECT atau WITH." };
    }
  }

  const lead = stmtTokens[0];
  if (lead.type !== "word" || (lead.upper !== "SELECT" && lead.upper !== "WITH")) {
    return {
      valid: false,
      error: "Query Lab hanya mengizinkan perintah baca-saja (SELECT atau WITH ... SELECT)."
    };
  }
  if (lead.upper === "WITH" && !stmtTokens.some(t => t.type === "word" && t.upper === "SELECT")) {
    return { valid: false, error: "CTE (WITH) harus berakhir dengan perintah SELECT." };
  }

  for (let idx = 0; idx < stmtTokens.length; idx++) {
    const t = stmtTokens[idx];
    const next = stmtTokens[idx + 1] || null;
    const next2 = stmtTokens[idx + 2] || null;

    if (t.type === "word") {
      // Allow ORDER BY ... DESC cleanly (check DESC not followed by table/object DDL, wait: ORDER BY col DESC is common!)
      if (t.upper === "DESC" || t.upper === "DESCRIBE") {
        // DESC only safe inside ORDER BY context or not at start of statement; DESCRIBE never needed in SELECT
        if (t.upper === "DESCRIBE") {
          return { valid: false, error: "Perintah DESCRIBE tidak diizinkan; gunakan panel Skema atau SELECT." };
        }
        const prev = stmtTokens[idx - 1];
        if (!prev || idx === 0) {
          return { valid: false, error: "Perintah DESC di awal query tidak diizinkan." };
        }
      } else if (t.upper === "EXPLAIN") {
        return { valid: false, error: "EXPLAIN bersarang tidak diizinkan." };
      } else if (FORBIDDEN_KEYWORDS.has(t.upper)) {
        return {
          valid: false,
          error: `Kata kunci "${t.upper}" tidak diizinkan di Query Lab (khusus baca-saja).`
        };
      }

      if (t.upper === "FOR" && next?.type === "word" && (next.upper === "UPDATE" || next.upper === "SHARE")) {
        return { valid: false, error: `Klausa pengunci "FOR ${next.upper}" tidak diizinkan.` };
      }
      if (
        t.upper === "LOCK" &&
        next?.type === "word" &&
        next.upper === "IN" &&
        next2?.type === "word" &&
        next2.upper === "SHARE"
      ) {
        return { valid: false, error: "Klausa pengunci LOCK IN SHARE MODE tidak diizinkan." };
      }
      if (FORBIDDEN_FUNCTIONS.has(t.upper) && next?.type === "lparen") {
        return { valid: false, error: `Fungsi ${t.upper}() dibatasi demi keamanan dan kestabilan server.` };
      }
    }
  }

  // Non-admin table restriction checks across FROM / JOIN references
  if (!isAdmin) {
    for (let idx = 0; idx < stmtTokens.length - 1; idx++) {
      const tok = stmtTokens[idx];
      if (tok.type !== "word" || (tok.upper !== "FROM" && tok.upper !== "JOIN")) continue;
      const t1 = stmtTokens[idx + 1];
      if (!t1 || (t1.type !== "word" && t1.type !== "ident")) continue;

      let refSchema = defaultSchema || "";
      let refTable = t1.value;
      const t2 = stmtTokens[idx + 2];
      const t3 = stmtTokens[idx + 3];
      if (t2?.type === "punct" && t2.value === "." && (t3?.type === "word" || t3?.type === "ident")) {
        refSchema = t1.value;
        refTable = t3.value;
      }

      const lowerSchema = String(refSchema || "").trim().toLowerCase();
      const lowerTable = String(refTable || "").trim().toLowerCase();
      if (SENSITIVE_SYSTEM_SCHEMAS.has(lowerSchema)) {
        return { valid: false, error: `Akses ke skema sistem "${refSchema}" tidak diizinkan.` };
      }
      if (
        lowerSchema === "information_schema" &&
        SENSITIVE_INFO_SCHEMA_TABLES.has(lowerTable)
      ) {
        return { valid: false, error: "Akses ke tabel hak istimewa INFORMATION_SCHEMA tidak diizinkan." };
      }
      if (isTableDeniedForUser(refSchema, refTable, { role: "user" }, denyTables)) {
        return { valid: false, error: `Akses ke tabel "${refTable}" dibatasi oleh kebijakan privasi.` };
      }
    }
  }

  // Enforce LIMIT <= maxRows for top-level SELECT
  let effectiveSql = cleanSql;
  if (normalizedMode === "select") {
    const limitIdx = stmtTokens.findIndex(t => t.depth === 0 && t.type === "word" && t.upper === "LIMIT");
    if (limitIdx === -1) {
      effectiveSql = `${cleanSql} LIMIT ${maxRows + 1}`;
    } else {
      const a1 = stmtTokens[limitIdx + 1];
      const sep = stmtTokens[limitIdx + 2];
      const a2 = stmtTokens[limitIdx + 3];
      if (!a1 || a1.type !== "number" || !/^\d+$/.test(a1.value)) {
        return { valid: false, error: `Klausa LIMIT harus berupa bilangan bulat konstan (maksimal ${maxRows}).` };
      }
      let limitCount = Number(a1.value);
      if (sep?.type === "punct" && sep.value === ",") {
        if (!a2 || a2.type !== "number" || !/^\d+$/.test(a2.value)) {
          return { valid: false, error: `Klausa LIMIT offset, count harus berupa angka bulat (maksimal ${maxRows}).` };
        }
        limitCount = Number(a2.value);
      }
      if (!Number.isSafeInteger(limitCount) || limitCount < 0 || limitCount > maxRows) {
        return {
          valid: false,
          error: `Batas maksimum Query Lab adalah ${maxRows.toLocaleString("id-ID")} baris (LIMIT <= ${maxRows}).`
        };
      }
    }
  }

  return {
    valid: true,
    mode: normalizedMode,
    effectiveSql,
    maxRows
  };
}

function translateSqlError(err) {
  const msg = String(err?.sqlMessage || err?.message || "Query SQL gagal dijalankan.");
  switch (err?.code) {
    case "ER_PARSE_ERROR":
      return `Sintaks SQL tidak valid: ${msg}`;
    case "ER_NO_SUCH_TABLE":
      return `Tabel atau view tidak ditemukan: ${msg}`;
    case "ER_BAD_FIELD_ERROR":
      return `Nama kolom tidak ditemukan: ${msg}`;
    case "ER_NON_UNIQ_ERROR":
      return `Nama kolom ambigu (sertakan nama/alias tabel): ${msg}`;
    case "ER_WRONG_FIELD_WITH_GROUP":
      return `Kolom di SELECT harus termasuk GROUP BY atau memakai fungsi agregat: ${msg}`;
    case "ER_TABLEACCESS_DENIED_ERROR":
    case "ER_DBACCESS_DENIED_ERROR":
    case "ER_COLUMNACCESS_DENIED_ERROR":
      return "Akun MySQL sumber tidak memiliki izin SELECT pada objek tersebut.";
    case "PROTOCOL_SEQUENCE_TIMEOUT":
      return "Eksekusi query melebihi batas waktu (5 detik). Persempit rentang waktu atau tambahkan LIMIT.";
    case "QUERY_ABORTED":
    case "ER_QUERY_INTERRUPTED":
      return "Query dibatalkan oleh pengguna.";
    default:
      return msg;
  }
}

module.exports = {
  MAX_SQL_LENGTH,
  validateReadOnlySql,
  translateSqlError
};
