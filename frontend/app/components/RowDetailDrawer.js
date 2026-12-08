import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "./Icons";
import { useModalA11y } from "./Modals";
import { formatCellValue, getSemanticStatus } from "../lib/helpers.mjs";

export function RowDetailDrawer({
  open,
  row,
  rowIndex = -1,
  shiftedOffPage = false,
  columns = [],
  maskedColumns = [],
  foreignKeys = [],
  dictionaryMap = {},
  tableName = "",
  initialColumn = "",
  onNavigateFk,
  onClose
}) {
  const drawerRef = useRef(null);
  const [fieldQuery, setFieldQuery] = useState("");
  const [copiedKey, setCopiedKey] = useState("");

  useModalA11y(open, onClose, drawerRef);

  useEffect(() => {
    if (!open) {
      setFieldQuery("");
      setCopiedKey("");
    }
  }, [open]);

  useEffect(() => {
    if (!copiedKey) return;
    const t = setTimeout(() => setCopiedKey(""), 1800);
    return () => clearTimeout(t);
  }, [copiedKey]);

  const maskedSet = useMemo(() => new Set(maskedColumns || []), [maskedColumns]);
  const fkByCol = useMemo(() => {
    const map = new Map();
    for (const fk of foreignKeys || []) {
      if (fk?.sourceColumn && !map.has(fk.sourceColumn)) {
        map.set(fk.sourceColumn, fk);
      }
    }
    return map;
  }, [foreignKeys]);

  const fields = useMemo(() => {
    const q = fieldQuery.trim().toLowerCase();
    return (columns || [])
      .map(col => {
        const name = col.COLUMN_NAME;
        const rawVal = row ? row[name] : null;
        const formatted = formatCellValue(rawVal);
        const dict = dictionaryMap?.[name] || null;
        return {
          col,
          name,
          rawVal,
          formatted,
          dict,
          fk: fkByCol.get(name) || null,
          isMasked: maskedSet.has(name)
        };
      })
      .filter(item => {
        if (!q) return true;
        const textVal = item.formatted === null ? "null" : item.formatted.toLowerCase();
        return (
          item.name.toLowerCase().includes(q) ||
          textVal.includes(q) ||
          String(item.dict?.description || "").toLowerCase().includes(q)
        );
      });
  }, [columns, row, dictionaryMap, fkByCol, maskedSet, fieldQuery]);

  if (!open || !row) return null;

  async function copyText(key, text) {
    try {
      await navigator.clipboard?.writeText(text);
      setCopiedKey(key);
    } catch {}
  }

  return (
    <div className="drawerBackdrop" onClick={onClose}>
      <aside
        ref={drawerRef}
        className="rowDrawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="row-drawer-title"
        onClick={e => e.stopPropagation()}
      >
        <div className="drawerHeader">
          <div>
            <p className="eyebrow">DETAIL BARIS LENGKAP</p>
            <h2 id="row-drawer-title">
              {tableName || "Tabel"} ·{" "}
              {rowIndex >= 0 ? `Baris #${rowIndex + 1}` : "Snapshot Tersimpan"}
            </h2>
            {shiftedOffPage && (
              <span className="shiftedBadge">baris bergeser dari halaman aktif</span>
            )}
          </div>
          <div className="rowActions">
            <button
              type="button"
              className="secondary smallButton"
              onClick={() => copyText("__all__", JSON.stringify(row, null, 2))}
            >
              {copiedKey === "__all__" ? "JSON Tersalin" : "Salin JSON"}
            </button>
            <button
              type="button"
              className="iconButton"
              aria-label="Tutup detail baris"
              title="Tutup (Esc)"
              onClick={onClose}
            >
              <Icon name="x" size={16} />
            </button>
          </div>
        </div>

        <div className="searchBox compactSearch">
          <Icon name="search" size={15} />
          <input
            autoFocus
            data-autofocus="true"
            aria-label="Cari kolom atau nilai di detail baris"
            placeholder="Cari kolom atau nilai di baris ini…"
            value={fieldQuery}
            onChange={e => setFieldQuery(e.target.value)}
          />
          {fieldQuery && (
            <button
              type="button"
              className="inputClearBtn"
              aria-label="Hapus pencarian kolom"
              onClick={() => setFieldQuery("")}
            >
              <Icon name="x" size={14} />
            </button>
          )}
        </div>

        <div className="drawerFieldList">
          {fields.length === 0 ? (
            <p className="muted smallText">Tidak ada kolom yang cocok dengan pencarian.</p>
          ) : (
            fields.map(({ col, name, formatted, dict, fk, isMasked }) => {
              const isHighlighted = initialColumn === name;
              const isPk = col.COLUMN_KEY === "PRI";
              const semantic = formatted !== null && formatted !== "" ? getSemanticStatus(formatted) : null;
              const commentOrDesc = dict?.description || col.COLUMN_COMMENT || "";
              const copyTargetVal = formatted === null ? "NULL" : formatted;

              return (
                <div
                  key={name}
                  className={`drawerFieldItem ${isHighlighted ? "highlighted" : ""}`}
                >
                  <div className="drawerFieldTop">
                    <div className="drawerFieldName">
                      <b>{name}</b>
                      {col.DATA_TYPE && <span className="colTypeBadge">{col.DATA_TYPE}</span>}
                      {isPk && <span className="keyBadge">PRI</span>}
                      {fk && (
                        <span className="fkBadge" title={`FK ke ${fk.targetTable}.${fk.targetColumn}`}>
                          FK → {fk.targetTable}
                        </span>
                      )}
                      {isMasked && <span className="piiBadge">PII</span>}
                    </div>
                    <div className="rowActions">
                      {fk && fk.targetTableId && formatted !== null && formatted !== "" && onNavigateFk && (
                        <button
                          type="button"
                          className="fkJumpBtn"
                          onClick={() => {
                            onClose();
                            onNavigateFk(fk, formatted);
                          }}
                        >
                          <Icon name="link" size={12} /> Lihat di {fk.targetTable}
                        </button>
                      )}
                      <button
                        type="button"
                        className="secondary smallButton"
                        onClick={() => copyText(name, copyTargetVal)}
                      >
                        {copiedKey === name ? "Tersalin" : "Salin"}
                      </button>
                    </div>
                  </div>

                  {(commentOrDesc || dict?.unit || dict?.metric_formula) && (
                    <div className="drawerFieldDoc">
                      {commentOrDesc && <span>{commentOrDesc}</span>}
                      {dict?.unit && <span className="dictUnitChip">Satuan: {dict.unit}</span>}
                      {dict?.metric_formula && (
                        <span className="muted smallText">Rumus: {dict.metric_formula}</span>
                      )}
                    </div>
                  )}

                  <div className="drawerFieldValue">
                    {formatted === null ? (
                      <span className="nullValue">NULL</span>
                    ) : formatted === "" ? (
                      <span className="emptyStrValue">KOSONG (&quot;&quot;)</span>
                    ) : semantic ? (
                      <span className={`statusValPill ${semantic}`}>{formatted}</span>
                    ) : (
                      <pre>{formatted}</pre>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </aside>
    </div>
  );
}
