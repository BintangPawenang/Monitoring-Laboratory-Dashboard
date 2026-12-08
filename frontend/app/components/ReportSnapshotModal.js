"use client";

import { useRef } from "react";
import { Icon } from "./Icons";
import { useModalA11y } from "./Modals";
import { formatAgeSeconds, formatMetricNumber } from "../lib/helpers.mjs";

const FRESHNESS_STATUS_LABELS = {
  fresh: "Terkini",
  stale: "Tertunda",
  date_only: "Harian",
  empty: "Kosong"
};

export function ReportSnapshotModal({
  open,
  onClose,
  overviewData,
  dataQuality = null,
  user,
  onPrintReport
}) {
  const modalRef = useRef(null);
  useModalA11y(open, onClose, modalRef);

  if (!open) return null;

  const summary = overviewData?.summary || {};
  const freshness = overviewData?.freshness || [];
  const coverage = overviewData?.coverage || [];
  const statusAlerts = overviewData?.statusAlerts || [];
  const thresholdViolations = overviewData?.thresholdViolations || [];
  const dqFindings = dataQuality?.findings || [];
  const generatedLabel = overviewData?.generatedAt
    ? new Date(overviewData.generatedAt).toLocaleString("id-ID")
    : new Date().toLocaleString("id-ID");

  function handlePrint() {
    if (onPrintReport) onPrintReport();
    window.print();
  }

  function handleDownloadJson() {
    const payload = {
      exportedAt: new Date().toISOString(),
      exportedBy: user?.username || "unknown",
      role: user?.role || "viewer",
      slaSeconds: overviewData?.slaSeconds || null,
      summary,
      freshness,
      coverage,
      statusAlerts,
      thresholdViolations,
      dataQuality: dataQuality ? { summary: dataQuality.summary, findings: dqFindings } : null
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: "application/json;charset=utf-8"
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `snapshot-monitoring-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.json`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  return (
    <div className="modalBackdrop reportPrintBackdrop" onClick={onClose}>
      <div
        ref={modalRef}
        className="modal modalLarge reportSnapshotModal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="report-snapshot-title"
        onClick={e => e.stopPropagation()}
      >
        <div className="panelHead reportNoPrint">
          <div>
            <h2 id="report-snapshot-title">Laporan Snapshot Monitoring Harian</h2>
            <p className="muted">
              Ringkasan kemutakhiran aliran data, kelengkapan entitas, status anomali, dan pelanggaran
              batas parameter siap cetak atau arsip JSON.
            </p>
          </div>
          <div className="rowActions">
            <button type="button" className="secondary" onClick={handleDownloadJson}>
              <Icon name="download" size={14} /> Unduh JSON
            </button>
            <button
              autoFocus
              data-autofocus="true"
              type="button"
              className="primary"
              onClick={handlePrint}
            >
              <Icon name="printer" size={14} /> Cetak / Simpan PDF
            </button>
            <button
              type="button"
              className="iconButton"
              aria-label="Tutup dialog"
              onClick={onClose}
            >
              <Icon name="x" size={16} />
            </button>
          </div>
        </div>

        <div className="reportPrintHeader">
          <h1>Laporan Snapshot Monitoring Database</h1>
          <p>
            Dibuat: {generatedLabel} · Operator: {user?.username || "-"} ({user?.role || "-"}) ·
            Ambang SLA: {overviewData?.slaSeconds || 300} detik
          </p>
        </div>

        <div className="reportSummaryGrid">
          <div className="reportStatCard">
            <span>Tabel Terpantau</span>
            <b>{summary.monitoredTables ?? 0}</b>
          </div>
          <div className="reportStatCard">
            <span>Terlambat (Stale)</span>
            <b className={summary.staleTables > 0 ? "badText" : ""}>{summary.staleTables ?? 0}</b>
          </div>
          <div className="reportStatCard">
            <span>Anomali Status</span>
            <b className={summary.totalStatusFailures > 0 ? "badText" : ""}>
              {summary.totalStatusFailures ?? 0}
            </b>
          </div>
          <div className="reportStatCard">
            <span>Lewat Batas Ambang</span>
            <b className={summary.totalThresholdViolations > 0 ? "badText" : ""}>
              {summary.totalThresholdViolations ?? 0}
            </b>
          </div>
          <div className="reportStatCard">
            <span>Entitas Belum Melapor</span>
            <b className={summary.silentEntitiesTotal > 0 ? "warnText" : ""}>
              {summary.silentEntitiesTotal ?? 0}
            </b>
          </div>
        </div>

        <div className="reportSection">
          <h3>1. Status Kemutakhiran Tabel ({freshness.length})</h3>
          {freshness.length === 0 ? (
            <p className="muted">Tidak ada data kemutakhiran tabel.</p>
          ) : (
            <table className="reportTable">
              <thead>
                <tr>
                  <th>Server / Skema / Tabel</th>
                  <th>Kolom Waktu</th>
                  <th>Timestamp Terbaru</th>
                  <th>Usia Data</th>
                  <th>Baris</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {freshness.slice(0, 20).map(item => (
                  <tr key={item.tableId}>
                    <td>
                      {item.connectionName} · {item.schemaName}.{item.tableName}
                    </td>
                    <td className="monoCell">{item.timeColumn}</td>
                    <td className="monoCell">{item.latestTimestamp || "-"}</td>
                    <td>{formatAgeSeconds(item.ageSeconds) || (item.precision === "date" ? "Tanggal saja" : "Terbaru")}</td>
                    <td className="numCell">{formatMetricNumber(item.rowCount)}</td>
                    <td>{FRESHNESS_STATUS_LABELS[item.status] || item.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <div className="reportSection">
          <h3>2. Kelengkapan Entitas Master vs Aktivitas ({coverage.length})</h3>
          {coverage.length === 0 ? (
            <p className="muted">Tidak ada relasi entitas master yang terdeteksi.</p>
          ) : (
            <table className="reportTable">
              <thead>
                <tr>
                  <th>Entitas Master</th>
                  <th>Tabel Aktivitas</th>
                  <th>Total</th>
                  <th>Aktif</th>
                  <th>Diam (0 Data)</th>
                  <th>Contoh Diam</th>
                </tr>
              </thead>
              <tbody>
                {coverage.map((c, idx) => (
                  <tr key={`${c.entityTableId}-${c.activityTableId}-${idx}`}>
                    <td>
                      {c.schemaName}.{c.entityTable}
                    </td>
                    <td>
                      {c.activityTable}
                      {c.viaTable ? ` (via ${c.viaTable})` : ""}
                    </td>
                    <td className="numCell">{c.totalEntities}</td>
                    <td className="numCell">{c.activeEntities}</td>
                    <td className="numCell">{c.silentEntities}</td>
                    <td>
                      {(c.silentSamples || []).map(s => s.label || `#${s.id}`).join(", ") || "-"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {(thresholdViolations.length > 0 || statusAlerts.length > 0) && (
          <div className="reportSection">
            <h3>3. Anomali Status & Pelanggaran Ambang</h3>
            <table className="reportTable">
              <thead>
                <tr>
                  <th>Jenis</th>
                  <th>Target</th>
                  <th>Rincian</th>
                  <th>Jumlah Temuan</th>
                </tr>
              </thead>
              <tbody>
                {statusAlerts.map((a, idx) => (
                  <tr key={`st-${a.tableId}-${idx}`}>
                    <td>Status Gagal</td>
                    <td>
                      {a.schemaName}.{a.tableName} ({a.columnName})
                    </td>
                    <td>Nilai: {a.failValue}</td>
                    <td className="numCell">
                      {a.failCount} ({a.failRatePct}%)
                    </td>
                  </tr>
                ))}
                {thresholdViolations.map((v, idx) => (
                  <tr key={`th-${v.tableId}-${v.paramId}-${idx}`}>
                    <td>Out-of-Range</td>
                    <td>
                      {v.schemaName}.{v.tableName} · {v.paramName}
                    </td>
                    <td>
                      Batas [{v.minParam ?? "-"} .. {v.maxParam ?? "-"}] {v.unit}
                    </td>
                    <td className="numCell">{v.violationCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {dqFindings.length > 0 && (
          <div className="reportSection">
            <h3>4. Temuan Kualitas Data Otomatis ({dqFindings.length})</h3>
            <table className="reportTable">
              <thead>
                <tr>
                  <th>Prioritas</th>
                  <th>Tabel / Kolom</th>
                  <th>Jenis</th>
                  <th>Ringkasan Temuan</th>
                </tr>
              </thead>
              <tbody>
                {dqFindings.slice(0, 20).map(dq => (
                  <tr key={dq.id}>
                    <td>{String(dq.severity || "").toUpperCase()}</td>
                    <td className="monoCell">
                      {dq.schemaName}.{dq.tableName} ({dq.columnName || "-"})
                    </td>
                    <td>{dq.checkType}</td>
                    <td>{dq.summaryText}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
