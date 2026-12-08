import { Icon } from "./Icons";
import { Empty } from "./SharedUi";
import { CONNECTION_STATUS_LABELS } from "../lib/api";

export function ConnectionsTab({
  user,
  connections,
  busyKey,
  onOpenAdd,
  onOpenEdit,
  onTest,
  onRediscover,
  onOpenDelete
}) {
  return (
    <>
      <div className="pageHeading">
        <div>
          <p className="eyebrow">MANAJEMEN SERVER</p>
          <h1>Koneksi Server MySQL</h1>
          <p className="muted">Kelola server MySQL sumber dan jalankan discovery metadata.</p>
        </div>
        {user.role === "admin" && (
          <button type="button" className="primary" onClick={onOpenAdd}>
            <Icon name="plus" size={16} /> Tambah Koneksi
          </button>
        )}
      </div>

      <section className="panel">
        {connections.length === 0 ? (
          <Empty
            title="Belum ada server"
            desc="Tambahkan koneksi server MySQL pertama Anda."
          />
        ) : (
          <div className="connectionTable">
            <div className="connectionHeader">
              <span>SERVER</span>
              <span>HOST</span>
              <span>STATUS</span>
              <span>DISCOVERY TERAKHIR</span>
              <span>AKSI</span>
            </div>
            {connections.map(c => {
              const isTesting = busyKey === `test:${c.id}`;
              const isDiscovering = busyKey === `discover:${c.id}`;
              const isRowBusy = isTesting || isDiscovering || busyKey === `delete:${c.id}`;

              return (
                <div className="connectionRow" key={c.id}>
                  <div>
                    <b>
                      {c.connection_name}
                      {Boolean(c.ssl_enabled) && <span className="sslBadge">TLS</span>}
                    </b>
                    {c.last_error && <small className="rowError">{c.last_error}</small>}
                  </div>
                  <span>{c.host ? `${c.host}:${c.port}` : "Host terlindungi"}</span>
                  <span className={`status ${c.status}`}>
                    {CONNECTION_STATUS_LABELS[c.status] || c.status}
                  </span>
                  <span className="muted smallText">
                    {c.last_discovered_at
                      ? new Date(c.last_discovered_at).toLocaleString("id-ID")
                      : "Belum pernah"}
                  </span>
                  <div className="rowActions">
                    {user.role === "admin" && (
                      <>
                        <button
                          type="button"
                          className="secondary smallButton"
                          disabled={isRowBusy}
                          aria-label={`Tes koneksi ${c.connection_name}`}
                          title="Tes koneksi langsung"
                          onClick={() => onTest(c)}
                        >
                          {isTesting ? "Menguji…" : "Tes"}
                        </button>
                        <button
                          type="button"
                          className="iconButton"
                          disabled={isRowBusy}
                          aria-label={`Edit koneksi ${c.connection_name}`}
                          title="Edit koneksi"
                          onClick={() => onOpenEdit(c)}
                        >
                          <Icon name="edit" size={16} />
                        </button>
                        <button
                          type="button"
                          className="iconButton"
                          disabled={isRowBusy}
                          aria-label={`Discovery ulang ${c.connection_name}`}
                          title="Discovery ulang"
                          onClick={() => onRediscover(c.id)}
                        >
                          <Icon name="refresh" size={16} />
                        </button>
                        <button
                          type="button"
                          className="iconButton dangerText"
                          disabled={isRowBusy}
                          aria-label={`Hapus koneksi ${c.connection_name}`}
                          title="Hapus koneksi"
                          onClick={() => onOpenDelete(c)}
                        >
                          <Icon name="trash" size={16} />
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </>
  );
}
