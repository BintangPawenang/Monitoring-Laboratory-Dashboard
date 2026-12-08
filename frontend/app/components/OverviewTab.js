import { Icon } from "./Icons";
import { Stat, Empty } from "./SharedUi";
import { DataQualityPanel } from "./DataQualityPanel";
import { CONNECTION_STATUS_LABELS } from "../lib/api";
import { formatLocalTzLabel, formatRelativeDuration } from "../lib/helpers.mjs";

const FRESHNESS_BADGE = {
  fresh: { label: "TERKINI", cls: "ok" },
  stale: { label: "TERTUNDA", cls: "err" },
  date_only: { label: "HARIAN", cls: "neutral" },
  empty: { label: "KOSONG", cls: "warn" }
};

export function OverviewTab({
  user,
  stats,
  connections,
  databases,
  overviewHealth = null,
  overviewHealthLoading = false,
  dataQuality = null,
  dataQualityLoading = false,
  busyKey,
  onRefreshAll,
  onRefreshHealth,
  onRefreshDataQuality,
  onScanDataQuality,
  onNavigateTab,
  onOpenReportSnapshot,
  onRediscover,
  onSelectDatabase,
  onDrillDownTable
}) {
  const erroredCount = Number(stats.errored || 0);
  const summary = overviewHealth?.summary || null;
  const freshness = overviewHealth?.freshness || [];
  const coverage = overviewHealth?.coverage || [];
  const statusAlerts = overviewHealth?.statusAlerts || [];
  const thresholdViolations = overviewHealth?.thresholdViolations || [];

  const slaLabel = overviewHealth?.slaSeconds
    ? formatRelativeDuration(overviewHealth.slaSeconds)
    : "5 menit";
  const topStale = freshness.find(f => f.status === "stale") || freshness[0] || null;
  const primaryCoverage = coverage.find(c => c.silentEntities > 0) || coverage[0] || null;
  const totalAnomalies =
    (summary?.totalStatusFailures || 0) + (summary?.totalThresholdViolations || 0);
  const firstStatusAlert = statusAlerts[0] || null;
  const firstThresholdAlert = thresholdViolations[0] || null;

  return (
    <>
      <div className="pageHeading">
        <div>
          <p className="eyebrow">RINGKASAN SISTEM</p>
          <h1>Ringkasan Database</h1>
          <p className="muted">Pantau kemutakhiran aliran data harian, cakupan sensor/alat, dan status server MySQL.</p>
        </div>
        <div className="rowActions">
          <button
            type="button"
            className="secondary"
            onClick={() => onNavigateTab("analytics")}
          >
            <Icon name="chart" size={14} /> Analitik
          </button>
          {onOpenReportSnapshot && (
            <button
              type="button"
              className="secondary"
              onClick={onOpenReportSnapshot}
            >
              <Icon name="printer" size={14} /> Laporan Snapshot
            </button>
          )}
          <button type="button" className="secondary" onClick={onRefreshAll}>
            <Icon name="refresh" /> Muat ulang data
          </button>
        </div>
      </div>

      <section className="panel healthOpsPanel" aria-label="Monitoring harian dan kesehatan data">
        <div className="panelHead">
          <div>
            <h2>Monitoring Harian &amp; Kemutakhiran Data (SLA {slaLabel})</h2>
            <p className="muted">
              {overviewHealth?.generatedAt
                ? `Terakhir dipindai ${new Date(overviewHealth.generatedAt).toLocaleTimeString("id-ID")} ${formatLocalTzLabel(new Date(overviewHealth.generatedAt))} · Diperiksa otomatis`
                : overviewHealthLoading
                  ? "Memindai kemutakhiran tabel, cakupan relasi, dan anomali status…"
                  : "Ringkasan operasional dari server MySQL terhubung."}
            </p>
          </div>
          {onRefreshHealth && (
            <button
              type="button"
              className="secondary smallButton"
              disabled={overviewHealthLoading}
              onClick={onRefreshHealth}
            >
              <Icon name="refresh" size={14} /> {overviewHealthLoading ? "Memindai…" : "Pindai Sekarang"}
            </button>
          )}
        </div>

        {!overviewHealth && overviewHealthLoading ? (
          <div className="healthOpsGrid">
            <div className="skeletonCard" />
            <div className="skeletonCard" />
            <div className="skeletonCard" />
          </div>
        ) : !summary || summary.monitoredTables === 0 ? (
          <Empty
            title="Belum ada tabel termonitor"
            desc="Pastikan minimal satu koneksi MySQL berstatus Terhubung dan sudah dilakukan discovery."
          />
        ) : (
          <>
            <div className="healthOpsGrid">
              <Stat
                label="Kemutakhiran Aliran Data"
                value={
                  summary.realtimeTables > 0
                    ? `${summary.freshTables}/${summary.realtimeTables} Terkini`
                    : `${freshness.length} Tabel Tanggal`
                }
                sublabel={
                  summary.staleTables > 0
                    ? `${summary.staleTables} tertunda > ${slaLabel}${topStale ? ` (${topStale.tableName})` : ""}`
                    : summary.emptyTables > 0
                      ? `${summary.emptyTables} tabel masih kosong (0 baris)`
                      : "Seluruh tabel real-time dalam batas SLA"
                }
                icon="activity"
                danger={summary.staleTables > 0}
                onClick={
                  topStale && onDrillDownTable
                    ? () =>
                        onDrillDownTable({
                          databaseId: topStale.databaseId,
                          tableId: topStale.tableId,
                          sortBy: topStale.timeColumn,
                          sortDir: "desc"
                        })
                    : undefined
                }
              />

              <Stat
                label="Cakupan Entitas Aktif"
                value={
                  primaryCoverage
                    ? `${primaryCoverage.activeEntities}/${primaryCoverage.totalEntities} ${primaryCoverage.entityTable}`
                    : "-"
                }
                sublabel={
                  primaryCoverage
                    ? primaryCoverage.silentEntities > 0
                      ? `${primaryCoverage.silentEntities} belum mengirim data (${primaryCoverage.silentSamples
                          .slice(0, 3)
                          .map(s => s.id)
                          .join(", ")})`
                      : `Seluruh ${primaryCoverage.entityTable} aktif mengirim data`
                    : "Belum terdeteksi relasi cakupan entitas"
                }
                icon="layers"
                danger={Boolean(summary.silentEntitiesTotal > 0)}
                onClick={
                  primaryCoverage && onDrillDownTable
                    ? () =>
                        onDrillDownTable({
                          databaseId: primaryCoverage.databaseId,
                          tableId:
                            primaryCoverage.silentEntities > 0
                              ? primaryCoverage.entityTableId
                              : primaryCoverage.activityTableId
                        })
                    : undefined
                }
              />

              <Stat
                label="Anomali &amp; Ambang Batas"
                value={`${totalAnomalies} Temuan`}
                sublabel={
                  totalAnomalies > 0
                    ? `${summary.totalStatusFailures} status gagal · ${summary.totalThresholdViolations} luar ambang`
                    : "0 status gagal & 0 pelanggaran batas parameter"
                }
                icon="alert"
                danger={totalAnomalies > 0}
                onClick={
                  onDrillDownTable && (firstStatusAlert || firstThresholdAlert)
                    ? () => {
                        const target = firstStatusAlert || firstThresholdAlert;
                        onDrillDownTable({
                          databaseId: target.databaseId,
                          tableId: target.tableId,
                          filters: target.filterSuggestion || []
                        });
                      }
                    : undefined
                }
              />
            </div>

            <div className="healthDetailGrid">
              <div className="healthSubBox">
                <h3>Status Aliran Tabel Time-Series</h3>
                {freshness.length === 0 ? (
                  <p className="muted smallText">Tidak ada tabel dengan kolom waktu terdeteksi.</p>
                ) : (
                  <div className="freshnessList">
                    {freshness.slice(0, 6).map(f => {
                      const badge = FRESHNESS_BADGE[f.status] || FRESHNESS_BADGE.date_only;
                      return (
                        <div className="freshnessRow" key={`${f.tableId}:${f.timeColumn}`}>
                          <div className="freshnessMeta">
                            <b>
                              {f.schemaName}.{f.tableName}
                            </b>
                            <small className="monoCell">
                              {f.latestTimestamp
                                ? `${f.latestTimestamp} · usia ${formatRelativeDuration(f.ageSeconds)}`
                                : "0 baris"}
                              {` · ${Number(f.rowCount || 0).toLocaleString("id-ID")} baris`}
                            </small>
                          </div>
                          <div className="rowActions">
                            <span className={`freshBadge ${badge.cls}`}>{badge.label}</span>
                            {onDrillDownTable && (
                              <button
                                type="button"
                                className="secondary smallButton"
                                onClick={() =>
                                  onDrillDownTable({
                                    databaseId: f.databaseId,
                                    tableId: f.tableId,
                                    sortBy: f.timeColumn,
                                    sortDir: "desc"
                                  })
                                }
                              >
                                Buka
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="healthSubBox">
                <h3>Entitas Sunyi &amp; Peringatan Anomali</h3>
                {coverage.filter(c => c.silentEntities > 0).length === 0 &&
                statusAlerts.length === 0 &&
                thresholdViolations.length === 0 ? (
                  <p className="muted smallText">
                    Seluruh entitas terhubung aktif dan tidak ada anomali status maupun ambang batas.
                  </p>
                ) : (
                  <div className="opsAlertList">
                    {coverage
                      .filter(c => c.silentEntities > 0)
                      .slice(0, 4)
                      .map(c => (
                        <div className="opsAlertRow" key={`cov:${c.databaseId}:${c.entityTable}:${c.activityTable}`}>
                          <div className="opsAlertInfo">
                            <b>
                              {c.schemaName}.{c.entityTable} ({c.activeEntities}/{c.totalEntities} aktif di {c.activityTable})
                            </b>
                            <div className="silentChipRow">
                              {c.silentSamples.slice(0, 6).map(s => (
                                <span
                                  className="silentChip"
                                  key={s.id}
                                  title={s.label ? `${s.id} — ${s.label}` : s.id}
                                >
                                  {s.label ? `${s.id} (${s.label})` : s.id}
                                </span>
                              ))}
                              {c.silentEntities > c.silentSamples.length && (
                                <span className="muted smallText">
                                  +{c.silentEntities - c.silentSamples.length} lainnya
                                </span>
                              )}
                            </div>
                          </div>
                          {onDrillDownTable && (
                            <button
                              type="button"
                              className="secondary smallButton"
                              onClick={() =>
                                onDrillDownTable({
                                  databaseId: c.databaseId,
                                  tableId: c.entityTableId
                                })
                              }
                            >
                              Cek Tabel
                            </button>
                          )}
                        </div>
                      ))}

                    {statusAlerts.slice(0, 4).map(a => (
                      <div className="opsAlertRow" key={`st:${a.tableId}:${a.columnName}:${a.failValue}`}>
                        <div className="opsAlertInfo">
                          <b>
                            {a.schemaName}.{a.tableName}: {a.failCount}/{a.totalRows} baris &quot;{a.failValue}&quot; ({a.failRatePct}%)
                          </b>
                          <small className="muted">Kolom status: {a.columnName}</small>
                        </div>
                        {onDrillDownTable && (
                          <button
                            type="button"
                            className="secondary smallButton"
                            onClick={() =>
                              onDrillDownTable({
                                databaseId: a.databaseId,
                                tableId: a.tableId,
                                filters: a.filterSuggestion || []
                              })
                            }
                          >
                            Filter Anomali
                          </button>
                        )}
                      </div>
                    ))}

                    {thresholdViolations.slice(0, 4).map(v => (
                      <div className="opsAlertRow" key={`thr:${v.tableId}:${v.paramId}`}>
                        <div className="opsAlertInfo">
                          <b>
                            {v.schemaName}.{v.tableName} ({v.paramName}): {v.violationCount} nilai di luar batas
                          </b>
                          <small className="monoCell">
                            Batas {v.minParam ?? "-"} .. {v.maxParam ?? "-"} {v.unit}
                          </small>
                        </div>
                        {onDrillDownTable && (
                          <button
                            type="button"
                            className="secondary smallButton"
                            onClick={() =>
                              onDrillDownTable({
                                databaseId: v.databaseId,
                                tableId: v.tableId,
                                filters: v.filterSuggestion || [],
                                sortBy: v.valueColumn,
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
              </div>
            </div>
          </>
        )}
      </section>

      <DataQualityPanel
        dataQuality={dataQuality}
        loading={dataQualityLoading}
        isAdmin={user?.role === "admin"}
        onRefresh={onRefreshDataQuality}
        onTriggerScan={onScanDataQuality}
        onDrillDownTable={onDrillDownTable}
      />

      <div className="statsGrid">
        <Stat
          label="Total koneksi"
          value={stats.connections || 0}
          icon="plug"
          onClick={() => onNavigateTab("connections")}
        />
        <Stat label="Server terhubung" value={stats.connected || 0} icon="activity" />
        <Stat
          label="Server gangguan"
          value={erroredCount}
          icon="alert"
          danger={erroredCount > 0}
          onClick={() => onNavigateTab("connections")}
        />
        <Stat
          label="Database ditemukan"
          value={stats.databases || 0}
          icon="database"
          onClick={() => onNavigateTab("databases")}
        />
        <Stat label="Tabel ditemukan" value={stats.tables || 0} icon="table" />
      </div>

      <section className="panel">
        <div className="panelHead">
          <div>
            <h2>Server Terhubung</h2>
            <p className="muted">
              {connections.length > 5
                ? `Menampilkan 5 dari ${connections.length} server · Diperiksa otomatis tiap 20 dtk`
                : "Status kesehatan koneksi server MySQL (diperiksa otomatis tiap 20 dtk)"}
            </p>
          </div>
          <button type="button" className="textButton" onClick={() => onNavigateTab("connections")}>
            Lihat semua <Icon name="chevron" />
          </button>
        </div>
        {connections.length === 0 ? (
          <Empty
            title="Belum ada koneksi"
            desc="Tambahkan server MySQL melalui menu Koneksi."
          />
        ) : (
          <div className="serverList">
            {connections.slice(0, 5).map(c => (
              <div className="serverRow" key={c.id}>
                <div className="serverIcon">
                  <Icon name="server" />
                </div>
                <div className="serverInfo">
                  <b>
                    {c.connection_name}
                    {Boolean(c.ssl_enabled) && <span className="sslBadge">TLS</span>}
                  </b>
                  <small>
                    {c.host ? `${c.host}:${c.port}` : "Host terlindungi"}
                    {c.last_error ? ` · ${c.last_error}` : ""}
                  </small>
                </div>
                <span className={`status ${c.status}`}>
                  {CONNECTION_STATUS_LABELS[c.status] || c.status}
                </span>
                {user.role === "admin" && (
                  <button
                    type="button"
                    className="iconButton"
                    disabled={busyKey === `discover:${c.id}`}
                    onClick={() => onRediscover(c.id)}
                    aria-label={`Discovery ulang ${c.connection_name}`}
                    title="Discovery ulang"
                  >
                    <Icon name="refresh" />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="panel">
        <div className="panelHead">
          <div>
            <h2>Database Tersedia</h2>
            <p className="muted">
              {databases.length > 6
                ? `Menampilkan 6 dari ${databases.length} database`
                : "Database yang dapat diakses seluruh pengguna"}
            </p>
          </div>
          <button type="button" className="textButton" onClick={() => onNavigateTab("databases")}>
            Jelajahi <Icon name="chevron" />
          </button>
        </div>
        {databases.length === 0 ? (
          <Empty
            title="Belum ada database"
            desc="Tambahkan koneksi MySQL terlebih dahulu untuk menemukan database."
          />
        ) : (
          <div className="dbGrid">
            {databases.slice(0, 6).map(d => (
              <button
                type="button"
                className="dbCard"
                key={d.id}
                onClick={() => onSelectDatabase(d)}
              >
                <Icon name="database" />
                <span className="dbCardTitle">
                  <span
                    className={`statusDot ${d.connection_status || "disconnected"}`}
                    aria-hidden="true"
                  />
                  <b>{d.schema_name}</b>
                </span>
                <small>{d.connection_name}</small>
              </button>
            ))}
          </div>
        )}
      </section>
    </>
  );
}
