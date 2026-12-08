"use client";

import { useMemo, useState } from "react";
import { Icon } from "./Icons";
import { Empty } from "./SharedUi";
import { formatLocalTzLabel } from "../lib/helpers.mjs";

const CHECK_TYPE_LABELS = {
  all: "Semua",
  varchar_truncation: "VARCHAR Terpotong",
  interval_gap: "Jeda Pengiriman",
  timestamp_duplicate: "Duplikat Timestamp",
  null_spike: "Lonjakan NULL",
  threshold_violation: "Lewat Ambang Batas"
};

const SEVERITY_LABELS = {
  high: "TINGGI",
  medium: "SEDANG",
  low: "RENDAH"
};

export function DataQualityPanel({
  dataQuality = null,
  loading = false,
  isAdmin = false,
  onRefresh,
  onTriggerScan,
  onDrillDownTable
}) {
  const [activeType, setActiveType] = useState("all");

  const summary = dataQuality?.summary || {
    totalFindings: 0,
    highCount: 0,
    mediumCount: 0,
    affectedTables: 0
  };
  const findings = dataQuality?.findings || [];
  const lastChecked = dataQuality?.lastCheckedAt
    ? `${new Date(dataQuality.lastCheckedAt).toLocaleTimeString("id-ID")} ${formatLocalTzLabel(
        new Date(dataQuality.lastCheckedAt)
      )}`
    : null;

  const filteredFindings = useMemo(() => {
    if (activeType === "all") return findings;
    return findings.filter(f => f.checkType === activeType);
  }, [findings, activeType]);

  const typeCounts = useMemo(() => {
    const counts = { all: findings.length };
    for (const f of findings) {
      counts[f.checkType] = (counts[f.checkType] || 0) + 1;
    }
    return counts;
  }, [findings]);

  return (
    <section className="panel dataQualityPanel" aria-label="Monitor kualitas data otomatis">
      <div className="panelHead">
        <div>
          <h2>Monitor Kualitas Data Otomatis</h2>
          <p className="muted">
            Deteksi baca-saja otomatis untuk kolom teks terpotong, jeda telemetri &gt;
            {dataQuality?.gapThresholdSec ?? 15} dtk, duplikat timestamp, lonjakan NULL (&ge;
            {dataQuality?.nullSpikePct ?? 20}%), dan pelanggaran ambang parameter
            {lastChecked ? ` · Terakhir dipindai ${lastChecked}` : ""}.
          </p>
        </div>
        <div className="rowActions">
          {onRefresh && (
            <button
              type="button"
              className="secondary smallButton"
              disabled={loading}
              onClick={onRefresh}
            >
              <Icon name="refresh" size={14} /> {loading ? "Memindai…" : "Muat Ulang"}
            </button>
          )}
          {isAdmin && onTriggerScan && (
            <button
              type="button"
              className="primary smallButton"
              disabled={loading}
              onClick={onTriggerScan}
            >
              <Icon name="shield" size={14} /> Pindai Kualitas Data
            </button>
          )}
        </div>
      </div>

      {!dataQuality && loading ? (
        <div className="dqSummaryStrip">
          <div className="skeletonCard" />
          <div className="skeletonCard" />
          <div className="skeletonCard" />
        </div>
      ) : (
        <>
          <div className="dqSummaryStrip">
            <div className="dqMiniCard">
              <span>Total Temuan</span>
              <b>{summary.totalFindings}</b>
              <small>Dari {summary.affectedTables} tabel terdampak</small>
            </div>
            <div className="dqMiniCard">
              <span>Prioritas Tinggi</span>
              <b className={summary.highCount > 0 ? "badText" : ""}>{summary.highCount}</b>
              <small>Butuh pemeriksaan segera</small>
            </div>
            <div className="dqMiniCard">
              <span>Prioritas Sedang</span>
              <b className={summary.mediumCount > 0 ? "warnText" : ""}>{summary.mediumCount}</b>
              <small>Anomali peringatan</small>
            </div>
          </div>

          {findings.length > 0 && (
            <div className="dqFilterBar" role="tablist" aria-label="Filter jenis temuan kualitas data">
              {Object.entries(CHECK_TYPE_LABELS).map(([key, label]) => {
                const count = typeCounts[key] || 0;
                if (key !== "all" && count === 0) return null;
                return (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={activeType === key}
                    className={`paramPillBtn ${activeType === key ? "active" : ""}`}
                    onClick={() => setActiveType(key)}
                  >
                    <span>{label}</span>
                    <small>{count}</small>
                  </button>
                );
              })}
            </div>
          )}

          {filteredFindings.length === 0 ? (
            <Empty
              title={
                findings.length === 0
                  ? "Belum ada cacat kualitas data terdeteksi"
                  : "Tidak ada temuan untuk kategori ini"
              }
              desc={
                findings.length === 0
                  ? isAdmin
                    ? 'Klik "Pindai Kualitas Data" untuk menjalankan inspeksi kualitas terbaru.'
                    : "Pemindaian otomatis tidak menemukan anomali pada tabel yang dapat Anda akses."
                  : "Pilih kategori filter lain untuk melihat temuan lainnya."
              }
            />
          ) : (
            <div className="dqFindingList">
              {filteredFindings.slice(0, 20).map(item => (
                <div className="dqFindingRow" key={item.id}>
                  <div className="dqFindingInfo">
                    <div className="dqFindingBadges">
                      <span className={`dqSeverityPill ${item.severity}`}>
                        {SEVERITY_LABELS[item.severity] || item.severity}
                      </span>
                      <span className="typePill base">
                        {CHECK_TYPE_LABELS[item.checkType] || item.checkType}
                      </span>
                      <span className="monoCell muted smallText">
                        {item.connectionName} · {item.schemaName}.{item.tableName}
                      </span>
                    </div>
                    <b>{item.summaryText}</b>
                  </div>
                  {onDrillDownTable && (
                    <button
                      type="button"
                      className="secondary smallButton"
                      onClick={() =>
                        onDrillDownTable({
                          databaseId: item.databaseId,
                          tableId: item.tableId,
                          filters: item.filterSuggestion || [],
                          sortBy: item.sortBySuggestion || "",
                          sortDir: "desc"
                        })
                      }
                    >
                      Periksa
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}
