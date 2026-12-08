import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "./Icons";
import { RowDetailDrawer } from "./RowDetailDrawer";
import {
  buildTableSchemaSig,
  computeVirtualWindow,
  detectMixedUnitsInRows,
  escapeCsvCell,
  formatCellValue,
  formatMetricNumber,
  getSemanticStatus,
  rankNumericMetricColumns
} from "../lib/helpers.mjs";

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

const DATE_TYPES = new Set(["timestamp", "datetime", "date", "time", "year"]);

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

function downloadCsv(tableName, cols, rows) {
  const header = cols.map(c => escapeCsvCell(c.COLUMN_NAME)).join(",");
  const body = rows.map(r =>
    cols.map(c => escapeCsvCell(formatCellValue(r[c.COLUMN_NAME]))).join(",")
  );
  const csvContent = "\uFEFF" + [header, ...body].join("\r\n");
  const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  const stamp = new Date().toISOString().slice(0, 19).replace(/:/g, "-");
  triggerBlobDownload(blob, `${tableName || "tabel"}-${stamp}.csv`);
}

function downloadJson(tableName, rows) {
  const jsonContent = JSON.stringify(rows, null, 2);
  const blob = new Blob([jsonContent], { type: "application/json;charset=utf-8;" });
  const stamp = new Date().toISOString().slice(0, 19).replace(/:/g, "-");
  triggerBlobDownload(blob, `${tableName || "tabel"}-${stamp}.json`);
}

