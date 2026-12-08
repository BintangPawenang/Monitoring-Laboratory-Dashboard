"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "./Icons";
import { Empty, Stat } from "./SharedUi";
import { request } from "../lib/api";
import {
  computeChartDomain,
  escapeCsvCell,
  formatDeltaBadge,
  formatMetricNumber
} from "../lib/helpers.mjs";

const AGG_LABELS = {
  avg: "Rata-rata (AVG)",
  min: "Minimum (MIN)",
  max: "Maksimum (MAX)",
  sum: "Total (SUM)",
  count: "Jumlah Baris (COUNT)"
};

const GRANULARITY_LABELS = {
  hour: "Per Jam",
  day: "Harian",
  week: "Mingguan",
  month: "Bulanan"
};

function todayIsoDate(offsetDays = 0) {
  const dt = new Date(Date.now() + offsetDays * 86400000);
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, "0");
  const d = String(dt.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function buildBucketDateRange(bucket, granularity) {
  if (!bucket) return null;
  if (granularity === "hour") {
    const start = String(bucket);
    const end = start.length >= 13 ? `${start.slice(0, 13)}:59:59` : start;
    return { value: start, valueTo: end };
  }
  if (granularity === "week") {
    const dt = new Date(`${String(bucket).slice(0, 10)}T00:00:00Z`);
    if (Number.isNaN(dt.getTime())) return { value: bucket, valueTo: bucket };
    const endDt = new Date(dt.getTime() + 6 * 86400000);
    return {
      value: String(bucket).slice(0, 10),
      valueTo: endDt.toISOString().slice(0, 10)
    };
  }
  if (granularity === "month") {
    const m = /^(\d{4})-(\d{2})/.exec(String(bucket));
    if (!m) return { value: bucket, valueTo: bucket };
    const lastDay = new Date(Date.UTC(Number(m[1]), Number(m[2]), 0)).getUTCDate();
    return {
      value: `${m[1]}-${m[2]}-01`,
      valueTo: `${m[1]}-${m[2]}-${String(lastDay).padStart(2, "0")}`
    };
  }
  const day = String(bucket).slice(0, 10);
  return { value: day, valueTo: day };
}

function downloadAnalyticsCsv(data) {
  if (!data) return;
  const tableName = data?.meta?.table?.tableName || "analitik";
  const unit = data?.meta?.activeParameter?.unit || "";
  const lines = [];

  if (data.series?.length) {
    lines.push(["bagian", "periode", "nilai", "satuan", "jumlah_baris", "pelanggaran_ambang"].map(escapeCsvCell).join(","));
    for (const s of data.series) {
      lines.push(
        ["time_series", s.bucket, s.value ?? "", unit, s.count ?? 0, s.violationCount ?? 0]
          .map(escapeCsvCell)
          .join(",")
      );
    }
  }

  if (data.groups?.length) {
    if (lines.length) lines.push("");
    lines.push(["bagian", "kode_grup", "label", "nilai", "satuan", "jumlah_baris", "pelanggaran_ambang"].map(escapeCsvCell).join(","));
    for (const g of data.groups) {
      lines.push(
        ["group", g.key, g.label, g.value ?? "", unit, g.count ?? 0, g.violationCount ?? 0]
          .map(escapeCsvCell)
          .join(",")
      );
    }
  }

  if (data.zeroDataEntities?.length) {
    if (lines.length) lines.push("");
    lines.push(["bagian", "id_entitas", "label", "status"].map(escapeCsvCell).join(","));
    for (const z of data.zeroDataEntities) {
      lines.push(["zero_data", z.id, z.label, "Tidak ada data (0 baris)"].map(escapeCsvCell).join(","));
    }
  }

  const csvContent = "\uFEFF" + lines.join("\r\n");
  const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `analitik-${tableName}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export function AnalyticsTab({
  user = null,
  databases = [],
  onDrillDownTable,
  onOpenReportSnapshot,
  onTrackEvent
}) {
  const [selectedDbId, setSelectedDbId] = useState("");
  const [tables, setTables] = useState([]);
  const [tablesLoading, setTablesLoading] = useState(false);
  const [selectedTableId, setSelectedTableId] = useState("");

  const [agg, setAgg] = useState("avg");
  const [valueColumn, setValueColumn] = useState("");
  const [timeColumn, setTimeColumn] = useState("");
  const [granularity, setGranularity] = useState("day");
  const [groupBy, setGroupBy] = useState("");
  const [parameterId, setParameterId] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [comparePrevious, setComparePrevious] = useState(true);

  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const [viewMode, setViewMode] = useState("chart");
  const [hoveredPoint, setHoveredPoint] = useState(null);
  const [rollupBusy, setRollupBusy] = useState(false);
  const [rollupMsg, setRollupMsg] = useState("");

  const tablesAbortRef = useRef(null);
  const queryAbortRef = useRef(null);
  const reqSeqRef = useRef(0);

  // Sync default database
  useEffect(() => {
    if (!databases.length) {
      setSelectedDbId("");
      setTables([]);
      setSelectedTableId("");
      return;
    }
    const stillValid = databases.some(d => String(d.id) === String(selectedDbId));
    if (!stillValid) {
      const preferred =
        databases.find(d => d.connection_status === "connected") || databases[0];
      setSelectedDbId(String(preferred.id));
    }
  }, [databases, selectedDbId]);

  // Load tables for selected database
  useEffect(() => {
    if (!selectedDbId) return;
    tablesAbortRef.current?.abort();
    const controller = new AbortController();
    tablesAbortRef.current = controller;
    setTablesLoading(true);

    request(`/databases/${selectedDbId}/tables`, { signal: controller.signal })
      .then(list => {
        const rows = Array.isArray(list) ? list : [];
        setTables(rows);
        const preferred =
          rows.find(
            t =>
              t.table_type === "BASE TABLE" &&
              /(pengukuran|measurement|sensor_log|kalibrasi|reading|log)/i.test(t.table_name)
          ) ||
          rows.find(t => t.table_type === "BASE TABLE") ||
          rows[0] ||
          null;
        setSelectedTableId(preferred ? String(preferred.id) : "");
        setValueColumn("");
        setTimeColumn("");
        setGroupBy("");
        setParameterId("");
        setData(null);
      })
      .catch(e => {
        if (e?.name === "AbortError" || e?.status === 401) return;
        setErr(e.message);
      })
      .finally(() => {
        setTablesLoading(false);
      });

    return () => controller.abort();
  }, [selectedDbId]);

  async function runAnalyticsQuery({ refresh = false, overrides = {} } = {}) {
    const tblId = overrides.tableId ?? selectedTableId;
    if (!tblId) return;
    if (dateFrom && dateTo && dateFrom > dateTo) {
      setErr("Tanggal mulai (Dari) tidak boleh lebih besar dari tanggal akhir (Sampai).");
      return;
    }

    queryAbortRef.current?.abort();
    const controller = new AbortController();
    queryAbortRef.current = controller;
    const seq = ++reqSeqRef.current;

    const effAgg = overrides.agg ?? agg;
    const effValCol = overrides.valueColumn !== undefined ? overrides.valueColumn : valueColumn;
    const effTimeCol = overrides.timeColumn !== undefined ? overrides.timeColumn : timeColumn;
    const effGran = overrides.granularity ?? granularity;
    const effGroup = overrides.groupBy !== undefined ? overrides.groupBy : groupBy;
    const effParamId = overrides.parameterId !== undefined ? overrides.parameterId : parameterId;
    const effFrom = overrides.dateFrom !== undefined ? overrides.dateFrom : dateFrom;
    const effTo = overrides.dateTo !== undefined ? overrides.dateTo : dateTo;
    const effComp = overrides.comparePrevious !== undefined ? overrides.comparePrevious : comparePrevious;

    setLoading(true);
    setErr("");
    setHoveredPoint(null);

    try {
      const payload = {
        tableId: Number(tblId),
        agg: effAgg,
        valueColumn: effValCol || null,
        timeColumn: effTimeCol || null,
        granularity: effGran,
        groupBy: effGroup || null,
        parameterId: effParamId || null,
        dateFrom: effFrom || null,
        dateTo: effTo || null,
        comparePrevious: effComp,
        includeZeroEntities: true,
        refresh
      };
      const res = await request("/analytics/query", {
        method: "POST",
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      if (seq === reqSeqRef.current) {
        setData(res);
        if (res?.meta?.selected) {
          if (!effValCol && res.meta.selected.valueColumn) {
            setValueColumn(res.meta.selected.valueColumn);
          }
          if (!effTimeCol && res.meta.selected.timeColumn) {
            setTimeColumn(res.meta.selected.timeColumn);
          }
        }
        onTrackEvent?.("analytics_query_run", String(tblId), {
          agg: effAgg,
          granularity: effGran,
          hasGroupBy: Boolean(effGroup),
          unitGuarded: Boolean(res?.unitGuard?.triggered)
        });
      }
    } catch (e) {
      if (e?.name === "AbortError" || e?.status === 401) return;
      if (seq === reqSeqRef.current) {
        setErr(e.message);
      }
    } finally {
      if (seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }

  useEffect(() => {
    if (!selectedTableId) return;
    runAnalyticsQuery();
    return () => queryAbortRef.current?.abort();
  }, [
    selectedTableId,
    agg,
    valueColumn,
    timeColumn,
    granularity,
    groupBy,
    parameterId,
    dateFrom,
    dateTo,
    comparePrevious
  ]);

  const meta = data?.meta || null;
  const activeParam = meta?.activeParameter || null;
  const unit = activeParam?.unit || "";
  const availableParameters = meta?.availableParameters || [];
  const series = data?.series || [];
  const groups = data?.groups || [];
  const zeroDataEntities = data?.zeroDataEntities || [];
  const comparison = data?.comparison || null;
  const kpi = data?.kpi || null;

  const deltaBadge = useMemo(
    () =>
      comparison
        ? formatDeltaBadge(comparison.deltaAbs, comparison.deltaPct, unit)
        : null,
    [comparison, unit]
  );

  // SVG chart geometry
  const chartGeom = useMemo(() => {
    if (!series.length) return null;
    const width = 760;
    const height = 250;
    const pad = { left: 58, right: 24, top: 22, bottom: 38 };
    const innerW = width - pad.left - pad.right;
    const innerH = height - pad.top - pad.bottom;

    const minThr = activeParam?.minParam ?? null;
    const maxThr = activeParam?.maxParam ?? null;
    const domain = computeChartDomain(
      series.map(s => s.value),
      minThr,
      maxThr
    );
    const span = domain.max - domain.min || 1;
    const yFor = v => pad.top + ((domain.max - v) / span) * innerH;

    const points = series.map((pt, idx) => {
      const x =
        series.length === 1
          ? pad.left + innerW / 2
          : pad.left + (idx / (series.length - 1)) * innerW;
      const val = pt.value === null ? domain.min : Number(pt.value);
      const y = yFor(val);
      const outOfRange =
        (minThr !== null && val < minThr) || (maxThr !== null && val > maxThr);
      return {
        ...pt,
        idx,
        x: Number(x.toFixed(1)),
        y: Number(y.toFixed(1)),
        outOfRange: Boolean(pt.violationCount > 0 || outOfRange)
      };
    });

    const linePath = points
      .map((p, i) => `${i === 0 ? "M" : "L"} ${p.x} ${p.y}`)
      .join(" ");
    const baseLineY = Number((pad.top + innerH).toFixed(1));
    const areaPath =
      points.length > 1
        ? `${linePath} L ${points[points.length - 1].x} ${baseLineY} L ${points[0].x} ${baseLineY} Z`
        : "";

    const yTicks = [0, 0.333, 0.667, 1].map(frac => {
      const val = domain.max - frac * span;
      return {
        y: Number((pad.top + frac * innerH).toFixed(1)),
        label: formatMetricNumber(val)
      };
    });

    const xLabelStep = Math.max(1, Math.ceil(points.length / 6));
    const xTicks = points.filter(
      (_, i) => i === 0 || i === points.length - 1 || i % xLabelStep === 0
    );

    return {
      width,
      height,
      pad,
      points,
      linePath,
      areaPath,
      yTicks,
      xTicks,
      minThrY: minThr !== null && minThr !== undefined ? Number(yFor(minThr).toFixed(1)) : null,
      maxThrY: maxThr !== null && maxThr !== undefined ? Number(yFor(maxThr).toFixed(1)) : null,
      minThr,
      maxThr
    };
  }, [series, activeParam]);

  const maxGroupVal = useMemo(() => {
    const nums = groups.map(g => Math.abs(Number(g.value || 0)));
    return nums.length ? Math.max(...nums, 1) : 1;
  }, [groups]);

  function applyQuickRange(days) {
    if (!days) {
      setDateFrom("");
      setDateTo("");
      return;
    }
    setDateFrom(todayIsoDate(-(days - 1)));
    setDateTo(todayIsoDate(0));
  }

  function buildCommonDrillFilters() {
    const out = [];
    if (meta?.selected?.parameterColumn && meta?.selected?.parameterId) {
      out.push({
        column: meta.selected.parameterColumn,
        op: "eq",
        value: String(meta.selected.parameterId)
      });
    }
    return out;
  }

  function handleBucketDrillDown(pt) {
    if (!onDrillDownTable || !meta?.table || !meta?.selected?.timeColumn) return;
    const range = buildBucketDateRange(pt.bucket, granularity);
    const nextFilters = [...buildCommonDrillFilters()];
    if (range) {
      nextFilters.push({
        column: meta.selected.timeColumn,
        op: "between",
        value: range.value,
        valueTo: range.valueTo
      });
    }
    onTrackEvent?.("analytics_drilldown_clicked", meta.table.tableName, {
      source: "time_bucket",
      bucket: pt.bucket
    });
    onDrillDownTable({
      databaseId: meta.table.databaseId,
      tableId: meta.table.id,
      filters: nextFilters,
      sortBy: meta.selected.timeColumn,
      sortDir: "desc"
    });
  }

  function handleGroupDrillDown(grp) {
    if (!onDrillDownTable || !meta?.table || !meta?.selected?.groupBy) return;
    const nextFilters = [
      ...buildCommonDrillFilters(),
      { column: meta.selected.groupBy, op: "eq", value: grp.key }
    ];
    if (meta.selected.timeColumn && dateFrom && dateTo) {
      nextFilters.push({
        column: meta.selected.timeColumn,
        op: "between",
        value: dateFrom,
        valueTo: dateTo
      });
    }
    onTrackEvent?.("analytics_drilldown_clicked", meta.table.tableName, {
      source: "group_bar",
      groupKey: grp.key
    });
    onDrillDownTable({
      databaseId: meta.table.databaseId,
      tableId: meta.table.id,
      filters: nextFilters,
      sortBy: meta.selected.timeColumn || "",
      sortDir: "desc"
    });
  }

  return (
    <div className="analyticsWorkspace">
      <div className="pageHeading">
        <div>
          <p className="eyebrow">ANALITIK MONITORING</p>
          <h1>Analitik &amp; Visualisasi Tren</h1>
          <p className="muted">
            Agregasi sisi server yang aman terhadap satuan campuran, perbandingan periode, dan
            drill-down langsung ke baris mentah.
          </p>
        </div>
        <div className="rowActions">
          {onOpenReportSnapshot && (
            <button type="button" className="secondary" onClick={onOpenReportSnapshot}>
              <Icon name="printer" size={14} /> Laporan Snapshot
            </button>
          )}
          <button
            type="button"
            className="secondary"
            disabled={!data || data?.unitGuard?.triggered || (!series.length && !groups.length)}
            onClick={() => downloadAnalyticsCsv(data)}
          >
            <Icon name="download" size={14} /> Unduh CSV
          </button>
          {user?.role === "admin" && (
            <button
              type="button"
              className="secondary"
              disabled={!selectedTableId || rollupBusy}
              title="Bangun / segarkan cache agregasi rollup harian & per jam untuk tabel ini"
              onClick={async () => {
                if (!selectedTableId) return;
                setRollupBusy(true);
                setRollupMsg("");
                setErr("");
                try {
                  const res = await request("/analytics/rollup/refresh", {
                    method: "POST",
                    body: JSON.stringify({
                      tableId: Number(selectedTableId),
                      granularity: "both",
                      valueColumn: valueColumn || null
                    })
                  });
                  onTrackEvent?.("rollup_refreshed", String(selectedTableId), {
                    bucketsWritten: res.bucketsWritten
                  });
                  setRollupMsg(
                    res.skipped
                      ? res.reason
                      : `Rollup cache diperbarui (${res.bucketsWritten} bucket).`
                  );
                  await runAnalyticsQuery();
                } catch (e) {
                  setErr(e.message);
                } finally {
                  setRollupBusy(false);
                }
              }}
            >
              <Icon name="layers" size={14} /> {rollupBusy ? "Membangun…" : "Bangun Rollup Cache"}
            </button>
          )}
          <button
            type="button"
            className="primary"
            disabled={!selectedTableId || loading}
            onClick={() => runAnalyticsQuery({ refresh: true })}
          >
            <Icon name="refresh" size={14} /> {loading ? "Menghitung…" : "Hitung Ulang"}
          </button>
        </div>
      </div>

      {!databases.length ? (
        <section className="panel">
          <Empty
            title="Belum ada database tersedia"
            desc="Tambahkan koneksi MySQL terlebih dahulu agar dapat menjalankan analitik."
          />
        </section>
      ) : (
        <>
          <section className="panel analyticsControlsPanel" aria-label="Pengaturan kueri analitik">
            <div className="analyticsFilterGrid">
              <label className="analyticsField">
                <span>Database</span>
                <select
                  value={selectedDbId}
                  onChange={e => setSelectedDbId(e.target.value)}
                >
                  {databases.map(d => (
                    <option key={d.id} value={String(d.id)}>
                      {d.schema_name} ({d.connection_name})
                    </option>
                  ))}
                </select>
              </label>

              <label className="analyticsField">
                <span>Tabel</span>
                <select
                  value={selectedTableId}
                  disabled={tablesLoading || !tables.length}
                  onChange={e => {
                    setSelectedTableId(e.target.value);
                    setValueColumn("");
                    setTimeColumn("");
                    setGroupBy("");
                    setParameterId("");
                  }}
                >
                  {tables.map(t => (
                    <option key={t.id} value={String(t.id)}>
                      {t.table_name}
                    </option>
                  ))}
                </select>
              </label>

              <label className="analyticsField">
                <span>Agregasi</span>
                <select value={agg} onChange={e => setAgg(e.target.value)}>
                  {Object.entries(AGG_LABELS).map(([k, label]) => (
                    <option key={k} value={k}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="analyticsField">
                <span>Kolom Nilai</span>
                <select
                  value={valueColumn}
                  disabled={agg === "count" || !(meta?.numericColumns?.length)}
                  onChange={e => setValueColumn(e.target.value)}
                >
                  {!meta?.numericColumns?.length && <option value="">(Tidak ada numerik)</option>}
                  {(meta?.numericColumns || []).map(c => (
                    <option key={c.name} value={c.name}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>

              <label className="analyticsField">
                <span>Granularitas Waktu</span>
                <select
                  value={granularity}
                  disabled={!meta?.timeColumns?.length}
                  onChange={e => setGranularity(e.target.value)}
                >
                  {Object.entries(GRANULARITY_LABELS).map(([k, label]) => (
                    <option key={k} value={k}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="analyticsField">
                <span>Kelompokkan (Group By)</span>
                <select value={groupBy} onChange={e => setGroupBy(e.target.value)}>
                  <option value="">-- Tidak dikelompokkan --</option>
                  {(meta?.groupableColumns || []).map(c => (
                    <option key={c.name} value={c.name}>
                      {c.name}
                      {c.fkTargetTable ? ` (-> ${c.fkTargetTable})` : ""}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="analyticsSubToolbar">
              <div className="analyticsDateRow">
                <label className="dateFilterLabel">
                  Dari
                  <input
                    type="date"
                    className="dateInput"
                    value={dateFrom}
                    max={dateTo || undefined}
                    onChange={e => setDateFrom(e.target.value)}
                  />
                </label>
                <label className="dateFilterLabel">
                  Sampai
                  <input
                    type="date"
                    className="dateInput"
                    value={dateTo}
                    min={dateFrom || undefined}
                    onChange={e => setDateTo(e.target.value)}
                  />
                </label>
                <div className="presetBtnRow">
                  <button
                    type="button"
                    className="secondary smallButton"
                    onClick={() => applyQuickRange(7)}
                  >
                    7 Hari
                  </button>
                  <button
                    type="button"
                    className="secondary smallButton"
                    onClick={() => applyQuickRange(30)}
                  >
                    30 Hari
                  </button>
                  <button
                    type="button"
                    className="secondary smallButton"
                    onClick={() => applyQuickRange(0)}
                  >
                    Semua Data
                  </button>
                </div>
              </div>

              <label className="checkboxRow compactCheck">
                <input
                  type="checkbox"
                  className="checkboxInput"
                  checked={comparePrevious}
                  onChange={e => setComparePrevious(e.target.checked)}
                />
                <span>Bandingkan periode sebelumnya</span>
              </label>
            </div>

            {availableParameters.length > 0 && (
              <div className="paramPillBar">
                <span className="muted smallText">
                  Filter parameter (<code>{meta?.selected?.parameterColumn}</code>):
                </span>
                {availableParameters.map(p => {
                  const active = String(parameterId || meta?.selected?.parameterId || "") === p.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      className={`paramPillBtn ${active ? "active" : ""}`}
                      onClick={() => setParameterId(active && availableParameters.length > 1 ? "" : p.id)}
                    >
                      <span>{p.label}</span>
                      {p.unit && <b>({p.unit})</b>}
                      <small>{p.rowCount}</small>
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          {rollupMsg && (
            <div className="success banner" role="status">
              <span>{rollupMsg}</span>
              <button type="button" aria-label="Tutup pesan rollup" onClick={() => setRollupMsg("")}>
                ×
              </button>
            </div>
          )}

          {err && (
            <div className="error banner" role="alert">
              <span>{err}</span>
              <button type="button" aria-label="Tutup kesalahan" onClick={() => setErr("")}>
                ×
              </button>
            </div>
          )}

          {data?.unitGuard?.triggered ? (
            <section className="panel unitGuardPanel" role="status">
              <div className="unitGuardHead">
                <Icon name="alert" size={20} />
                <div>
                  <h3>Unit Guard Aktif — Pilih Satu Parameter Terlebih Dahulu</h3>
                  <p className="muted">{data.unitGuard.message}</p>
                </div>
              </div>
              <div className="unitGuardPills">
                {availableParameters
                  .filter(p => p.rowCount > 0)
                  .map(p => (
                    <button
                      key={p.id}
                      type="button"
                      className="primary smallButton"
                      onClick={() => setParameterId(p.id)}
                    >
                      Analisis {p.label} {p.unit ? `(${p.unit})` : ""} · {p.rowCount} baris
                    </button>
                  ))}
                <button
                  type="button"
                  className="secondary smallButton"
                  onClick={() => setAgg("count")}
                >
                  Hitung Volume Baris (COUNT) Saja
                </button>
              </div>
            </section>
          ) : (
            data && (
              <>
                <section className="stats analyticsKpiGrid">
                  <div className="statCard analyticsKpiCard">
                    <div className="statIcon">
                      <Icon name="chart" />
                    </div>
                    <span>
                      {agg.toUpperCase()}{" "}
                      {agg !== "count" && meta?.selected?.valueColumn
                        ? meta.selected.valueColumn
                        : "Baris"}
                    </span>
                    <b>
                      {kpi?.value !== null && kpi?.value !== undefined
                        ? `${formatMetricNumber(kpi.value)}${unit ? ` ${unit}` : ""}`
                        : "-"}
                    </b>
                    {deltaBadge ? (
                      <small className={`deltaBadge ${deltaBadge.direction}`}>
                        {deltaBadge.text} vs {comparison.previousLabel}
                      </small>
                    ) : (
                      <small className="statSub">
                        {activeParam
                          ? `${activeParam.label}${unit ? ` (${unit})` : ""}`
                          : `${meta?.table?.schemaName}.${meta?.table?.tableName}`}
                      </small>
                    )}
                  </div>

                  <Stat
                    label="Total Sampel"
                    value={(kpi?.rowCount ?? 0).toLocaleString("id-ID")}
                    sublabel={
                      data.durationMs !== undefined
                        ? `${data.durationMs} ms · ${
                            data.cacheSource === "rollup_cache" ? "Rollup Cache" : "Sumber Langsung"
                          }`
                        : ""
                    }
                    icon="database"
                  />

                  <Stat
                    label="Rentang Nilai (Min .. Maks)"
                    value={
                      kpi?.min !== null && kpi?.min !== undefined
                        ? `${formatMetricNumber(kpi.min)} .. ${formatMetricNumber(kpi.max)}${
                            unit ? ` ${unit}` : ""
                          }`
                        : "-"
                    }
                    sublabel={
                      activeParam &&
                      (activeParam.minParam !== null || activeParam.maxParam !== null)
                        ? `Ambang acuan: ${activeParam.minParam ?? "-"} .. ${
                            activeParam.maxParam ?? "-"
                          } ${unit}`
                        : "Tidak ada ambang batas parameter"
                    }
                    icon="trend"
                  />

                  <Stat
                    label="Pelanggaran Ambang"
                    value={String(kpi?.violationCount ?? 0)}
                    sublabel={
                      activeParam &&
                      (activeParam.minParam !== null || activeParam.maxParam !== null)
                        ? `${kpi?.violationRatePct ?? 0}% dari total sampel di luar ambang`
                        : "Pilih parameter berambang untuk deteksi"
                    }
                    icon="alert"
                    danger={Boolean(kpi?.violationCount > 0)}
                  />
                </section>

                <section className="panel">
                  <div className="panelHead">
                    <div>
                      <h2>
                        Tren {GRANULARITY_LABELS[granularity] || ""}
                        {activeParam ? ` · ${activeParam.label}` : ""}
                      </h2>
                      <p className="muted">
                        {meta?.selected?.timeColumn
                          ? `Berdasarkan kolom waktu ${meta.selected.timeColumn}. Klik titik data untuk membuka baris mentah di Explorer.`
                          : "Tabel ini tidak memiliki kolom timestamp/tanggal untuk grafik deret waktu."}
                      </p>
                    </div>
                    {series.length > 0 && (
                      <div className="segmentedWrap" role="group" aria-label="Mode tampilan tren">
                        <button
                          type="button"
                          className={`segBtn ${viewMode === "chart" ? "active" : ""}`}
                          onClick={() => setViewMode("chart")}
                        >
                          Grafik SVG
                        </button>
                        <button
                          type="button"
                          className={`segBtn ${viewMode === "table" ? "active" : ""}`}
                          onClick={() => setViewMode("table")}
                        >
                          Tabel Data
                        </button>
                      </div>
                    )}
                  </div>

                  {series.length === 0 ? (
                    <Empty
                      title="Tidak ada titik waktu"
                      desc="Sesuaikan rentang tanggal atau pilih tabel yang memiliki kolom waktu."
                    />
                  ) : viewMode === "table" ? (
                    <div className="analyticsTableWrap">
                      <table className="reportTable">
                        <thead>
                          <tr>
                            <th>Periode ({meta?.selected?.timeColumn})</th>
                            <th>
                              {agg.toUpperCase()} {unit ? `(${unit})` : ""}
                            </th>
                            <th>Jumlah Baris</th>
                            <th>Pelanggaran Ambang</th>
                            <th>Aksi</th>
                          </tr>
                        </thead>
                        <tbody>
                          {series.map(pt => (
                            <tr key={pt.bucket}>
                              <td className="monoCell">{pt.bucket}</td>
                              <td className="numCell monoCell">
                                {formatMetricNumber(pt.value)} {unit}
                              </td>
                              <td className="numCell">{pt.count}</td>
                              <td className="numCell">
                                {pt.violationCount > 0 ? (
                                  <span className="pill bad">{pt.violationCount}</span>
                                ) : (
                                  "0"
                                )}
                              </td>
                              <td>
                                <button
                                  type="button"
                                  className="secondary smallButton"
                                  onClick={() => handleBucketDrillDown(pt)}
                                >
                                  Lihat Baris
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    chartGeom && (
                      <div className="svgChartCard">
                        <div className="chartReadoutStrip">
                          {hoveredPoint ? (
                            <span>
                              <b>{hoveredPoint.bucket}</b> · Nilai:{" "}
                              <b className="monoCell">
                                {formatMetricNumber(hoveredPoint.value)}
                                {unit ? ` ${unit}` : ""}
                              </b>{" "}
                              · {hoveredPoint.count} sampel
                              {hoveredPoint.violationCount > 0 && (
                                <span className="badText">
                                  {" "}
                                  · {hoveredPoint.violationCount} di luar ambang
                                </span>
                              )}
                            </span>
                          ) : (
                            <span className="muted">
                              Arahkan kursor atau klik titik pada grafik untuk melihat rincian &amp;
                              drill-down ke tabel mentah.
                            </span>
                          )}
                        </div>
                        <svg
                          className="analyticsTrendSvg"
                          viewBox={`0 0 ${chartGeom.width} ${chartGeom.height}`}
                          role="img"
                          aria-label={`Grafik tren ${meta?.table?.tableName || "analitik"} (${series.length} titik)`}
                        >
                          {chartGeom.yTicks.map((yt, i) => (
                            <g key={i}>
                              <line
                                x1={chartGeom.pad.left}
                                y1={yt.y}
                                x2={chartGeom.width - chartGeom.pad.right}
                                y2={yt.y}
                                className="chartGridLine"
                              />
                              <text
                                x={chartGeom.pad.left - 8}
                                y={yt.y + 4}
                                textAnchor="end"
                                className="chartAxisLabel"
                              >
                                {yt.label}
                              </text>
                            </g>
                          ))}

                          {chartGeom.minThrY !== null && (
                            <g>
                              <line
                                x1={chartGeom.pad.left}
                                y1={chartGeom.minThrY}
                                x2={chartGeom.width - chartGeom.pad.right}
                                y2={chartGeom.minThrY}
                                className="chartThresholdLine"
                              />
                              <text
                                x={chartGeom.width - chartGeom.pad.right}
                                y={chartGeom.minThrY - 4}
                                textAnchor="end"
                                className="chartThresholdLabel"
                              >
                                Min {chartGeom.minThr} {unit}
                              </text>
                            </g>
                          )}

                          {chartGeom.maxThrY !== null && (
                            <g>
                              <line
                                x1={chartGeom.pad.left}
                                y1={chartGeom.maxThrY}
                                x2={chartGeom.width - chartGeom.pad.right}
                                y2={chartGeom.maxThrY}
                                className="chartThresholdLine"
                              />
                              <text
                                x={chartGeom.width - chartGeom.pad.right}
                                y={chartGeom.maxThrY - 4}
                                textAnchor="end"
                                className="chartThresholdLabel"
                              >
                                Maks {chartGeom.maxThr} {unit}
                              </text>
                            </g>
                          )}

                          {chartGeom.areaPath && (
                            <path d={chartGeom.areaPath} className="chartAreaFill" />
                          )}
                          <path d={chartGeom.linePath} className="chartLinePath" />

                          {chartGeom.xTicks.map(xt => (
                            <text
                              key={`x-${xt.idx}`}
                              x={xt.x}
                              y={chartGeom.height - 10}
                              textAnchor="middle"
                              className="chartAxisLabel"
                            >
                              {xt.bucket.length > 10 ? xt.bucket.slice(5, 16) : xt.bucket}
                            </text>
                          ))}

                          {chartGeom.points.map(pt => (
                            <circle
                              key={`pt-${pt.idx}`}
                              cx={pt.x}
                              cy={pt.y}
                              r={hoveredPoint?.idx === pt.idx ? 6 : 4.2}
                              tabIndex={0}
                              role="button"
                              aria-label={`${pt.bucket}: ${formatMetricNumber(pt.value)} ${unit}, ${pt.count} baris`}
                              className={`chartPoint ${pt.outOfRange ? "violation" : ""}`}
                              onMouseEnter={() => setHoveredPoint(pt)}
                              onFocus={() => setHoveredPoint(pt)}
                              onClick={() => handleBucketDrillDown(pt)}
                              onKeyDown={e => {
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  handleBucketDrillDown(pt);
                                }
                              }}
                            >
                              <title>
                                {`${pt.bucket}: ${formatMetricNumber(pt.value)} ${unit} (${pt.count} baris)`}
                              </title>
                            </circle>
                          ))}
                        </svg>
                      </div>
                    )
                  )}
                </section>

                {groupBy && (
                  <section className="panel">
                    <div className="panelHead">
                      <div>
                        <h2>Peringkat per {groupBy}</h2>
                        <p className="muted">
                          Menampilkan entitas yang memiliki data aktif ({groups.length} grup).
                          Entitas tanpa baris dipisahkan di bawah.
                        </p>
                      </div>
                    </div>

                    {groups.length === 0 ? (
                      <Empty
                        title="Belum ada grup dengan data"
                        desc="Coba perluas rentang tanggal atau ubah kolom pengelompokan."
                      />
                    ) : (
                      <div className="barRankingList">
                        {groups.map(g => {
                          const widthPct = Math.max(
                            4,
                            Math.min(100, (Math.abs(Number(g.value || 0)) / maxGroupVal) * 100)
                          );
                          return (
                            <button
                              key={g.key}
                              type="button"
                              className="barRankRow"
                              onClick={() => handleGroupDrillDown(g)}
                            >
                              <div className="barRankLabelWrap">
                                <b>{g.label}</b>
                                <small className="monoCell">
                                  ID: {g.key} · {g.count} baris
                                </small>
                              </div>
                              <div className="barTrack">
                                <div
                                  className={`barFill ${g.violationCount > 0 ? "danger" : ""}`}
                                  style={{ width: `${widthPct.toFixed(1)}%` }}
                                />
                              </div>
                              <div className="barValueCell monoCell">
                                <b>
                                  {formatMetricNumber(g.value)}
                                  {unit ? ` ${unit}` : ""}
                                </b>
                                {g.violationCount > 0 && (
                                  <span className="pill bad">{g.violationCount} batas</span>
                                )}
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {zeroDataEntities.length > 0 && (
                      <div className="zeroDataSection">
                        <h4>
                          Entitas Tanpa Data pada Periode Ini ({zeroDataEntities.length})
                        </h4>
                        <p className="muted smallText">
                          Dipisahkan dari grafik nilai agar ketiadaan data tidak terbaca sebagai nilai 0.
                        </p>
                        <div className="zeroChipWrap">
                          {zeroDataEntities.map(z => (
                            <span key={z.id} className="zeroEntityChip">
                              {z.label} <small>(#{z.id})</small>
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                  </section>
                )}
              </>
            )
          )}
        </>
      )}
    </div>
  );
}
