import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "./Icons";
import { Empty } from "./SharedUi";
import { DataTable } from "./DataTable";
import { FilterBuilder } from "./FilterBuilder";
import { PAGE_LIMIT_OPTIONS, SEARCH_MODE_OPTIONS, request } from "../lib/api";
import { formatLocalTzLabel } from "../lib/helpers.mjs";

export function DatabaseExplorerTab({
  user = null,
  dbSearch,
  setDbSearch,
  visibleDbs,
  selectedDb,
  onSelectDb,
  tables,
  selectedTable,
  onSelectTable,
  tableData,
  tableStale,
  tableLoading,
  activeSortBy,
  activeSortDir,
  sortSpecs = [],
  onSort,
  onNavigateFk,
  onRefreshTableMeta,
  tableSearchInput,
  setTableSearchInput,
  searchColumn,
  onChangeSearchColumn,
  searchMode = "contains",
  onChangeSearchMode,
  onApplySearchNow,
  onClearTableSearch,
  filters = [],
  onChangeFilters,
  page,
  limit,
  onChangePage,
  onChangeLimit,
  onRefreshTable,
  onExportFull,
  metricColumn = "",
  onChangeMetricColumn,
  tableSummary = null,
  busyKey,
  dataAgeLabel,
  pollIntervalMs,
  isPaused
}) {
  const [tableListSearch, setTableListSearch] = useState("");
  const [showStructure, setShowStructure] = useState(false);
  const [structureMeta, setStructureMeta] = useState(null);
  const [structureLoading, setStructureLoading] = useState(false);
  const [structureErr, setStructureErr] = useState("");
  const [editingDict, setEditingDict] = useState(null);
  const [dictBusy, setDictBusy] = useState(false);
  const [dictErr, setDictErr] = useState("");

  const structureAbortRef = useRef(null);
  const structureSeqRef = useRef(0);
  const isAdmin = user?.role === "admin";

  useEffect(() => {
    setTableListSearch("");
  }, [selectedDb?.id]);

  useEffect(() => {
    structureAbortRef.current?.abort();
    structureSeqRef.current += 1;
    setShowStructure(false);
    setStructureMeta(null);
    setStructureLoading(false);
    setStructureErr("");
    setEditingDict(null);
    setDictErr("");
    return () => {
      structureAbortRef.current?.abort();
    };
  }, [selectedTable?.id]);

  const visibleTables = useMemo(() => {
    const q = tableListSearch.trim().toLowerCase();
    if (!q) return tables;
    return tables.filter(t => `${t.table_name} ${t.table_type}`.toLowerCase().includes(q));
  }, [tables, tableListSearch]);

  const { baseTables, viewTables } = useMemo(() => {
    const base = [];
    const views = [];
    for (const t of visibleTables) {
      if (String(t.table_type || "").toUpperCase() === "VIEW") {
        views.push(t);
      } else {
        base.push(t);
      }
    }
    return { baseTables: base, viewTables: views };
  }, [visibleTables]);

  const structureCols = structureMeta?.columns || [];
  const structureFkByCol = useMemo(() => {
    const m = new Map();
    for (const fk of structureMeta?.foreignKeys || []) {
      if (fk?.sourceColumn && !m.has(fk.sourceColumn)) {
        m.set(fk.sourceColumn, fk);
      }
    }
    return m;
  }, [structureMeta?.foreignKeys]);

  const structureDictMap = useMemo(() => {
    const m = {};
    for (const d of structureMeta?.dictionary || []) {
      if (d && d.column_name !== undefined) {
        m[d.column_name] = d;
      }
    }
    return m;
  }, [structureMeta?.dictionary]);

  async function fetchStructure(tableId) {
    structureAbortRef.current?.abort();
    const controller = new AbortController();
    structureAbortRef.current = controller;
    const reqSeq = ++structureSeqRef.current;

    setStructureLoading(true);
    setStructureErr("");
    try {
      const res = await request(`/tables/${tableId}/structure`, {
        signal: controller.signal
      });
      if (reqSeq === structureSeqRef.current) {
        setStructureMeta(res);
      }
    } catch (e) {
      if (e?.name === "AbortError") return;
      if (reqSeq === structureSeqRef.current) {
        setStructureErr(e.message);
      }
    } finally {
      if (reqSeq === structureSeqRef.current) {
        setStructureLoading(false);
      }
    }
  }

  async function toggleStructure() {
    if (!selectedTable) return;
    if (showStructure) {
      structureAbortRef.current?.abort();
      setShowStructure(false);
      setStructureLoading(false);
      setEditingDict(null);
      return;
    }
    setShowStructure(true);
    await fetchStructure(selectedTable.id);
  }

  function startEditDictionary(columnName = "") {
    const existing = structureDictMap[columnName] || null;
    setDictErr("");
    setEditingDict({
      columnName,
      description: existing?.description || "",
      unit: existing?.unit || "",
      metricFormula: existing?.metric_formula || ""
    });
  }

  async function submitDictionary(e) {
    e.preventDefault();
    if (!editingDict || !structureMeta?.table) return;
    setDictBusy(true);
    setDictErr("");
    try {
      await request("/dictionary", {
        method: "PUT",
        body: JSON.stringify({
          connectionId: structureMeta.table.connection_id,
          schemaName: structureMeta.table.schema_name,
          tableName: structureMeta.table.table_name,
          columnName: editingDict.columnName,
          description: editingDict.description,
          unit: editingDict.unit,
          metricFormula: editingDict.metricFormula
        })
      });
      setEditingDict(null);
      await fetchStructure(selectedTable.id);
      onRefreshTableMeta?.();
    } catch (err) {
      setDictErr(err.message);
    } finally {
      setDictBusy(false);
    }
  }

  const refreshSubtitle =
    isPaused || pollIntervalMs === 0
      ? "Auto-refresh dijeda"
      : `Auto-refresh ${pollIntervalMs / 1000} detik`;

  const tableDictEntry = structureDictMap[""] || null;

  return (
    <>
      {!selectedTable && (
        <div className="pageHeading">
          <div>
            <p className="eyebrow">PENJELAJAH DATABASE</p>
            <h1>Database & Isi Tabel</h1>
            <p className="muted">
              Pilih database dan tabel untuk membaca isi langsung secara baca-saja via API.
            </p>
          </div>
        </div>
      )}

      <div className="explorerLayout">
        <section className="panel">
          <div className="panelHead">
            <h2>Daftar Database</h2>
            <span className="muted smallText">{visibleDbs.length} database</span>
          </div>
          <div className="searchBox compactSearch">
            <Icon name="search" size={15} />
            <input
              data-shortcut-search={!selectedTable ? "true" : undefined}
              aria-label="Cari nama database atau server"
              placeholder="Cari nama database atau server…"
              value={dbSearch}
              onChange={e => setDbSearch(e.target.value)}
            />
            {dbSearch && (
              <button
                type="button"
                className="inputClearBtn"
                aria-label="Hapus pencarian database"
                title="Hapus pencarian database"
                onClick={() => setDbSearch("")}
              >
                <Icon name="x" size={14} />
              </button>
            )}
          </div>
          {visibleDbs.length === 0 ? (
            <Empty
              title="Database tidak ditemukan"
              desc="Ubah kata kunci pencarian atau jalankan discovery pada menu Koneksi."
            />
          ) : (
            <div className="dbList">
              {visibleDbs.map(d => (
                <button
                  type="button"
                  className={`dbListItem ${selectedDb?.id === d.id ? "selected" : ""}`}
                  key={d.id}
                  onClick={() => onSelectDb(d)}
                >
                  <Icon name="database" />
                  <span className="listItemMeta">
                    <span className="dbCardTitle">
                      <span
                        className={`statusDot ${d.connection_status || "disconnected"}`}
                        aria-hidden="true"
                      />
                      <b>{d.schema_name}</b>
                    </span>
                    <small>{d.connection_name}</small>
                  </span>
                  <Icon name="chevron" />
                </button>
              ))}
            </div>
          )}
        </section>

        <section className="panel">
          <div className="panelHead">
            <h2>{selectedDb ? selectedDb.schema_name : "Daftar Tabel"}</h2>
            <span className="muted smallText">
              {tableListSearch.trim()
                ? `${visibleTables.length} dari ${tables.length} objek`
                : `${tables.length} objek`}
            </span>
          </div>
          {selectedDb && tables.length > 0 && (
            <div className="searchBox compactSearch">
              <Icon name="search" size={15} />
              <input
                aria-label="Cari nama tabel atau view"
                placeholder="Cari nama tabel atau view…"
                value={tableListSearch}
                onChange={e => setTableListSearch(e.target.value)}
              />
              {tableListSearch && (
                <button
                  type="button"
                  className="inputClearBtn"
                  aria-label="Hapus pencarian daftar tabel"
                  title="Hapus pencarian daftar tabel"
                  onClick={() => setTableListSearch("")}
                >
                  <Icon name="x" size={14} />
                </button>
              )}
            </div>
          )}
          {!selectedDb ? (
            <Empty
              title="Pilih database"
              desc="Daftar tabel pada database terpilih akan muncul di sini."
            />
          ) : tables.length === 0 ? (
            <Empty
              title="Tidak ada tabel"
              desc="Database belum memiliki tabel atau discovery belum dijalankan."
            />
          ) : visibleTables.length === 0 ? (
            <Empty
              title="Tabel tidak cocok"
              desc="Ubah kata kunci pencarian nama tabel."
            />
          ) : (
            <div className="tableList">
              {baseTables.length > 0 && (
                <>
                  <div className="tableGroupHeading">Tabel ({baseTables.length})</div>
                  {baseTables.map(t => (
                    <button
                      type="button"
                      className={`tableListItem ${selectedTable?.id === t.id ? "selected" : ""}`}
                      key={t.id}
                      onClick={() => onSelectTable(t)}
                    >
                      <Icon name="table" />
                      <span className="listItemMeta">
                        <b>{t.table_name}</b>
                        <small>
                          <span className="typePill base">TABEL</span>
                        </small>
                      </span>
                      <Icon name="chevron" />
                    </button>
                  ))}
                </>
              )}

              {viewTables.length > 0 && (
                <>
                  <div className="tableGroupHeading">View ({viewTables.length})</div>
                  {viewTables.map(t => (
                    <button
                      type="button"
                      className={`tableListItem ${selectedTable?.id === t.id ? "selected" : ""}`}
                      key={t.id}
                      onClick={() => onSelectTable(t)}
                    >
                      <Icon name="layers" size={16} />
                      <span className="listItemMeta">
                        <b>{t.table_name}</b>
                        <small>
                          <span className="typePill view">VIEW</span>
                        </small>
                      </span>
                      <Icon name="chevron" />
                    </button>
                  ))}
                </>
              )}
            </div>
          )}
        </section>
      </div>

      {selectedTable && (
        <section className="panel dataPanel">
          <div className="panelHead">
            <div>
              <div className="tableTitleRow">
                <h2>{selectedTable.table_name}</h2>
                {selectedTable.table_type && (
                  <span
                    className={`typePill ${
                      String(selectedTable.table_type).toUpperCase() === "VIEW" ? "view" : "base"
                    }`}
                  >
                    {String(selectedTable.table_type).toUpperCase() === "VIEW" ? "VIEW" : "TABEL"}
                  </span>
                )}
                {dataAgeLabel && <span className="dataAgeChip">Usia: {dataAgeLabel}</span>}
              </div>
              <p className="muted">
                Pratinjau baca-saja · {refreshSubtitle}
                {tableData.fetchedAt
                  ? ` · Diperbarui ${new Date(tableData.fetchedAt).toLocaleTimeString("id-ID")} ${formatLocalTzLabel(new Date(tableData.fetchedAt))}`
                  : ""}
                {tableData.serverTimeZone ? ` · Zona DB: ${tableData.serverTimeZone}` : ""}
                {activeSortBy ? ` · Urut: ${activeSortBy} (${activeSortDir.toUpperCase()})` : ""}
                {tableData.rowCountSource === "view_exact" &&
                tableData.estimatedRows !== null &&
                tableData.estimatedRows !== undefined
                  ? ` · ${Number(tableData.estimatedRows).toLocaleString("id-ID")} total baris (view)`
                  : tableData.estimatedRows !== null && tableData.estimatedRows !== undefined
                    ? ` · ~${Number(tableData.estimatedRows).toLocaleString("id-ID")} perkiraan total baris`
                    : tableData.rowCountSource === "view_unavailable"
                      ? " · View (jumlah baris tidak tersedia)"
                      : ""}
              </p>
            </div>
            <div className="rowActions">
              <button type="button" className="secondary" onClick={toggleStructure}>
                <Icon name="layers" size={15} /> {showStructure ? "Tutup Struktur & Kamus" : "Struktur & Kamus"}
              </button>
              <button type="button" className="secondary" onClick={onRefreshTable}>
                <Icon name="refresh" /> Muat ulang
              </button>
            </div>
          </div>

          {showStructure && (
            <div className="structurePanel">
              {structureLoading ? (
                <p className="muted smallText">Memuat struktur kolom, relasi FK, dan kamus data…</p>
              ) : structureErr ? (
                <div className="error" role="alert">{structureErr}</div>
              ) : (
                <>
                  <div className="dictBox">
                    <div className="dictBoxHead">
                      <div>
                        <b>
                          <Icon name="book" size={14} /> Kamus Tabel &amp; Relasi
                        </b>
                        <p className="muted smallText">
                          {tableDictEntry?.description ||
                            structureMeta?.table?.table_comment ||
                            "Belum ada deskripsi objek tabel/view."}
                        </p>
                        {tableDictEntry?.metric_formula && (
                          <p className="smallText monoCell">
                            Definisi / Rumus: {tableDictEntry.metric_formula}
                          </p>
                        )}
                      </div>
                      {isAdmin && (
                        <button
                          type="button"
                          className="secondary smallButton"
                          onClick={() => startEditDictionary("")}
                        >
                          <Icon name="edit" size={13} /> Edit Kamus Tabel
                        </button>
                      )}
                    </div>

                    {structureMeta?.referencedBy?.length > 0 && (
                      <div className="relationChips">
                        <span className="muted smallText">Direferensikan oleh:</span>
                        {structureMeta.referencedBy.map(rel => (
                          <button
                            type="button"
                            key={`${rel.sourceTable}:${rel.sourceColumn}`}
                            className="fkRelChip"
                            disabled={!rel.sourceTableId}
                            onClick={() =>
                              rel.sourceTableId &&
                              onNavigateFk?.({
                                targetDatabaseId: rel.sourceDatabaseId,
                                targetTableId: rel.sourceTableId,
                                targetTable: rel.sourceTable,
                                targetColumn: rel.sourceColumn
                              }, "")
                            }
                          >
                            <Icon name="link" size={12} /> {rel.sourceTable}.{rel.sourceColumn}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  {editingDict && (
                    <form className="dictForm" onSubmit={submitDictionary}>
                      <div className="dictFormHead">
                        <b>
                          Edit Kamus Data:{" "}
                          {editingDict.columnName ? `Kolom ${editingDict.columnName}` : `Tabel ${selectedTable.table_name}`}
                        </b>
                        <button
                          type="button"
                          className="iconButton"
                          aria-label="Tutup editor kamus"
                          onClick={() => setEditingDict(null)}
                        >
                          <Icon name="x" size={14} />
                        </button>
                      </div>
                      <label>
                        <span>Deskripsi / Arti Kolom atau View</span>
                        <input
                          maxLength={1000}
                          placeholder="cth. Nilai pengukuran sensor mentah atau rata-rata per ruangan"
                          value={editingDict.description}
                          onChange={e =>
                            setEditingDict(prev => ({ ...prev, description: e.target.value }))
                          }
                        />
                      </label>
                      <div className="formGrid">
                        <label>
                          <span>Satuan (opsional)</span>
                          <input
                            maxLength={64}
                            placeholder="cth. °C, %RH, ppm"
                            value={editingDict.unit}
                            onChange={e =>
                              setEditingDict(prev => ({ ...prev, unit: e.target.value }))
                            }
                          />
                        </label>
                        <label>
                          <span>Formula / Sumber Metrik (opsional)</span>
                          <input
                            maxLength={500}
                            placeholder="cth. AVG(nilai_pengukuran) per lab & parameter"
                            value={editingDict.metricFormula}
                            onChange={e =>
                              setEditingDict(prev => ({ ...prev, metricFormula: e.target.value }))
                            }
                          />
                        </label>
                      </div>
                      {dictErr && <div className="error" role="alert">{dictErr}</div>}
                      <div className="rowActions">
                        <button type="submit" className="primary smallButton" disabled={dictBusy}>
                          {dictBusy ? "Menyimpan…" : "Simpan Kamus"}
                        </button>
                        <button
                          type="button"
                          className="secondary smallButton"
                          onClick={() => setEditingDict(null)}
                        >
                          Batal
                        </button>
                      </div>
                    </form>
                  )}

                  <div className="structureGrid">
                    {structureCols.map(c => {
                      const fk = structureFkByCol.get(c.COLUMN_NAME) || null;
                      const dict = structureDictMap[c.COLUMN_NAME] || null;
                      return (
                        <div className="structureItem" key={c.COLUMN_NAME}>
                          <div className="structureItemTop">
                            <b>
                              {c.COLUMN_NAME}
                              {c.COLUMN_KEY && <span className="keyBadge">{c.COLUMN_KEY}</span>}
                              {fk && fk.targetTableId ? (
                                <button
                                  type="button"
                                  className="fkRelChip"
                                  title={`Buka ${fk.targetTable}.${fk.targetColumn}`}
                                  onClick={() => onNavigateFk?.(fk, "")}
                                >
                                  FK → {fk.targetTable}.{fk.targetColumn}
                                </button>
                              ) : fk ? (
                                <span className="fkBadge">
                                  FK → {fk.targetTable}.{fk.targetColumn}
                                </span>
                              ) : null}
                            </b>
                            {isAdmin && (
                              <button
                                type="button"
                                className="textButton smallTextBtn"
                                onClick={() => startEditDictionary(c.COLUMN_NAME)}
                              >
                                Edit
                              </button>
                            )}
                          </div>
                          <small className="monoCell">
                            {c.COLUMN_TYPE || c.DATA_TYPE} · {c.IS_NULLABLE === "YES" ? "NULL" : "NOT NULL"}
                            {c.EXTRA ? ` · ${c.EXTRA}` : ""}
                          </small>
                          {(dict?.description || c.COLUMN_COMMENT || dict?.unit || dict?.metric_formula) && (
                            <small className="structureDoc">
                              {dict?.description || c.COLUMN_COMMENT}
                              {dict?.unit ? ` · Satuan: ${dict.unit}` : ""}
                              {dict?.metric_formula ? ` · Rumus: ${dict.metric_formula}` : ""}
                            </small>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
          )}

          <div className="toolbar">
            <div className="searchRow">
              <select
                className="filterSelect"
                aria-label="Pilih kolom pencarian"
                value={searchColumn}
                onChange={e => onChangeSearchColumn(e.target.value)}
              >
                <option value="">Semua Kolom</option>
                {(tableData.columns || []).map(colName => (
                  <option key={colName} value={colName}>
                    {colName}
                  </option>
                ))}
              </select>
              {onChangeSearchMode && (
                <select
                  className="filterSelect compactModeSelect"
                  aria-label="Mode pencarian"
                  value={searchMode}
                  onChange={e => onChangeSearchMode(e.target.value)}
                >
                  {SEARCH_MODE_OPTIONS.map(opt => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              )}
              <div className="searchBox">
                <Icon name="search" />
                <input
                  data-shortcut-search="true"
                  aria-label="Cari nilai di tabel"
                  placeholder="Cari nilai di tabel… (tekan /)"
                  value={tableSearchInput}
                  onChange={e => setTableSearchInput(e.target.value)}
                  onKeyDown={e => e.key === "Enter" && onApplySearchNow()}
                />
                {tableSearchInput && (
                  <button
                    type="button"
                    className="inputClearBtn"
                    aria-label="Hapus pencarian tabel"
                    title="Hapus pencarian tabel"
                    onClick={onClearTableSearch}
                  >
                    <Icon name="x" size={14} />
                  </button>
                )}
              </div>
              <button type="button" className="secondary" onClick={onApplySearchNow}>
                Cari
              </button>
            </div>
            <div className="rowActions">
              <label className="dateFilterLabel">
                Baris/hal
                <select
                  className="limitSelect"
                  aria-label="Jumlah baris per halaman"
                  value={String(limit)}
                  onChange={e => onChangeLimit(Number(e.target.value))}
                >
                  {PAGE_LIMIT_OPTIONS.map(opt => (
                    <option key={opt} value={String(opt)}>
                      {opt}
                    </option>
                  ))}
                </select>
              </label>
              <span className="muted smallText">Klik sel untuk detail baris · Shift+Klik header multi-urut</span>
            </div>
          </div>

          <FilterBuilder
            columns={tableData.columns}
            columnMeta={tableData.columnMeta}
            maskedColumns={tableData.maskedColumns || []}
            filters={filters}
            onChangeFilters={onChangeFilters}
          />

          <DataTable
            rows={tableData.rows}
            columns={tableData.columns}
            columnMeta={tableData.columnMeta}
            maskedColumns={tableData.maskedColumns || []}
            foreignKeys={tableData.foreignKeys || []}
            dictionaryEntries={tableData.dictionary || []}
            estimatedRows={tableData.estimatedRows ?? null}
            sortBy={activeSortBy}
            sortDir={activeSortDir}
            sortSpecs={sortSpecs}
            onSort={onSort}
            onNavigateFk={onNavigateFk}
            isStale={tableStale}
            loading={tableLoading}
            fetchedAt={tableData.fetchedAt}
            tableId={selectedTable.id}
            tableName={selectedTable.table_name}
            metricColumn={metricColumn}
            onChangeMetricColumn={onChangeMetricColumn}
            tableSummary={tableSummary}
            onExportFull={onExportFull}
            exporting={busyKey === "export"}
          />

          <div className="pagination">
            <button
              type="button"
              className="secondary"
              disabled={page <= 1}
              onClick={() => onChangePage(page - 1)}
            >
              Sebelumnya
            </button>
            <span className="muted smallText">Halaman {page}</span>
            <button
              type="button"
              className="secondary"
              disabled={!tableData.hasMore}
              onClick={() => onChangePage(page + 1)}
            >
              Berikutnya
            </button>
          </div>
        </section>
      )}
    </>
  );
}
