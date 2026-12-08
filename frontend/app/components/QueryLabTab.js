"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "./Icons";
import { DataTable } from "./DataTable";
import { Empty } from "./SharedUi";
import { request } from "../lib/api";
import { escapeCsvCell, formatCellValue } from "../lib/helpers.mjs";

function exportQueryLabCsv(columns = [], rows = []) {
  const header = columns.map(c => escapeCsvCell(c)).join(",");
  const body = rows.map(r => columns.map(c => escapeCsvCell(formatCellValue(r?.[c]))).join(","));
  const csv = "\uFEFF" + [header, ...body].join("\r\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `query-lab-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

function analyzeExplainRows(rows = []) {
  const warnings = [];
  let hasFullScan = false;
  let hasNoKey = false;
  let hasTempOrFilesort = false;

  for (const r of rows || []) {
    const scanType = String(r?.type || "").toUpperCase();
    const extra = String(r?.Extra || "");
    const usedKey = r?.key;
    if (scanType === "ALL") hasFullScan = true;
    if (!usedKey && scanType !== "CONST" && scanType !== "SYSTEM") hasNoKey = true;
    if (/Using temporary|Using filesort/i.test(extra)) hasTempOrFilesort = true;
  }

  if (hasFullScan) {
    warnings.push({
      level: "warn",
      text: "EXPLAIN: Terdeteksi Full Table Scan (type = ALL). Tambahkan kondisi WHERE pada kolom terindeks."
    });
  }
  if (hasNoKey) {
    warnings.push({
      level: "info",
      text: "EXPLAIN: Ada tahap query yang belum memakai index (key = NULL)."
    });
  }
  if (hasTempOrFilesort) {
    warnings.push({
      level: "info",
      text: "EXPLAIN: Terdeteksi Using filesort / temporary table pada ORDER BY atau GROUP BY."
    });
  }
  if (!warnings.length && rows.length > 0) {
    warnings.push({
      level: "ok",
      text: "EXPLAIN: Rencana eksekusi sudah memanfaatkan index dengan baik tanpa Full Table Scan."
    });
  }
  return warnings;
}

export function QueryLabTab({
  user,
  connections = [],
  databases = [],
  onTrackEvent
}) {
  const [selectedConnId, setSelectedConnId] = useState("");
  const [selectedSchema, setSelectedSchema] = useState("");
  const [hints, setHints] = useState([]);
  const [hintsLoading, setHintsLoading] = useState(false);

  const [sqlText, setSqlText] = useState("");
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState(null);
  const [err, setErr] = useState("");
  const [toast, setToast] = useState("");

  const [savedQueries, setSavedQueries] = useState([]);
  const [showSaveBar, setShowSaveBar] = useState(false);
  const [saveTitle, setSaveTitle] = useState("");
  const [saving, setSaving] = useState(false);
  const [history, setHistory] = useState([]);
  const [sideTab, setSideTab] = useState("schema");
  const [sortState, setSortState] = useState({ column: "", dir: "desc" });

  const abortRef = useRef(null);
  const editorRef = useRef(null);

  const connDatabases = useMemo(
    () => databases.filter(d => String(d.connection_id) === String(selectedConnId)),
    [databases, selectedConnId]
  );

  // Pick default connection
  useEffect(() => {
    if (!connections.length) {
      setSelectedConnId("");
      return;
    }
    const valid = connections.some(c => String(c.id) === String(selectedConnId));
    if (!valid) {
      const preferred = connections.find(c => c.status === "connected") || connections[0];
      setSelectedConnId(String(preferred.id));
    }
  }, [connections, selectedConnId]);

  // Pick default schema for selected connection
  useEffect(() => {
    if (!connDatabases.length) {
      setSelectedSchema("");
      setHints([]);
      return;
    }
    const valid = connDatabases.some(d => d.schema_name === selectedSchema);
    if (!valid) {
      setSelectedSchema(connDatabases[0].schema_name);
    }
  }, [connDatabases, selectedSchema]);

  // Load schema hints
  useEffect(() => {
    const dbObj = connDatabases.find(d => d.schema_name === selectedSchema);
    if (!dbObj) {
      setHints([]);
      return;
    }
    const controller = new AbortController();
    setHintsLoading(true);
    request(`/query/schema-hints?databaseId=${dbObj.id}`, { signal: controller.signal })
      .then(res => {
        const list = res?.tables || [];
        setHints(list);
        if (!sqlText.trim() && list[0]?.tableName) {
          setSqlText(`SELECT *\nFROM \`${list[0].tableName}\`\nLIMIT 50`);
        }
      })
      .catch(e => {
        if (e?.name === "AbortError" || e?.status === 401) return;
      })
      .finally(() => setHintsLoading(false));
    return () => controller.abort();
  }, [connDatabases, selectedSchema]);

  async function loadSavedQueries() {
    try {
      const res = await request("/query/saved");
      setSavedQueries(res?.queries || []);
    } catch {}
  }

  useEffect(() => {
    loadSavedQueries();
  }, []);

  function insertIntoEditor(snippet) {
    const el = editorRef.current;
    if (!el) {
      setSqlText(prev => (prev ? `${prev} ${snippet}` : snippet));
      return;
    }
    const start = el.selectionStart ?? sqlText.length;
    const end = el.selectionEnd ?? sqlText.length;
    const next = sqlText.slice(0, start) + snippet + sqlText.slice(end);
    setSqlText(next);
    setTimeout(() => {
      el.focus();
      const pos = start + snippet.length;
      el.setSelectionRange(pos, pos);
    }, 0);
  }

  async function executeSql(mode = "select") {
    if (!selectedConnId || !sqlText.trim()) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setRunning(true);
    setErr("");
    setSortState({ column: "", dir: "desc" });

    try {
      const res = await request("/query/execute", {
        method: "POST",
        body: JSON.stringify({
          connectionId: Number(selectedConnId),
          schemaName: selectedSchema,
          sql: sqlText,
          mode
        }),
        signal: controller.signal
      });
      setResult(res);
      setHistory(prev => [
        {
          id: `${Date.now()}`,
          mode,
          sql: sqlText.trim(),
          schemaName: selectedSchema,
          durationMs: res.durationMs,
          rowCount: res.rowCount,
          ranAt: new Date().toLocaleTimeString("id-ID")
        },
        ...prev.slice(0, 9)
      ]);
      onTrackEvent?.("query_lab_executed", selectedSchema || selectedConnId, {
        mode,
        rowCount: res.rowCount,
        durationMs: res.durationMs
      });
    } catch (e) {
      if (e?.name === "AbortError") {
        setErr("Eksekusi query dibatalkan (KILL QUERY dikirim ke server MySQL).");
      } else if (e?.status !== 401) {
        setErr(e.message);
      }
    } finally {
      setRunning(false);
    }
  }

  function handleCancelQuery() {
    abortRef.current?.abort();
  }

  async function handleSaveQuery(e) {
    e.preventDefault();
    if (!selectedConnId || !saveTitle.trim() || !sqlText.trim()) return;
    setSaving(true);
    setErr("");
    try {
      await request("/query/saved", {
        method: "POST",
        body: JSON.stringify({
          connectionId: Number(selectedConnId),
          schemaName: selectedSchema,
          title: saveTitle.trim(),
          sqlText
        })
      });
      setSaveTitle("");
      setShowSaveBar(false);
      setToast("Query berhasil disimpan.");
      await loadSavedQueries();
    } catch (e) {
      setErr(e.message);
    } finally {
      setSaving(false);
    }
  }

  async function handleDeleteSaved(id) {
    try {
      await request(`/query/saved/${id}`, { method: "DELETE" });
      setSavedQueries(prev => prev.filter(q => Number(q.id) !== Number(id)));
    } catch (e) {
      setErr(e.message);
    }
  }

  const explainAdvice = useMemo(
    () => (result?.mode === "explain" ? analyzeExplainRows(result.rows || []) : []),
    [result]
  );

  const sortedRows = useMemo(() => {
    const rows = result?.rows || [];
    if (!sortState.column || !rows.length) return rows;
    const col = sortState.column;
    const mult = sortState.dir === "asc" ? 1 : -1;
    return [...rows].sort((a, b) => {
      const av = a?.[col];
      const bv = b?.[col];
      if (av === null || av === undefined) return 1;
      if (bv === null || bv === undefined) return -1;
      const an = Number(av);
      const bn = Number(bv);
      if (Number.isFinite(an) && Number.isFinite(bn)) {
        return (an - bn) * mult;
      }
      return String(av).localeCompare(String(bv), "id") * mult;
    });
  }, [result?.rows, sortState]);

  function handleClientSort(colName) {
    setSortState(prev => ({
      column: colName,
      dir: prev.column === colName && prev.dir === "desc" ? "asc" : "desc"
    }));
  }

  return (
    <div className="queryLabWorkspace">
      <div className="pageHeading">
        <div>
          <p className="eyebrow">SQL READ-ONLY SANDBOX</p>
          <h1>Query Lab</h1>
          <p className="muted">
            Jalankan kueri ad-hoc <code>SELECT</code>, <code>WITH</code>, atau <code>EXPLAIN</code>{" "}
            secara baca-saja dengan proteksi PII anti-bypass dan batas maksimal 1.000 baris.
          </p>
        </div>
        <div className="queryTargetBar">
          <label className="analyticsField compactSelect">
            <span>Server Koneksi</span>
            <select
              value={selectedConnId}
              onChange={e => setSelectedConnId(e.target.value)}
            >
              {connections.map(c => (
                <option key={c.id} value={String(c.id)}>
                  {c.connection_name} ({c.status})
                </option>
              ))}
            </select>
          </label>
          <label className="analyticsField compactSelect">
            <span>Database Aktif</span>
            <select
              value={selectedSchema}
              disabled={!connDatabases.length}
              onChange={e => setSelectedSchema(e.target.value)}
            >
              {!connDatabases.length && <option value="">(Tanpa skema)</option>}
              {connDatabases.map(d => (
                <option key={d.id} value={d.schema_name}>
                  {d.schema_name}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      {!connections.length ? (
        <section className="panel">
          <Empty
            title="Belum ada koneksi server"
            desc="Tambahkan koneksi MySQL terlebih dahulu sebelum membuka Query Lab."
          />
        </section>
      ) : (
        <div className="queryLabSplit">
          <aside className="panel querySidePanel" aria-label="Referensi skema dan query tersimpan">
            <div className="segmentedWrap fullWidthSeg" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={sideTab === "schema"}
                className={`segBtn ${sideTab === "schema" ? "active" : ""}`}
                onClick={() => setSideTab("schema")}
              >
                Skema ({hints.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={sideTab === "saved"}
                className={`segBtn ${sideTab === "saved" ? "active" : ""}`}
                onClick={() => setSideTab("saved")}
              >
                Tersimpan ({savedQueries.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={sideTab === "history"}
                className={`segBtn ${sideTab === "history" ? "active" : ""}`}
                onClick={() => setSideTab("history")}
              >
                Riwayat ({history.length})
              </button>
            </div>

            {sideTab === "schema" && (
              <div className="schemaHintList">
                {hintsLoading ? (
                  <p className="muted smallText">Memuat daftar tabel &amp; kolom…</p>
                ) : hints.length === 0 ? (
                  <p className="muted smallText">Pilih database untuk melihat petunjuk skema.</p>
                ) : (
                  hints.map(tbl => (
                    <div key={tbl.id} className="schemaHintItem">
                      <button
                        type="button"
                        className="schemaTableBtn"
                        title={`Klik untuk menulis template SELECT dari ${tbl.tableName}`}
                        onClick={() =>
                          setSqlText(`SELECT *\nFROM \`${tbl.tableName}\`\nLIMIT 50`)
                        }
                      >
                        <Icon name="table" size={14} />
                        <b>{tbl.tableName}</b>
                      </button>
                      <div className="schemaColPills">
                        {tbl.columns.slice(0, 14).map(col => (
                          <button
                            key={col.name}
                            type="button"
                            className="schemaColChip"
                            title={`${col.name} (${col.type}) — klik untuk sisipkan`}
                            onClick={() => insertIntoEditor(`\`${col.name}\``)}
                          >
                            {col.name}
                          </button>
                        ))}
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}

            {sideTab === "saved" && (
              <div className="savedQueryList">
                {savedQueries.length === 0 ? (
                  <p className="muted smallText">
                    Belum ada query tersimpan. Klik tombol &ldquo;Simpan&rdquo; di toolbar editor.
                  </p>
                ) : (
                  savedQueries.map(sq => (
                    <div key={sq.id} className="savedQueryCard">
                      <button
                        type="button"
                        className="savedQuerySelectBtn"
                        onClick={() => {
                          setSelectedConnId(String(sq.connection_id));
                          if (sq.schema_name) setSelectedSchema(sq.schema_name);
                          setSqlText(sq.sql_text);
                        }}
                      >
                        <b>{sq.title}</b>
                        <small className="muted">
                          {sq.connection_name} · {sq.schema_name || "(default)"}
                        </small>
                      </button>
                      <button
                        type="button"
                        className="iconButton"
                        aria-label={`Hapus query ${sq.title}`}
                        title="Hapus query tersimpan"
                        onClick={() => handleDeleteSaved(sq.id)}
                      >
                        <Icon name="trash" size={14} />
                      </button>
                    </div>
                  ))
                )}
              </div>
            )}

            {sideTab === "history" && (
              <div className="savedQueryList">
                {history.length === 0 ? (
                  <p className="muted smallText">Belum ada eksekusi pada sesi ini.</p>
                ) : (
                  history.map(h => (
                    <button
                      key={h.id}
                      type="button"
                      className="savedQueryCard savedQuerySelectBtn"
                      onClick={() => setSqlText(h.sql)}
                    >
                      <b>
                        {h.mode.toUpperCase()} · {h.rowCount} baris ({h.durationMs} ms)
                      </b>
                      <small className="monoCell muted">
                        {h.ranAt} · {h.sql.slice(0, 70)}
                      </small>
                    </button>
                  ))
                )}
              </div>
            )}
          </aside>

          <div className="queryMainCol">
            <section className="panel queryEditorPanel">
              <label htmlFor="sql-lab-editor" className="muted smallText">
                Editor SQL Read-Only ({user?.role === "admin" ? "Admin" : "Mode Aman PII"}) — tekan{" "}
                <kbd>Ctrl+Enter</kbd> untuk menjalankan
              </label>
              <textarea
                id="sql-lab-editor"
                ref={editorRef}
                className="sqlTextarea"
                rows={7}
                value={sqlText}
                onChange={e => setSqlText(e.target.value)}
                onKeyDown={e => {
                  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                    e.preventDefault();
                    executeSql("select");
                  }
                }}
                placeholder="SELECT * FROM pengukuran ORDER BY waktu_ukur DESC LIMIT 50"
                spellCheck={false}
              />

              <div className="queryEditorActions">
                <div className="rowActions">
                  <button
                    type="button"
                    className="primary"
                    disabled={running || !sqlText.trim() || !selectedConnId}
                    onClick={() => executeSql("select")}
                  >
                    <Icon name="terminal" size={14} /> {running ? "Menjalankan…" : "Jalankan (Ctrl+Enter)"}
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    disabled={running || !sqlText.trim() || !selectedConnId}
                    onClick={() => executeSql("explain")}
                  >
                    EXPLAIN
                  </button>
                  {running && (
                    <button type="button" className="dangerButton" onClick={handleCancelQuery}>
                      Batal Query
                    </button>
                  )}
                </div>

                <button
                  type="button"
                  className="secondary"
                  disabled={!sqlText.trim()}
                  onClick={() => setShowSaveBar(v => !v)}
                >
                  <Icon name="bookmark" size={14} /> Simpan Query
                </button>
              </div>

              {showSaveBar && (
                <form className="saveQueryBar" onSubmit={handleSaveQuery}>
                  <input
                    required
                    minLength={2}
                    maxLength={120}
                    value={saveTitle}
                    onChange={e => setSaveTitle(e.target.value)}
                    placeholder="Judul query (mis. Suhu rata-rata per lab)"
                  />
                  <button type="submit" className="primary smallButton" disabled={saving}>
                    {saving ? "Menyimpan…" : "Simpan"}
                  </button>
                  <button
                    type="button"
                    className="secondary smallButton"
                    onClick={() => setShowSaveBar(false)}
                  >
                    Batal
                  </button>
                </form>
              )}

              {toast && (
                <div className="success banner" role="status">
                  <span>{toast}</span>
                  <button type="button" onClick={() => setToast("")}>
                    ×
                  </button>
                </div>
              )}

              {err && (
                <div className="error banner" role="alert">
                  <span>{err}</span>
                  <button type="button" onClick={() => setErr("")}>
                    ×
                  </button>
                </div>
              )}
            </section>

            {result && (
              <section className="panel queryResultPanel">
                <div className="panelHead">
                  <div className="queryMetaBadges">
                    <span className="typePill base">{result.mode.toUpperCase()}</span>
                    <span className="pill ok">{result.rowCount} baris</span>
                    <span className="pill">{result.durationMs} ms</span>
                    {result.truncated && (
                      <span className="pill warn">
                        Dipotong di batas {result.maxRows} baris
                      </span>
                    )}
                    {result.maskedColumns?.length > 0 && (
                      <span className="pill warn">
                        PII disamarkan: {result.maskedColumns.join(", ")}
                      </span>
                    )}
                  </div>
                  {result.columns?.length > 0 && result.rows?.length > 0 && (
                    <button
                      type="button"
                      className="secondary smallButton"
                      onClick={() => exportQueryLabCsv(result.columns, sortedRows)}
                    >
                      <Icon name="download" size={14} /> Ekspor CSV
                    </button>
                  )}
                </div>

                {explainAdvice.length > 0 && (
                  <div className="explainAdviceList">
                    {explainAdvice.map((adv, idx) => (
                      <div key={idx} className={`explainChip ${adv.level}`}>
                        {adv.text}
                      </div>
                    ))}
                  </div>
                )}

                <DataTable
                  rows={sortedRows}
                  columns={result.columns}
                  columnMeta={result.columnMeta}
                  maskedColumns={result.maskedColumns || []}
                  sortBy={sortState.column}
                  sortDir={sortState.dir}
                  onSort={handleClientSort}
                  loading={running}
                  tableName="query_lab_result"
                />
              </section>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
