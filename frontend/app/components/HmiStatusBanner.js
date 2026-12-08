import { useState } from "react";
import { Icon } from "./Icons";

export function HmiStatusBanner({
  apiComm,
  tableComm,
  connections,
  dataAgeWarning,
  overviewFreshnessWarning,
  alarmFingerprint,
  ackInfo,
  onAcknowledge,
  onRetry
}) {
  const [ackNote, setAckNote] = useState("");
  const erroredServers = (connections || []).filter(c => c.status === "error");
  const hasApiFault = apiComm?.status === "error";
  const hasTableFault = tableComm?.status === "error";
  const activeFreshnessWarning = dataAgeWarning || overviewFreshnessWarning;

  if (!hasApiFault && !hasTableFault && erroredServers.length === 0 && !activeFreshnessWarning) {
    return null;
  }

  const priority = hasApiFault ? "CRITICAL" : hasTableFault || erroredServers.length > 0 ? "HIGH" : "MEDIUM";
  const priorityClass = priority.toLowerCase();

  const title = hasApiFault
    ? "ALARM KOMUNIKASI API: Koneksi ke server backend gagal"
    : hasTableFault
      ? "ALARM SUMBER DATA: Pembacaan tabel dari server MySQL terputus"
      : erroredServers.length > 0
        ? `ALARM KONEKSI SERVER: ${erroredServers.length} server MySQL berstatus gangguan`
        : dataAgeWarning
          ? "PERINGATAN USIA DATA: Data terbaru pada tabel melebihi batas kemutakhiran"
          : "PERINGATAN KEMUTAKHIRAN DATA: Aliran data melebihi ambang SLA";

  const lastSuccess = apiComm?.lastSuccessAt || tableComm?.lastSuccessAt;
  const serverNames = erroredServers.map(s => s.connection_name);

  return (
    <div className={`alarmBanner priority-${priorityClass}`} role="alert">
      <div className="alarmBannerIcon">
        <Icon name="alert" size={20} />
      </div>
      <div className="alarmBannerBody">
        <div className="alarmTitleRow">
          <span className={`priorityBadge ${priorityClass}`}>{priority}</span>
          <b>{title}</b>
        </div>
        <div className="alarmDetails">
          {hasApiFault && apiComm.errorMessage && <span>API: {apiComm.errorMessage}. </span>}
          {hasTableFault && tableComm.errorMessage && <span>Sumber: {tableComm.errorMessage}. </span>}
          {activeFreshnessWarning && <span>{activeFreshnessWarning}. </span>}
          {lastSuccess && (
            <span>
              Pembaruan sukses terakhir: {new Date(lastSuccess).toLocaleTimeString("id-ID")}.{" "}
            </span>
          )}
          {erroredServers.length > 0 && (
            <span>
              Server bermasalah:{" "}
              {erroredServers
                .map(s => `${s.connection_name} (${s.last_error || "Gagal terhubung"})`)
                .join("; ")}
              .
            </span>
          )}
        </div>
        {ackInfo && (
          <div className="ackInfo">
            <Icon name="check" size={14} /> Diakui oleh <b>{ackInfo.acknowledgedBy}</b> pada{" "}
            {new Date(ackInfo.acknowledgedAt).toLocaleTimeString("id-ID")}
            {ackInfo.note && <span className="ackNoteText"> · Catatan: &ldquo;{ackInfo.note}&rdquo;</span>}
          </div>
        )}
      </div>
      <div className="alarmControls">
        {!hasApiFault && !ackInfo && onAcknowledge && alarmFingerprint && (
          <div className="ackInputGroup">
            <input
              type="text"
              className="ackNoteInput"
              value={ackNote}
              onChange={e => setAckNote(e.target.value)}
              placeholder="Catatan tindak lanjut (opsional)"
              aria-label="Catatan pengakuan alarm"
              maxLength={250}
            />
            <button
              type="button"
              className="alarmAction"
              onClick={() => {
                onAcknowledge(alarmFingerprint, priority, title, serverNames, ackNote);
                setAckNote("");
              }}
            >
              <Icon name="check" size={14} /> Akui Alarm
            </button>
          </div>
        )}
        <button type="button" className="alarmAction" onClick={onRetry}>
          <Icon name="refresh" size={15} /> Muat Ulang
        </button>
      </div>
    </div>
  );
}
