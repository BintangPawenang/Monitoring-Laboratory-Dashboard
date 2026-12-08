import { useEffect, useMemo, useState } from "react";
import { Icon } from "./Icons";
import {
  FILTER_OPERATORS_BY_TYPE,
  buildDatePresetRange,
  getColumnFilterKind,
  sanitizeFilters
} from "../lib/helpers.mjs";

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

const OP_LABELS = {
  eq: "=",
  neq: "!=",
  gt: ">",
  gte: ">=",
  lt: "<",
  lte: "<=",
  between: "antara",
  contains: "mengandung",
  prefix: "diawali",
  is_null: "IS NULL",
  not_null: "NOT NULL"
};

export function FilterBuilder({
  columns = [],
  columnMeta = [],
  maskedColumns = [],
  filters = [],
  onChangeFilters
}) {
  const [open, setOpen] = useState(false);
  const [selectedCol, setSelectedCol] = useState("");
  const [op, setOp] = useState("eq");
  const [value, setValue] = useState("");
  const [valueTo, setValueTo] = useState("");
  const [localError, setLocalError] = useState("");

  const maskedSet = useMemo(() => new Set(maskedColumns || []), [maskedColumns]);

  const filterableCols = useMemo(() => {
    const metaList = columnMeta?.length
      ? columnMeta
      : (columns || []).map(name => ({ COLUMN_NAME: name, DATA_TYPE: "varchar" }));
    return metaList.filter(
      c =>
        c?.COLUMN_NAME &&
        !maskedSet.has(c.COLUMN_NAME) &&
        !BINARY_TYPES.has(String(c.DATA_TYPE || "").toLowerCase())
    );
  }, [columnMeta, columns, maskedSet]);

  useEffect(() => {
    if (!filterableCols.length) {
      setSelectedCol("");
      return;
    }
    const stillValid = filterableCols.some(c => c.COLUMN_NAME === selectedCol);
    if (!stillValid) {
      const first =
        filterableCols.find(c => ["datetime", "timestamp", "date"].includes(String(c.DATA_TYPE || "").toLowerCase())) ||
        filterableCols[0];
      const nextKind = getColumnFilterKind(first);
      const nextOps = FILTER_OPERATORS_BY_TYPE[nextKind] || FILTER_OPERATORS_BY_TYPE.text;
      setSelectedCol(first.COLUMN_NAME);
      setOp(nextOps[0].value);
      setValue("");
      setValueTo("");
      setLocalError("");
    }
  }, [filterableCols, selectedCol]);

  const activeColMeta = useMemo(
    () => filterableCols.find(c => c.COLUMN_NAME === selectedCol) || null,
    [filterableCols, selectedCol]
  );
  const colKind = getColumnFilterKind(activeColMeta);
  const opsForKind = FILTER_OPERATORS_BY_TYPE[colKind] || FILTER_OPERATORS_BY_TYPE.text;
  const activeOpValid = opsForKind.some(o => o.value === op);
  const currentOp = activeOpValid ? op : opsForKind[0].value;
  const needsValue = currentOp !== "is_null" && currentOp !== "not_null";
  const needsValueTo = currentOp === "between";

  function handleColChange(nextCol) {
    setSelectedCol(nextCol);
    const nextMeta = filterableCols.find(c => c.COLUMN_NAME === nextCol);
    const nextKind = getColumnFilterKind(nextMeta);
    const nextOps = FILTER_OPERATORS_BY_TYPE[nextKind] || FILTER_OPERATORS_BY_TYPE.text;
    setOp(nextOps[0].value);
    setValue("");
    setValueTo("");
    setLocalError("");
  }

  function handleAddClause(e) {
    e.preventDefault();
    if (!selectedCol) return;
    if (filters.length >= 8) {
      setLocalError("Maksimal 8 filter aktif secara bersamaan.");
      return;
    }
    let nextClause;
    if (!needsValue) {
      nextClause = { column: selectedCol, op: currentOp };
    } else {
      const trimmedVal = String(value || "").trim();
      if (!trimmedVal) {
        setLocalError("Nilai filter wajib diisi.");
        return;
      }
      if (colKind === "numeric" && !/^-?\d+(\.\d+)?$/.test(trimmedVal)) {
        setLocalError("Nilai untuk kolom angka harus berupa angka valid.");
        return;
      }
      if (needsValueTo) {
        const trimmedTo = String(valueTo || "").trim();
        if (!trimmedTo) {
          setLocalError("Nilai batas akhir (Sampai) wajib diisi.");
          return;
        }
        if (colKind === "numeric") {
          if (!/^-?\d+(\.\d+)?$/.test(trimmedTo)) {
            setLocalError("Nilai batas akhir harus berupa angka valid.");
            return;
          }
          if (Number(trimmedVal) > Number(trimmedTo)) {
            setLocalError("Nilai awal tidak boleh lebih besar dari batas akhir.");
            return;
          }
        } else if (trimmedVal.replace("T", " ") > trimmedTo.replace("T", " ")) {
          setLocalError("Waktu mulai tidak boleh lebih besar dari waktu akhir.");
          return;
        }
        nextClause = { column: selectedCol, op: currentOp, value: trimmedVal, valueTo: trimmedTo };
      } else {
        nextClause = { column: selectedCol, op: currentOp, value: trimmedVal };
      }
    }

    setLocalError("");
    const next = sanitizeFilters([...filters, nextClause]);
    onChangeFilters?.(next);
    setValue("");
    setValueTo("");
  }

  function applyDatePreset(preset) {
    if (!selectedCol || (colKind !== "datetime" && colKind !== "date")) return;
    const range = buildDatePresetRange(preset, colKind);
    const withoutSameColRange = filters.filter(
      f => !(f.column === selectedCol && f.op === "between")
    );
    if (withoutSameColRange.length >= 8) {
      setLocalError("Maksimal 8 filter aktif secara bersamaan.");
      return;
    }
    setLocalError("");
    onChangeFilters?.(
      sanitizeFilters([
        ...withoutSameColRange,
        { column: selectedCol, op: "between", value: range.value, valueTo: range.valueTo }
      ])
    );
  }

  function removeFilterAt(index) {
    onChangeFilters?.(filters.filter((_, i) => i !== index));
  }

  function formatDisplayVal(val) {
    return String(val || "").replace("T", " ");
  }

  if (!filterableCols.length) return null;

  return (
    <div className="filterBuilderWrap">
      <div className="filterTopRow">
        <button
          type="button"
          className={`secondary smallButton ${open || filters.length > 0 ? "activeFilterToggle" : ""}`}
          aria-expanded={open}
          onClick={() => setOpen(v => !v)}
        >
          <Icon name="filter" size={14} />
          Filter Multi-Kolom (AND)
          {filters.length > 0 && <span className="filterCountBadge">{filters.length}</span>}
        </button>

        {filters.length > 0 && (
          <div className="filterChips" aria-label="Filter aktif">
            {filters.map((f, idx) => (
              <span className="filterChip" key={`${f.column}-${f.op}-${idx}`}>
                <b>{f.column}</b>{" "}
                <span className="muted">{OP_LABELS[f.op] || f.op}</span>{" "}
                {f.op !== "is_null" && f.op !== "not_null" && (
                  <code className="monoCell">
                    {f.op === "between"
                      ? `${formatDisplayVal(f.value)} .. ${formatDisplayVal(f.valueTo)}`
                      : formatDisplayVal(f.value)}
                  </code>
                )}
                <button
                  type="button"
                  className="chipRemoveBtn"
                  aria-label={`Hapus filter ${f.column}`}
                  title="Hapus filter"
                  onClick={() => removeFilterAt(idx)}
                >
                  <Icon name="x" size={12} />
                </button>
              </span>
            ))}
            <button
              type="button"
              className="textButton smallTextBtn"
              onClick={() => onChangeFilters?.([])}
            >
              Reset Filter
            </button>
          </div>
        )}
      </div>

      {open && (
        <form className="filterBuilderForm" onSubmit={handleAddClause}>
          <div className="filterInputsRow">
            <label className="filterField">
              <span>Kolom</span>
              <select
                className="filterSelect"
                aria-label="Kolom filter lanjutan"
                value={selectedCol}
                onChange={e => handleColChange(e.target.value)}
              >
                {filterableCols.map(c => (
                  <option key={c.COLUMN_NAME} value={c.COLUMN_NAME}>
                    {c.COLUMN_NAME} ({c.DATA_TYPE || "teks"})
                  </option>
                ))}
              </select>
            </label>

            <label className="filterField">
              <span>Operator</span>
              <select
                className="filterSelect"
                aria-label="Operator filter"
                value={currentOp}
                onChange={e => {
                  setOp(e.target.value);
                  setLocalError("");
                }}
              >
                {opsForKind.map(o => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>

            {needsValue && (
              <label className="filterField growField">
                <span>{needsValueTo ? "Dari" : "Nilai"}</span>
                <input
                  className="filterInput"
                  aria-label={needsValueTo ? "Nilai filter mulai" : "Nilai filter"}
                  type={
                    colKind === "datetime"
                      ? "datetime-local"
                      : colKind === "date"
                        ? "date"
                        : colKind === "numeric"
                          ? "number"
                          : "text"
                  }
                  step={colKind === "datetime" ? "1" : colKind === "numeric" ? "any" : undefined}
                  placeholder={colKind === "numeric" ? "cth. 30 atau 25.5" : "Masukkan nilai…"}
                  value={value}
                  onChange={e => setValue(e.target.value)}
                />
              </label>
            )}

            {needsValueTo && (
              <label className="filterField growField">
                <span>Sampai</span>
                <input
                  className="filterInput"
                  aria-label="Nilai filter sampai"
                  type={colKind === "datetime" ? "datetime-local" : colKind === "date" ? "date" : "number"}
                  step={colKind === "datetime" ? "1" : colKind === "numeric" ? "any" : undefined}
                  placeholder={colKind === "numeric" ? "cth. 40" : ""}
                  value={valueTo}
                  onChange={e => setValueTo(e.target.value)}
                />
              </label>
            )}

            <div className="filterSubmitWrap">
              <button type="submit" className="primary smallButton" disabled={filters.length >= 8}>
                <Icon name="plus" size={14} /> Tambah Filter
              </button>
            </div>
          </div>

          {(colKind === "datetime" || colKind === "date") && (
            <div className="presetBtnRow">
              <span className="muted smallText">Preset cepat ({selectedCol}):</span>
              <button type="button" className="secondary smallButton" onClick={() => applyDatePreset("today")}>
                Hari Ini
              </button>
              <button type="button" className="secondary smallButton" onClick={() => applyDatePreset("24h")}>
                24 Jam Terakhir
              </button>
              <button type="button" className="secondary smallButton" onClick={() => applyDatePreset("7d")}>
                7 Hari Terakhir
              </button>
            </div>
          )}

          {localError && (
            <div className="error" role="alert">
              {localError}
            </div>
          )}
        </form>
      )}
    </div>
  );
}
