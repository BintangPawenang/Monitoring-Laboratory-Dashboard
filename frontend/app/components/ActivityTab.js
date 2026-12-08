import { useEffect, useRef, useState } from "react";
import { Icon } from "./Icons";
import { Empty } from "./SharedUi";
import { request } from "../lib/api";
import {
  computeActivityPollMs,
  escapeCsvCell,
  formatLocalTzLabel,
  validateActivityDateRange
} from "../lib/helpers.mjs";

const ACTION_OPTIONS = [
  "",
  "LOGIN",
  "LOGIN_FAILED",
  "LOGOUT",
  "CHANGE_PASSWORD",
  "ADD_CONNECTION",
  "UPDATE_CONNECTION",
  "TEST_CONNECTION",
  "DISCOVER_CONNECTION",
  "DELETE_CONNECTION",
  "SERVER_DOWN",
  "SERVER_RECOVERED",
  "EXPORT_TABLE",
  "CREATE_USER",
  "UPDATE_USER_STATUS",
  "UPDATE_USER_ROLE",
  "UPDATE_USER_ACCESS",
  "ADMIN_RESET_PASSWORD",
  "DELETE_USER",
  "ALARM_ACKNOWLEDGED",
  "QUERY_LAB_EXECUTE",
  "VIEW_SENSITIVE_TABLE",
  "UPDATE_DATA_DICTIONARY",
  "DATA_QUALITY_SCAN",
  "REFRESH_ANALYTICS_ROLLUP"
];