function DataTableComponent({
  rows,
  columns,
  columnMeta,
  maskedColumns = [],
  foreignKeys = [],
  dictionaryEntries = [],
  estimatedRows = null,
  sortBy,
  sortDir,
  sortSpecs = [],
  onSort,
  onNavigateFk,
  isStale,
  loading,
  fetchedAt,
  tableId,
  tableName,
  metricColumn = "",
  onChangeMetricColumn,
  tableSummary = null,
  onExportFull,
  exporting = false
}) {
  const [drawerState, setDrawerState] = useState(null);
  const [localMetricCol, setLocalMetricCol] = useState("");
  const [focusedCell, setFocusedCell] = useState({ row: 0, col: 0 });
  const [wrapText, setWrapText] = useState(false);
  const [hiddenCols, setHiddenCols] = useState([]);
  const [showColMenu, setShowColMenu] = useState(false);
  const [scrollTop, setScrollTop] = useState(0);
  const tableRef = useRef(null);
  const wrapRef = useRef(null);
  const rafRef = useRef(null);
  const colMenuRef = useRef(null);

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

  const dictionaryMap = useMemo(() => {
    const out = {};
    for (const item of dictionaryEntries || []) {
      if (item && item.column_name !== undefined) {
        out[item.column_name] = item;
      }
    }
    return out;
  }, [dictionaryEntries]);

  const cols = useMemo(() => {
    if (columnMeta?.length) return columnMeta;
    if (columns?.length) return columns.map(name => ({ COLUMN_NAME: name }));
    if (rows?.length) return Object.keys(rows[0]).map(name => ({ COLUMN_NAME: name }));
    return [];
  }, [columnMeta, columns, rows]);

  const visibleCols = useMemo(() => {
    if (!hiddenCols.length) return cols;
    const hiddenSet = new Set(hiddenCols);
    const filtered = cols.filter(c => !hiddenSet.has(c.COLUMN_NAME));
    return filtered.length > 0 ? filtered : cols;
  }, [cols, hiddenCols]);

  const pkCols = useMemo(() => cols.filter(c => c.COLUMN_KEY === "PRI"), [cols]);

  const metricRank = useMemo(
    () => rankNumericMetricColumns(cols, maskedColumns),
    [cols, maskedColumns]
  );
  const numericCols = metricRank.columns;

  const rowKeys = useMemo(() => {
    const seen = new Map();
    return (rows || []).map((r, idx) => {
      const base = pkCols.length
        ? pkCols.map(c => String(r[c.COLUMN_NAME] ?? "")).join("|")
        : String(idx);
      const count = seen.get(base) || 0;
      seen.set(base, count + 1);
      return count > 0 ? `${base}#${count}` : base;
    });
  }, [rows, pkCols]);

  const schemaSig = buildTableSchemaSig(tableId, tableName, cols);
  useEffect(() => {
    setDrawerState(null);
    setLocalMetricCol("");
    setHiddenCols([]);
    setShowColMenu(false);
    setFocusedCell({ row: 0, col: 0 });
    setScrollTop(0);
    if (wrapRef.current) wrapRef.current.scrollTop = 0;
  }, [schemaSig]);

  useEffect(() => {
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  const virt = useMemo(
    () =>
      computeVirtualWindow({
        scrollTop,
        viewportHeight: wrapRef.current?.clientHeight || 540,
        totalRows: rows?.length || 0,
        rowHeight: 38,
        overscan: 10,
        threshold: wrapText ? Infinity : 100
      }),
    [scrollTop, rows?.length, wrapText]
  );

  const renderedRows = useMemo(
    () => (virt.enabled ? (rows || []).slice(virt.startIndex, virt.endIndex) : (rows || [])),
    [virt.enabled, virt.startIndex, virt.endIndex, rows]
  );

  function handleTableScroll(e) {
    const nextTop = e.currentTarget.scrollTop;
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(() => {
      setScrollTop(nextTop);
      rafRef.current = null;
    });
  }

  useEffect(() => {
    if (!showColMenu) return;
    const handleOutside = e => {
      if (colMenuRef.current && !colMenuRef.current.contains(e.target)) {
        setShowColMenu(false);
      }
    };
    const handleEsc = e => {
      if (e.key === "Escape") setShowColMenu(false);
    };
    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("keydown", handleEsc);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("keydown", handleEsc);
    };
  }, [showColMenu]);

  const sortOrderList = useMemo(() => {
    if (sortSpecs?.length) return sortSpecs;
    if (sortBy) return [{ column: sortBy, dir: sortDir || "desc" }];
    return [];
  }, [sortSpecs, sortBy, sortDir]);

  const sortPriorityMap = useMemo(() => {
    const map = new Map();
    sortOrderList.forEach((s, idx) => {
      if (s?.column) {
        map.set(s.column, { dir: s.dir === "asc" ? "asc" : "desc", priority: idx + 1 });
      }
    });
    return map;
  }, [sortOrderList]);

  const chosenMetricName = onChangeMetricColumn ? metricColumn : localMetricCol;
  const activeMetricCol = useMemo(() => {
    if (!numericCols.length) return null;
    if (chosenMetricName) {
      const matched = numericCols.find(c => c.COLUMN_NAME === chosenMetricName);
      if (matched) return matched;
    }
    if (metricRank.defaultColumn) {
      return numericCols.find(c => c.COLUMN_NAME === metricRank.defaultColumn) || null;
    }
    return null;
  }, [numericCols, chosenMetricName, metricRank.defaultColumn]);

  function handleSelectMetric(nextCol) {
    if (onChangeMetricColumn) {
      onChangeMetricColumn(nextCol);
    } else {
      setLocalMetricCol(nextCol);
    }
  }

  const clientUnitCheck = useMemo(() => detectMixedUnitsInRows(rows, cols), [rows, cols]);
  const summaryMatchesCol = Boolean(
    tableSummary && activeMetricCol && tableSummary.column === activeMetricCol.COLUMN_NAME
  );
  const activeSummary = summaryMatchesCol ? tableSummary : null;
  const hasMixedUnits = Boolean(
    (activeSummary && activeSummary.mixedUnits) || clientUnitCheck.mixed
  );
  const mixedDimCol = activeSummary?.unitColumn || clientUnitCheck.column;
  const mixedCount = activeSummary?.distinctUnits || clientUnitCheck.distinctCount;
  const activeUnitSuffix =
    !hasMixedUnits && (activeSummary?.unitValue || clientUnitCheck.unitValue)
      ? ` ${activeSummary?.unitValue || clientUnitCheck.unitValue}`
      : "";

  const trendSummary = useMemo(() => {
    if (!rows?.length || !activeMetricCol || hasMixedUnits) return null;

    const sortColMeta = cols.find(c => c.COLUMN_NAME === sortBy);
    const isChronologicalSort = Boolean(
      !sortColMeta ||
      sortColMeta.COLUMN_KEY === "PRI" ||
      DATE_TYPES.has(String(sortColMeta.DATA_TYPE || "").toLowerCase())
    );
    const orderedRows = sortDir === "desc" && isChronologicalSort ? [...rows].reverse() : rows;
    const nums = orderedRows
      .map(r => r[activeMetricCol.COLUMN_NAME])
      .filter(v => v !== null && v !== undefined && String(v).trim() !== "")
      .map(v => Number(v))
      .filter(n => Number.isFinite(n));
    if (nums.length < 2) return null;

    const min = Math.min(...nums);
    const max = Math.max(...nums);
    const latest = nums[nums.length - 1];
    const span = max - min || 1;
    const width = 180;
    const height = 32;
    const coords = nums.map((val, idx) => ({
      x: (idx / (nums.length - 1)) * width,
      y: height - 4 - ((val - min) / span) * (height - 8)
    }));
    const points = coords.map(c => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ");
    const areaPoints = `0,${height - 2} ${points} ${width},${height - 2}`;
    const lastCoord = coords[coords.length - 1];

    return {
      column: activeMetricCol.COLUMN_NAME,
      isChronologicalSort,
      latest,
      min,
      max,
      points,
      areaPoints,
      lastX: lastCoord.x.toFixed(1),
      lastY: lastCoord.y.toFixed(1),
      count: nums.length
    };
  }, [rows, cols, activeMetricCol, sortBy, sortDir, hasMixedUnits]);

  const failCount = useMemo(() => {
    if (!rows?.length || !cols.length) return 0;
    return rows.reduce((acc, r) => {
      const hasFail = cols.some(col => {
        const isNum = NUMERIC_TYPES.has(String(col.DATA_TYPE || "").toLowerCase());
        if (isNum) return false;
        return getSemanticStatus(formatCellValue(r[col.COLUMN_NAME])) === "fail";
      });
      return acc + (hasFail ? 1 : 0);
    }, 0);
  }, [rows, cols]);

  if (!cols.length && !rows?.length) {
    if (loading) {
      return (
        <div className="dataSection">
          <div className="skeletonGrid" aria-busy="true" aria-label="Memuat struktur dan data tabel">
            {Array.from({ length: 5 }).map((_, i) => (
              <div className="skeletonBarLine" key={i} />
            ))}
          </div>
        </div>
      );
    }
    return (
      <div className="empty">
        <div className="emptyIcon">
          <Icon name="database" />
        </div>
        <b>Tidak ada metadata tabel</b>
        <p>Struktur kolom tidak ditemukan atau belum dimuat.</p>
      </div>
    );
  }

  const maxRow = Math.max(0, (rows?.length || 1) - 1);
  const maxCol = Math.max(0, visibleCols.length - 1);
  const activeFocusRow = Math.min(focusedCell.row, maxRow);
  const activeFocusCol = Math.min(focusedCell.col, maxCol);

  const drawerRowIdx = drawerState ? rowKeys.indexOf(drawerState.rowKey) : -1;
  const activeDrawerRow = drawerState
    ? drawerRowIdx >= 0
      ? rows[drawerRowIdx]
      : drawerState.fallbackRow
    : null;
  const drawerShiftedOffPage = Boolean(drawerState && drawerRowIdx === -1);

  function openRowDrawer(rowKey, colName, rowObj) {
    setDrawerState({
      rowKey,
      initialColumn: colName,
      fallbackRow: rowObj
    });
  }

  function moveCellFocus(nextRow, nextCol) {
    const r = Math.max(0, Math.min(maxRow, nextRow));
    const c = Math.max(0, Math.min(maxCol, nextCol));
    setFocusedCell({ row: r, col: c });
    if (virt.enabled && wrapRef.current && (r < virt.startIndex || r >= virt.endIndex)) {
      const targetTop = Math.max(0, r * 38 - 120);
      wrapRef.current.scrollTop = targetTop;
      setScrollTop(targetTop);
      requestAnimationFrame(() => {
        const target = tableRef.current?.querySelector(`[data-cell="${r}:${c}"]`);
        if (target && typeof target.focus === "function") target.focus();
      });
      return;
    }
    const target = tableRef.current?.querySelector(`[data-cell="${r}:${c}"]`);
    if (target && typeof target.focus === "function") {
      target.focus();
    }
  }

  function toggleColVisibility(colName) {
    setHiddenCols(prev => {
      if (prev.includes(colName)) {
        return prev.filter(n => n !== colName);
      }
      if (cols.length - prev.length <= 1) return prev;
      return [...prev, colName];
    });
  }

  return (
    <div className={`dataSection ${isStale ? "staleSection" : ""}`}>
      {loading && rows?.length > 0 && <div className="tableLoadingBar">Memperbarui data tabel…</div>}

      {isStale && (
        <div className="staleBadge" role="status">
          <Icon name="alert" size={16} />
          <span>
            <b>DATA BEKU (STALE)</b> — Koneksi ke server sumber sedang terputus. Data di bawah
            merupakan pembacaan terakhir
            {fetchedAt ? ` pada ${new Date(fetchedAt).toLocaleTimeString("id-ID")}` : ""}.
          </span>
        </div>
      )}

      {(cols.length > 0) && (
        <div className="trendStrip">
          <div className="trendMetrics">
            {numericCols.length > 0 && (
              <span className="trendTitle">
                <Icon name="trend" size={15} />
                {numericCols.length > 1 || !metricRank.hasMeasurementColumns ? (
                  <select
                    className="metricSelect"
                    aria-label="Pilih kolom grafik tren"
                    value={activeMetricCol?.COLUMN_NAME || ""}
                    onChange={e => handleSelectMetric(e.target.value)}
                  >
                    {!metricRank.hasMeasurementColumns && (
                      <option value="">-- Pilih kolom numerik --</option>
                    )}
                    {numericCols.map(nc => (
                      <option key={nc.COLUMN_NAME} value={nc.COLUMN_NAME}>
                        {nc.COLUMN_NAME}
                      </option>
                    ))}
                  </select>
                ) : (
                  <b>{activeMetricCol?.COLUMN_NAME}</b>
                )}
              </span>
            )}

            {activeMetricCol && hasMixedUnits && (
              <span className="unitNoticeChip" role="status">
                <Icon name="alert" size={14} />
                Menampilkan {mixedCount} entitas/satuan berbeda (<code>{mixedDimCol}</code>) —
                filter ke 1 nilai untuk grafik &amp; Min/Maks akurat.
              </span>
            )}

            {activeMetricCol && !hasMixedUnits && activeSummary && (
              <>
                <span className="trendScopeBadge">
                  Seluruh hasil ({activeSummary.totalRows.toLocaleString("id-ID")} baris):
                </span>
                <span className="trendStat">
                  Min:{" "}
                  <b className="monoCell">
                    {formatMetricNumber(activeSummary.min)}
                    {activeUnitSuffix}
                  </b>
                </span>
                <span className="trendStat">
                  Rata-rata:{" "}
                  <b className="monoCell">
                    {formatMetricNumber(activeSummary.avg)}
                    {activeUnitSuffix}
                  </b>
                </span>
                <span className="trendStat">
                  Maks:{" "}
                  <b className="monoCell">
                    {formatMetricNumber(activeSummary.max)}
                    {activeUnitSuffix}
                  </b>
                </span>
              </>
            )}

            {trendSummary && (
              <>
                <span className="trendStat">
                  {trendSummary.isChronologicalSort ? "Terbaru:" : "Akhir:"}{" "}
                  <b className="monoCell">
                    {formatMetricNumber(trendSummary.latest)}
                    {activeUnitSuffix}
                  </b>
                </span>
                {!activeSummary && (
                  <>
                    <span className="trendStat">
                      Min (hal.): <b className="monoCell">{formatMetricNumber(trendSummary.min)}</b>
                    </span>
                    <span className="trendStat">
                      Maks (hal.): <b className="monoCell">{formatMetricNumber(trendSummary.max)}</b>
                    </span>
                  </>
                )}
                <span className="trendScopeLabel">Halaman aktif ({trendSummary.count} baris)</span>
                <svg
                  className="sparklineSvg"
                  width="180"
                  height="32"
                  viewBox="0 0 180 32"
                  role="img"
                  aria-label={`Tren ${trendSummary.column}${activeUnitSuffix} pada ${trendSummary.count} baris halaman aktif`}
                >
                  <title>{`Sparkline ${trendSummary.column} (${trendSummary.count} baris)`}</title>
                  <desc>
                    {`Nilai minimum halaman ${formatMetricNumber(trendSummary.min)}${activeUnitSuffix}, maksimum ${formatMetricNumber(trendSummary.max)}${activeUnitSuffix}, terbaru ${formatMetricNumber(trendSummary.latest)}${activeUnitSuffix}.`}
                  </desc>
                  <polygon fill="rgba(45, 91, 227, 0.12)" points={trendSummary.areaPoints} />
                  <polyline
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    points={trendSummary.points}
                  />
                  <circle cx={trendSummary.lastX} cy={trendSummary.lastY} r="3" fill="currentColor" />
                </svg>
                <table className="srOnly">
                  <caption>{`Ringkasan grafik ${trendSummary.column} (${trendSummary.count} baris halaman aktif)`}</caption>
                  <thead>
                    <tr>
                      <th scope="col">Metrik</th>
                      <th scope="col">Minimum</th>
                      <th scope="col">Maksimum</th>
                      <th scope="col">Terbaru</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>{trendSummary.column}</td>
                      <td>{`${formatMetricNumber(trendSummary.min)}${activeUnitSuffix}`}</td>
                      <td>{`${formatMetricNumber(trendSummary.max)}${activeUnitSuffix}`}</td>
                      <td>{`${formatMetricNumber(trendSummary.latest)}${activeUnitSuffix}`}</td>
                    </tr>
                  </tbody>
                </table>
              </>
            )}

            <span className="rowCountChip">{(rows || []).length} baris di halaman</span>
            {virt.enabled && (
              <span
                className="virtualBadge"
                title="Hanya merender baris terlihat agar tabel besar tetap ringan"
              >
                Virtual Scroll ({virt.visibleCount}/{rows.length})
              </span>
            )}
            {failCount > 0 && (
              <span className="anomalyChip" title="Jumlah baris anomali pada halaman aktif">
                {failCount} anomali (hal.)
              </span>
            )}
          </div>

          <div className="exportActions">
            <button
              type="button"
              className={`secondary smallButton ${wrapText ? "activeFilterToggle" : ""}`}
              aria-pressed={wrapText}
              title="Aktifkan/matikan pembungkusan teks panjang pada sel"
              onClick={() => setWrapText(v => !v)}
            >
              <Icon name="wrap" size={14} /> Wrap Teks
            </button>

            <div className="colPickerWrap" ref={colMenuRef}>
              <button
                type="button"
                className={`secondary smallButton ${hiddenCols.length > 0 ? "activeFilterToggle" : ""}`}
                aria-expanded={showColMenu}
                aria-haspopup="menu"
                onClick={() => setShowColMenu(v => !v)}
              >
                <Icon name="columns" size={14} /> Kolom ({visibleCols.length}/{cols.length})
              </button>
              {showColMenu && (
                <div className="colPickerMenu" role="menu" aria-label="Pilih kolom yang ditampilkan">
                  <div className="colPickerHead">
                    <b>Tampilkan Kolom</b>
                    {hiddenCols.length > 0 && (
                      <button
                        type="button"
                        className="textButton smallTextBtn"
                        onClick={() => setHiddenCols([])}
                      >
                        Semua
                      </button>
                    )}
                  </div>
                  <div className="colPickerList">
                    {cols.map(c => {
                      const visible = !hiddenCols.includes(c.COLUMN_NAME);
                      const isLastVisible = visible && visibleCols.length <= 1;
                      return (
                        <label className="colPickerItem" key={c.COLUMN_NAME}>
                          <input
                            type="checkbox"
                            className="checkboxInput"
                            checked={visible}
                            disabled={isLastVisible}
                            onChange={() => toggleColVisibility(c.COLUMN_NAME)}
                          />
                          <span>{c.COLUMN_NAME}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            <button
              type="button"
              className="secondary smallButton"
              title={`Ekspor ${(rows || []).length} baris pada halaman aktif (CSV)`}
              onClick={() => downloadCsv(tableName, visibleCols, rows || [])}
              disabled={!rows?.length}
            >
              <Icon name="download" size={14} /> CSV (Halaman)
            </button>
            <button
              type="button"
              className="secondary smallButton"
              title={`Ekspor ${(rows || []).length} baris pada halaman aktif (JSON)`}
              onClick={() => downloadJson(tableName, rows || [])}
              disabled={!rows?.length}
            >
              <Icon name="download" size={14} /> JSON
            </button>
            {onExportFull && (
              <>
                <button
                  type="button"
                  className="secondary smallButton"
                  title="Ekspor seluruh hasil filter dari server dalam CSV (maksimal 5.000 baris / 10 MB)"
                  onClick={() => onExportFull("csv")}
                  disabled={!rows?.length || exporting}
                >
                  <Icon name="download" size={14} />{" "}
                  {exporting ? "Mengekspor…" : "Semua CSV (≤5.000)"}
                </button>
                <button
                  type="button"
                  className="secondary smallButton"
                  title="Ekspor seluruh hasil filter dari server dalam JSON (maksimal 5.000 baris / 10 MB)"
                  onClick={() => onExportFull("json")}
                  disabled={!rows?.length || exporting}
                >
                  <Icon name="download" size={14} />{" "}
                  {exporting ? "Mengekspor…" : "Semua JSON (≤5.000)"}
                </button>
              </>
            )}
          </div>
        </div>
      )}

      <div className="dataTableWrap" ref={wrapRef} onScroll={handleTableScroll}>
        <table
          ref={tableRef}
          className={`dataTable ${wrapText ? "wrapCells" : ""}`}
          role="grid"
          aria-label={`Data tabel ${tableName || ""}`}
          aria-colcount={visibleCols.length}
          aria-rowcount={
            typeof estimatedRows === "number" ? estimatedRows : (rows?.length || 0)
          }
        >
          <thead>
            <tr role="row" aria-rowindex={1}>
              {visibleCols.map((col, colIdx) => {
                const name = col.COLUMN_NAME;
                const dataType = String(col.DATA_TYPE || "").toLowerCase();
                const isNumeric = NUMERIC_TYPES.has(dataType);
                const isPrimaryKey = col.COLUMN_KEY === "PRI";
                const fk = fkByCol.get(name) || null;
                const isMasked = maskedSet.has(name);
                const isRightNumeric = isNumeric && !isPrimaryKey;
                const sortInfo = sortPriorityMap.get(name) || null;
                const isSorted = Boolean(sortInfo);
                const thClass = isRightNumeric ? "numCol" : isPrimaryKey ? "idCol" : "";
                const dictDesc = dictionaryMap?.[name]?.description || col.COLUMN_COMMENT || "";
                return (
                  <th
                    key={name}
                    role="columnheader"
                    aria-colindex={colIdx + 1}
                    className={thClass}
                    aria-sort={
                      isSorted
                        ? sortInfo.dir === "asc"
                          ? "ascending"
                          : "descending"
                        : "none"
                    }
                  >
                    <button
                      type="button"
                      className={`sortableTh ${isSorted ? "activeSort" : ""}`}
                      onClick={e => onSort?.(name, e.shiftKey)}
                      title={`Urutkan berdasarkan ${name} (Shift+Klik untuk multi-urut)${
                        dictDesc ? ` · ${dictDesc}` : ""
                      }`}
                    >
                      <span className="thTop">
                        <span>{name}</span>
                        {isPrimaryKey && <span className="keyBadge">PRI</span>}
                        {fk && (
                          <span
                            className="fkBadge"
                            title={`Foreign Key → ${fk.targetTable}.${fk.targetColumn}`}
                          >
                            FK
                          </span>
                        )}
                        {isMasked && (
                          <span className="piiBadge" title="Kolom dilindungi / dimasking">
                            PII
                          </span>
                        )}
                        {isSorted && (
                          <>
                            <Icon name={sortInfo.dir === "asc" ? "sortAsc" : "sortDesc"} size={14} />
                            {sortOrderList.length > 1 && (
                              <span className="sortOrderBadge" title={`Prioritas urut ke-${sortInfo.priority}`}>
                                {sortInfo.priority}
                              </span>
                            )}
                          </>
                        )}
                      </span>
                      {col.DATA_TYPE && <span className="colTypeBadge">{col.DATA_TYPE}</span>}
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {loading && (!rows || rows.length === 0) ? (
              Array.from({ length: 6 }).map((_, skIdx) => (
                <tr key={`sk:${skIdx}`} className="skeletonRow">
                  {visibleCols.map(c => (
                    <td key={c.COLUMN_NAME}>
                      <span className="skeletonBar" />
                    </td>
                  ))}
                </tr>
              ))
            ) : !rows?.length ? (
              <tr role="row">
                <td colSpan={visibleCols.length} className="emptyRowCell">
                  Tabel tidak memiliki baris data (0 baris) atau tidak ada yang cocok dengan filter.
                </td>
              </tr>
            ) : (
              <>
                {virt.enabled && virt.topSpacerPx > 0 && (
                  <tr aria-hidden="true" className="virtualSpacerRow">
                    <td colSpan={visibleCols.length} style={{ height: `${virt.topSpacerPx}px` }} />
                  </tr>
                )}
                {renderedRows.map((r, relIdx) => {
                  const rowIdx = virt.enabled ? virt.startIndex + relIdx : relIdx;
                  const rowKey = rowKeys[rowIdx];
                  const isActiveRow = drawerState?.rowKey === rowKey;
                  return (
                    <tr
                      key={rowKey}
                      role="row"
                      aria-rowindex={rowIdx + 2}
                      className={isActiveRow ? "activeRow" : ""}
                    >
                    {visibleCols.map((col, colIdx) => {
                      const name = col.COLUMN_NAME;
                      const dataType = String(col.DATA_TYPE || "").toLowerCase();
                      const isNumeric = NUMERIC_TYPES.has(dataType);
                      const isPrimaryKey = col.COLUMN_KEY === "PRI";
                      const fk = fkByCol.get(name) || null;
                      const isRightNumeric = isNumeric && !isPrimaryKey;
                      const isMono = isNumeric || DATE_TYPES.has(dataType);
                      const formatted = formatCellValue(r[name]);
                      const semanticStatus = !isNumeric ? getSemanticStatus(formatted) : null;
                      const isInspected = isActiveRow && drawerState?.initialColumn === name;
                      const isRovingFocus = rowIdx === activeFocusRow && colIdx === activeFocusCol;
                      const cellClasses = [
                        isMono ? "monoCell" : "",
                        isRightNumeric ? "numCol" : isPrimaryKey ? "idCol" : "",
                        "clickableCell",
                        isInspected ? "inspectedCell" : ""
                      ]
                        .filter(Boolean)
                        .join(" ");

                      const canJumpFk = Boolean(
                        fk && fk.targetTableId && formatted !== null && formatted !== "" && onNavigateFk
                      );

                      return (
                        <td
                          key={name}
                          role="gridcell"
                          aria-colindex={colIdx + 1}
                          data-cell={`${rowIdx}:${colIdx}`}
                          tabIndex={isRovingFocus ? 0 : -1}
                          className={cellClasses}
                          title={
                            formatted === null
                              ? "NULL"
                              : formatted === ""
                                ? 'String kosong ("")'
                                : formatted
                          }
                          onFocus={() => setFocusedCell({ row: rowIdx, col: colIdx })}
                          onClick={() => {
                            setFocusedCell({ row: rowIdx, col: colIdx });
                            openRowDrawer(rowKey, name, r);
                          }}
                          onKeyDown={e => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              openRowDrawer(rowKey, name, r);
                            } else if (e.key === "ArrowRight") {
                              e.preventDefault();
                              moveCellFocus(rowIdx, colIdx + 1);
                            } else if (e.key === "ArrowLeft") {
                              e.preventDefault();
                              moveCellFocus(rowIdx, colIdx - 1);
                            } else if (e.key === "ArrowDown") {
                              e.preventDefault();
                              moveCellFocus(rowIdx + 1, colIdx);
                            } else if (e.key === "ArrowUp") {
                              e.preventDefault();
                              moveCellFocus(rowIdx - 1, colIdx);
                            } else if (e.key === "Home") {
                              e.preventDefault();
                              moveCellFocus(rowIdx, 0);
                            } else if (e.key === "End") {
                              e.preventDefault();
                              moveCellFocus(rowIdx, maxCol);
                            }
                          }}
                        >
                          {formatted === null ? (
                            <span className="nullValue">NULL</span>
                          ) : formatted === "" ? (
                            <span className="emptyStrValue">KOSONG</span>
                          ) : (
                            <span className="cellContentFlex">
                              {semanticStatus ? (
                                <span className={`statusValPill ${semanticStatus}`}>{formatted}</span>
                              ) : (
                                <span className="cellTextSpan">{formatted}</span>
                              )}
                              {canJumpFk && (
                                <button
                                  type="button"
                                  className="fkJumpBtn"
                                  title={`Lihat record di ${fk.targetTable} (${fk.targetColumn}=${formatted})`}
                                  aria-label={`Lihat di ${fk.targetTable}`}
                                  onClick={e => {
                                    e.stopPropagation();
                                    onNavigateFk(fk, formatted);
                                  }}
                                >
                                  <Icon name="link" size={12} />
                                </button>
                              )}
                            </span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
                {virt.enabled && virt.bottomSpacerPx > 0 && (
                  <tr aria-hidden="true" className="virtualSpacerRow">
                    <td colSpan={visibleCols.length} style={{ height: `${virt.bottomSpacerPx}px` }} />
                  </tr>
                )}
              </>
            )}
          </tbody>
        </table>
      </div>

      <RowDetailDrawer
        open={Boolean(drawerState && activeDrawerRow)}
        row={activeDrawerRow}
        rowIndex={drawerRowIdx}
        shiftedOffPage={drawerShiftedOffPage}
        columns={cols}
        maskedColumns={maskedColumns}
        foreignKeys={foreignKeys}
        dictionaryMap={dictionaryMap}
        tableName={tableName}
        initialColumn={drawerState?.initialColumn || ""}
        onNavigateFk={onNavigateFk}
        onClose={() => setDrawerState(null)}
      />
    </div>
  );
}

export const DataTable = memo(DataTableComponent);
