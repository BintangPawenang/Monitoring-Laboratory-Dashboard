const SECRET_COL_RE = /(?:^|_)(pass(?:word|wd)?|pwd|secret|token|pin|hash|api_?key|private_?key|credential)(?:$|_)/i;
const EMAIL_COL_RE = /(?:^|_)(e?_?mail|email_address)(?:$|_)/i;
const PII_COL_RE = /(?:^|_)(phone|telp|telepon|no_?hp|mobile|nik|ktp|npwp|ssn)(?:$|_)/i;

function classifyColumnSensitivity(colName) {
  const name = String(colName || "").trim();
  if (!name) return null;
  if (SECRET_COL_RE.test(name)) return "secret";
  if (EMAIL_COL_RE.test(name)) return "email";
  if (PII_COL_RE.test(name)) return "pii";
  return null;
}

function maskEmail(raw) {
  const str = String(raw || "");
  if (!str) return "";
  const atIdx = str.indexOf("@");
  if (atIdx > 0) {
    const local = str.slice(0, atIdx);
    const domain = str.slice(atIdx + 1);
    return `${local.slice(0, 1)}***@${domain}`;
  }
  return `${str.slice(0, Math.min(2, str.length))}***`;
}

function maskPii(raw) {
  const str = String(raw || "");
  if (!str) return "";
  if (str.length > 4) {
    return `***${str.slice(-4)}`;
  }
  return "***";
}

function getMaskedColumnMap(cols, user, enabled = true) {
  const map = new Map();
  if (!enabled || !Array.isArray(cols)) return map;
  const isAdmin = user?.role === "admin";
  for (const col of cols) {
    const colName = col?.COLUMN_NAME;
    if (!colName) continue;
    const kind = classifyColumnSensitivity(colName);
    if (!kind) continue;
    if (kind === "secret") {
      map.set(colName, kind);
    } else if (!isAdmin) {
      map.set(colName, kind);
    }
  }
  return map;
}

function maskRow(row, maskedColMap) {
  if (!row || !maskedColMap || maskedColMap.size === 0) return row;
  const out = { ...row };
  for (const [colName, kind] of maskedColMap.entries()) {
    if (!(colName in out)) continue;
    const val = out[colName];
    if (val === null || val === undefined) continue;
    if (kind === "secret") {
      out[colName] = "[TERLINDUNGI]";
    } else if (kind === "email") {
      out[colName] = maskEmail(val);
    } else if (kind === "pii") {
      out[colName] = maskPii(val);
    }
  }
  return out;
}

function isTableDeniedForUser(schemaName, tableName, user, denyTables = []) {
  if (user?.role === "admin" || !Array.isArray(denyTables) || denyTables.length === 0) {
    return false;
  }
  const tbl = String(tableName || "").trim().toLowerCase();
  const qualified = `${String(schemaName || "").trim().toLowerCase()}.${tbl}`;
  return denyTables.includes(tbl) || denyTables.includes(qualified);
}

module.exports = {
  classifyColumnSensitivity,
  maskEmail,
  maskPii,
  getMaskedColumnMap,
  maskRow,
  isTableDeniedForUser
};