function exportActivityCsv(rows) {
  const header = ["id", "waktu", "username", "aksi", "connection_id", "detail"].map(escapeCsvCell).join(",");
  const body = rows.map(r =>
    [
      r.id,
      r.created_at,
      r.username || "Sistem",
      r.action,
      r.connection_id ?? "",
      typeof r.details === "string" ? r.details : r.details ? JSON.stringify(r.details) : ""
    ]
      .map(escapeCsvCell)
      .join(",")
  );
  const csvContent = "\uFEFF" + [header, ...body].join("\r\n");
  const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `activity-log-${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export function ActivityTab({ isVisible, isPaused, pollIntervalMs }) {
  const [rows, setRows] = useState([]);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [err, setErr] = useState("");
  const [actionFilter, setActionFilter] = useState("");
  const [usernameInput, setUsernameInput] = useState("");
  const [appliedUsername, setAppliedUsername] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [obsMetrics, setObsMetrics] = useState(null);
  const [obsLoading, setObsLoading] = useState(false);

  const inFlightRef = useRef(false);
  const abortRef = useRef(null);
  const reqSeqRef = useRef(0);

  async function loadObservability() {
    setObsLoading(true);
    try {
      const res = await request("/observability/metrics");
      setObsMetrics(res);
    } catch {
      // Ignore transient errors in secondary observability panel
    } finally {
      setObsLoading(false);
    }
  }

  async function loadActivity({
    p = page,
    action = actionFilter,
    username = appliedUsername,
    from = fromDate,
    to = toDate
  } = {}) {
    const rangeErr = validateActivityDateRange(from, to);
    if (rangeErr) {
      abortRef.current?.abort();
      inFlightRef.current = false;
      setErr(rangeErr);
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++reqSeqRef.current;
    inFlightRef.current = true;
    try {
      setErr("");
      const params = new URLSearchParams({
        page: String(p),
        limit: "50",
        tzOffset: String(new Date().getTimezoneOffset())
      });
      if (action) params.set("action", action);
      if (username) params.set("username", username);
      if (from) params.set("from", from);
      if (to) params.set("to", to);
      const res = await request(`/activity?${params.toString()}`, { signal: controller.signal });
      if (seq === reqSeqRef.current) {
        if (Array.isArray(res)) {
          setRows(res);
          setHasMore(false);
        } else {
          setRows(res.rows || []);
          setPage(res.page || p);
          setHasMore(Boolean(res.hasMore));
        }
      }
    } catch (e) {
      if (e?.name === "AbortError" || e?.status === 401) return;
      if (seq === reqSeqRef.current) {
        setErr(e.message);
      }
    } finally {
      if (seq === reqSeqRef.current) {
        inFlightRef.current = false;
      }
    }
  }

  useEffect(() => {
    if (usernameInput === appliedUsername) return;
    const t = setTimeout(() => {
      setPage(1);
      setAppliedUsername(usernameInput);
    }, 350);
    return () => clearTimeout(t);
  }, [usernameInput, appliedUsername]);

  useEffect(() => {
    loadObservability();
  }, []);

  useEffect(() => {
    loadActivity({ p: page, action: actionFilter, username: appliedUsername, from: fromDate, to: toDate });
    return () => {
      abortRef.current?.abort();
    };
  }, [page, actionFilter, appliedUsername, fromDate, toDate]);

  const activityPollMs = computeActivityPollMs(pollIntervalMs);
  const pollingEnabled = Boolean(isVisible && !isPaused && activityPollMs > 0);

  useEffect(() => {
    if (!pollingEnabled) return;
    const timer = setInterval(() => {
      if (!inFlightRef.current) {
        loadActivity({ p: page, action: actionFilter, username: appliedUsername, from: fromDate, to: toDate });
      }
    }, activityPollMs);
    return () => clearInterval(timer);
  }, [pollingEnabled, activityPollMs, page, actionFilter, appliedUsername, fromDate, toDate]);

  const hasFilters = Boolean(actionFilter || usernameInput || fromDate || toDate);

  function resetFilters() {
    setActionFilter("");
    setUsernameInput("");
    setAppliedUsername("");
    setFromDate("");
    setToDate("");
    setPage(1);
  }

  return (
    <div className="activityStack">
      <section className="panel observabilityPanel" aria-label="Metrik performa dan observability">
        <div className="panelHead">
          <div>
            <h2>Observability &amp; Performa Sistem</h2>
            <p className="muted">
              Latensi runtime query (p50/p95), slow query, error rate, dan adopsi fitur 7 hari terakhir.
            </p>
          </div>
          <button
            type="button"
            className="secondary smallButton"
            disabled={obsLoading}
            onClick={loadObservability}
          >
            <Icon name="refresh" size={14} /> {obsLoading ? "Memuat…" : "Segarkan Metrik"}
          </button>
        </div>

        {obsMetrics ? (
          <>
            <div className="obsGrid">
              <div className="obsCard">
                <span>Latensi Query (p50 / p95)</span>
                <b className="monoCell">
                  {obsMetrics.runtime?.p50Ms ?? 0} ms / {obsMetrics.runtime?.p95Ms ?? 0} ms
                </b>
                <small>
                  Maks {obsMetrics.runtime?.maxMs ?? 0} ms ({obsMetrics.runtime?.sampleSize ?? 0} sampel)
                </small>
              </div>
              <div className="obsCard">
                <span>Slow Query (&ge; {obsMetrics.runtime?.slowQueryThresholdMs ?? 1000} ms)</span>
                <b className={obsMetrics.runtime?.slowQueryCount > 0 ? "warnText" : ""}>
                  {obsMetrics.runtime?.slowQueryCount ?? 0}
                </b>
                <small>Dari {obsMetrics.runtime?.totalQueries ?? 0} total kueri</small>
              </div>
              <div className="obsCard">
                <span>Error &amp; Batas Ekspor</span>
                <b>
                  {obsMetrics.runtime?.queryErrorCount ?? 0} error ·{" "}
                  {obsMetrics.runtime?.exportTruncatedCount ?? 0}/{obsMetrics.runtime?.exportCount ?? 0} terpotong
                </b>
                <small>Kueri gagal &amp; ekspor terpotong 5.000 baris</small>
              </div>
              <div className="obsCard">
                <span>Aset Analis Tersimpan</span>
                <b>
                  {obsMetrics.usage7d?.savedQueriesCount ?? 0} query ·{" "}
                  {obsMetrics.usage7d?.activeAckNotesCount ?? 0} catatan alarm
                </b>
                <small>Query Lab tersimpan &amp; catatan tindak lanjut aktif</small>
              </div>
              <div className="obsCard">
                <span>Rollup Cache &amp; Kualitas Data</span>
                <b>
                  {obsMetrics.rollupCache?.cachedTables ?? 0} tabel ·{" "}
                  {obsMetrics.rollupCache?.totalBuckets ?? 0} bucket
                </b>
                <small>
                  Monitor DQ: {obsMetrics.dataQuality?.lastScanTablesCount ?? 0} tabel terakhir dipindai
                </small>
              </div>
            </div>

            {obsMetrics.usage7d?.events?.length > 0 && (
              <div className="obsEventStrip">
                <span className="muted smallText">Penggunaan 7 hari:</span>
                {obsMetrics.usage7d.events.map(ev => (
                  <span key={ev.eventName} className="obsEventChip">
                    <code>{ev.eventName}</code>: <b>{ev.totalCount}</b> ({ev.uniqueUsers} akun)
                  </span>
                ))}
              </div>
            )}

            {obsMetrics.runtime?.recentSlowQueries?.length > 0 && (
              <div className="obsSlowList">
                <span className="muted smallText">Slow Query Terbaru:</span>
                <div className="obsSlowRows">
                  {obsMetrics.runtime.recentSlowQueries.slice(0, 5).map((sq, idx) => (
                    <div key={idx} className="obsSlowItem monoCell">
                      <span>{sq.endpoint}</span>
                      <b>{sq.durationMs} ms</b>
                      <small>
                        filter: {sq.filtersCount} · {sq.usedCursor ? "cursor" : "offset/scan"}
                      </small>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </>
        ) : (
          <p className="muted smallText">
            {obsLoading ? "Memuat metrik observability…" : "Metrik observability belum tersedia."}
          </p>
        )}
      </section>

      <section className="panel">
      <div className="panelHead">
        <div>
          <h2>Aktivitas Terbaru</h2>
          <p className="muted">
            Jejak audit login, pengelolaan koneksi, ekspor data, alarm, dan perubahan akun (waktu{" "}
            {formatLocalTzLabel()}).
          </p>
        </div>
        <div className="rowActions">
          <button
            type="button"
            className="secondary"
            disabled={!rows.length}
            onClick={() => exportActivityCsv(rows)}
            title="Ekspor halaman log aktivitas saat ini ke CSV"
          >
            <Icon name="download" size={15} /> Ekspor CSV
          </button>
          <button
            type="button"
            className="secondary"
            onClick={() =>
              loadActivity({ p: page, action: actionFilter, username: appliedUsername, from: fromDate, to: toDate })
            }
          >
            <Icon name="refresh" /> Muat ulang
          </button>
        </div>
      </div>

      <div className="activityFilters">
        <select
          className="filterSelect"
          aria-label="Filter jenis aktivitas"
          value={actionFilter}
          onChange={e => {
            setPage(1);
            setActionFilter(e.target.value);
          }}
        >
          <option value="">Semua Aksi</option>
          {ACTION_OPTIONS.filter(Boolean).map(opt => (
            <option key={opt} value={opt}>
              {opt}
            </option>
          ))}
        </select>

        <div className="searchBox compactFilter">
          <Icon name="search" size={15} />
          <input
            aria-label="Filter username"
            placeholder="Cari username / Sistem…"
            value={usernameInput}
            onChange={e => setUsernameInput(e.target.value)}
          />
          {usernameInput && (
            <button
              type="button"
              className="inputClearBtn"
              aria-label="Hapus filter username"
              onClick={() => {
                setUsernameInput("");
                setAppliedUsername("");
                setPage(1);
              }}
            >
              <Icon name="x" size={14} />
            </button>
          )}
        </div>

        <label className="dateFilterLabel">
          Dari
          <input
            type="date"
            className="dateInput"
            aria-label="Tanggal mulai"
            max={toDate || undefined}
            value={fromDate}
            onChange={e => {
              setPage(1);
              setFromDate(e.target.value);
            }}
          />
        </label>

        <label className="dateFilterLabel">
          Sampai
          <input
            type="date"
            className="dateInput"
            aria-label="Tanggal akhir"
            min={fromDate || undefined}
            value={toDate}
            onChange={e => {
              setPage(1);
              setToDate(e.target.value);
            }}
          />
        </label>

        {hasFilters && (
          <button type="button" className="secondary smallButton" onClick={resetFilters}>
            Reset Filter
          </button>
        )}
      </div>

      {err && <div className="error banner" role="alert">{err}</div>}
      {rows.length === 0 ? (
        <Empty title="Belum ada aktivitas" desc="Tidak ada log aktivitas yang cocok dengan filter." />
      ) : (
        rows.map(r => (
          <div className="serverRow" key={r.id}>
            <div className="serverIcon">
              <Icon name="activity" />
            </div>
            <div className="serverInfo">
              <b>
                {r.username || "Sistem"} · {r.action}
              </b>
              <small>
                {new Date(r.created_at).toLocaleString("id-ID")}
                {r.details
                  ? ` · ${typeof r.details === "string" ? r.details : JSON.stringify(r.details)}`
                  : ""}
              </small>
            </div>
          </div>
        ))
      )}

      {(page > 1 || hasMore) && (
        <div className="pagination">
          <button
            type="button"
            className="secondary"
            disabled={page <= 1}
            onClick={() => setPage(prev => Math.max(1, prev - 1))}
          >
            Sebelumnya
          </button>
          <span className="muted smallText">Halaman {page}</span>
          <button
            type="button"
            className="secondary"
            disabled={!hasMore}
            onClick={() => setPage(prev => prev + 1)}
          >
            Berikutnya
          </button>
        </div>
      )}
      </section>
    </div>
  );
}
