import { useEffect, useRef, useState } from "react";
import { Icon } from "./Icons";
import { CONNECTION_STATUS_LABELS } from "../lib/api";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])'
].join(",");

export function useModalA11y(open, onClose, containerRef) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const prevFocused = document.activeElement;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const focusTimer = setTimeout(() => {
      const container = containerRef.current;
      if (!container) return;
      if (!container.contains(document.activeElement)) {
        const autoEl = container.querySelector("[data-autofocus]") || container.querySelector(FOCUSABLE_SELECTOR);
        if (autoEl && typeof autoEl.focus === "function") {
          autoEl.focus();
        }
      }
    }, 0);

    const handleKeyDown = e => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCloseRef.current?.();
        return;
      }
      if (e.key !== "Tab") return;
      const container = containerRef.current;
      if (!container) return;
      const focusables = Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR)).filter(
        el => el.offsetParent !== null || el === document.activeElement
      );
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey) {
        if (document.activeElement === first || !container.contains(document.activeElement)) {
          e.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last || !container.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      clearTimeout(focusTimer);
      document.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = prevOverflow;
      if (prevFocused && typeof prevFocused.focus === "function" && prevFocused.isConnected) {
        prevFocused.focus();
      }
    };
  }, [open, containerRef]);
}

export function PasswordField({
  value,
  onChange,
  required = false,
  minLength,
  maxLength,
  autoComplete,
  autoFocus = false,
  placeholder = "",
  id
}) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="passwordInputWrap">
      <input
        id={id}
        className="passwordFieldInput"
        type={visible ? "text" : "password"}
        value={value}
        onChange={onChange}
        required={required}
        minLength={minLength}
        maxLength={maxLength}
        autoComplete={autoComplete}
        autoFocus={autoFocus}
        data-autofocus={autoFocus ? "true" : undefined}
        placeholder={placeholder}
      />
      <button
        type="button"
        className="passwordToggleBtn"
        aria-label={visible ? "Sembunyikan password" : "Tampilkan password"}
        title={visible ? "Sembunyikan password" : "Tampilkan password"}
        onClick={() => setVisible(v => !v)}
      >
        <Icon name={visible ? "eyeOff" : "eye"} size={16} />
      </button>
    </div>
  );
}

export function ConnectionModal({
  open,
  isEdit,
  form,
  setForm,
  busy,
  error,
  onSubmit,
  onClose
}) {
  const modalRef = useRef(null);
  useModalA11y(open, onClose, modalRef);

  if (!open) return null;
  return (
    <div className="modalBackdrop" onClick={onClose}>
      <form
        ref={modalRef}
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="connection-modal-title"
        onSubmit={onSubmit}
        onClick={e => e.stopPropagation()}
      >
        <div className="panelHead">
          <div>
            <h2 id="connection-modal-title">
              {isEdit ? "Edit Server MySQL" : "Tambah Server MySQL"}
            </h2>
            <p className="muted">
              {isEdit
                ? "Perbarui konfigurasi koneksi dan jalankan ulang discovery."
                : "Database akan ditemukan otomatis setelah koneksi berhasil."}
            </p>
          </div>
          <button
            type="button"
            className="iconButton"
            aria-label="Tutup dialog"
            onClick={onClose}
          >
            <Icon name="x" size={16} />
          </button>
        </div>

        <label>
          Nama koneksi
          <input
            autoFocus
            data-autofocus="true"
            required
            value={form.connectionName}
            onChange={e => setForm({ ...form, connectionName: e.target.value })}
            placeholder="Server Sensor Produksi"
          />
        </label>

        <div className="formGrid">
          <label>
            Host
            <input
              required
              value={form.host}
              onChange={e => setForm({ ...form, host: e.target.value })}
              placeholder="127.0.0.1"
            />
          </label>
          <label>
            Port
            <input
              type="number"
              min="1"
              max="65535"
              required
              value={form.port}
              onChange={e => setForm({ ...form, port: e.target.value })}
            />
          </label>
        </div>

        <label>
          Username MySQL
          <input
            required
            value={form.username}
            onChange={e => setForm({ ...form, username: e.target.value })}
            placeholder="viewer_monitor"
          />
        </label>

        <label>
          Password MySQL {isEdit ? "(kosongkan jika tidak diubah)" : ""}
          <PasswordField
            required={!isEdit}
            value={form.password}
            onChange={e => setForm({ ...form, password: e.target.value })}
            placeholder={isEdit ? "Pertahankan password saat ini" : ""}
            autoComplete="new-password"
          />
        </label>

        <label className="checkboxRow">
          <input
            type="checkbox"
            className="checkboxInput"
            checked={Boolean(form.sslEnabled)}
            onChange={e => setForm({ ...form, sslEnabled: e.target.checked })}
          />
          <span>Aktifkan enkripsi SSL/TLS untuk koneksi ke server MySQL ini</span>
        </label>

        <div className="secureNote">
          <Icon name="shield" size={16} /> Gunakan akun MySQL baca-saja (SELECT, SHOW VIEW). Host
          harus terdaftar di allowlist server.
        </div>

        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}

        <div className="modalActions">
          <button type="button" className="secondary" onClick={onClose}>
            Batal
          </button>
          <button className="primary" disabled={busy}>
            {busy ? "Menyimpan…" : isEdit ? "Simpan & Discovery" : "Tes & Discovery"}
          </button>
        </div>
      </form>
    </div>
  );
}

export function DeleteConnectionModal({ target, busy, error, onConfirm, onClose }) {
  const modalRef = useRef(null);
  useModalA11y(Boolean(target), onClose, modalRef);

  if (!target) return null;
  return (
    <div className="modalBackdrop" onClick={onClose}>
      <div
        ref={modalRef}
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-connection-title"
        onClick={e => e.stopPropagation()}
      >
        <div className="panelHead">
          <div>
            <h2 id="delete-connection-title">Hapus Koneksi Server</h2>
            <p className="muted">Tindakan ini akan menghapus metadata discovery terkait.</p>
          </div>
          <button
            type="button"
            className="iconButton"
            aria-label="Tutup dialog"
            onClick={onClose}
          >
            <Icon name="x" size={16} />
          </button>
        </div>
        <p>
          Apakah Anda yakin ingin menghapus koneksi <b>{target.connection_name}</b> ({target.host}:
          {target.port}, status: {CONNECTION_STATUS_LABELS[target.status] || target.status})?
        </p>
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        <div className="modalActions">
          <button autoFocus data-autofocus="true" type="button" className="secondary" onClick={onClose}>
            Batal
          </button>
          <button type="button" className="dangerButton" disabled={busy} onClick={onConfirm}>
            {busy ? "Menghapus…" : "Ya, Hapus Koneksi"}
          </button>
        </div>
      </div>
    </div>
  );
}

export function ChangePasswordModal({
  open,
  username,
  form,
  setForm,
  busy,
  error,
  onSubmit,
  onClose
}) {
  const modalRef = useRef(null);
  const [confirmPassword, setConfirmPassword] = useState("");
  const [localError, setLocalError] = useState("");

  useModalA11y(open, onClose, modalRef);

  useEffect(() => {
    if (!open) {
      setConfirmPassword("");
      setLocalError("");
    }
  }, [open]);

  if (!open) return null;

  function handleSubmit(e) {
    e.preventDefault();
    if (form.newPassword !== confirmPassword) {
      setLocalError("Konfirmasi password baru tidak cocok.");
      return;
    }
    setLocalError("");
    onSubmit(e);
  }

  const displayErr = localError || error;

  return (
    <div className="modalBackdrop" onClick={onClose}>
      <form
        ref={modalRef}
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="change-password-title"
        onSubmit={handleSubmit}
        onClick={e => e.stopPropagation()}
      >
        <div className="panelHead">
          <div>
            <h2 id="change-password-title">Ganti Password</h2>
            <p className="muted">Perbarui password untuk akun {username}.</p>
          </div>
          <button
            type="button"
            className="iconButton"
            aria-label="Tutup dialog"
            onClick={onClose}
          >
            <Icon name="x" size={16} />
          </button>
        </div>
        <label>
          Password saat ini
          <PasswordField
            autoFocus
            required
            maxLength={72}
            value={form.currentPassword}
            onChange={e => setForm({ ...form, currentPassword: e.target.value })}
            autoComplete="current-password"
          />
        </label>
        <label>
          Password baru (12–72 karakter)
          <PasswordField
            required
            minLength={12}
            maxLength={72}
            value={form.newPassword}
            onChange={e => {
              setLocalError("");
              setForm({ ...form, newPassword: e.target.value });
            }}
            autoComplete="new-password"
          />
        </label>
        <label>
          Konfirmasi password baru
          <PasswordField
            required
            minLength={12}
            maxLength={72}
            value={confirmPassword}
            onChange={e => {
              setLocalError("");
              setConfirmPassword(e.target.value);
            }}
            autoComplete="new-password"
          />
        </label>
        {displayErr && (
          <div className="error" role="alert">
            {displayErr}
          </div>
        )}
        <div className="modalActions">
          <button type="button" className="secondary" onClick={onClose}>
            Batal
          </button>
          <button className="primary" disabled={busy}>
            {busy ? "Menyimpan…" : "Simpan Password"}
          </button>
        </div>
      </form>
    </div>
  );
}

export function AdminResetPasswordModal({
  targetUser,
  newPassword,
  setNewPassword,
  busy,
  error,
  onSubmit,
  onClose
}) {
  const modalRef = useRef(null);
  const [confirmPassword, setConfirmPassword] = useState("");
  const [localError, setLocalError] = useState("");

  useModalA11y(Boolean(targetUser), onClose, modalRef);

  useEffect(() => {
    setConfirmPassword("");
    setLocalError("");
  }, [targetUser?.id]);

  if (!targetUser) return null;

  function handleSubmit(e) {
    e.preventDefault();
    if (newPassword !== confirmPassword) {
      setLocalError("Konfirmasi password baru tidak cocok.");
      return;
    }
    setLocalError("");
    onSubmit(e);
  }

  const displayErr = localError || error;

  return (
    <div className="modalBackdrop" onClick={onClose}>
      <form
        ref={modalRef}
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="admin-reset-title"
        onSubmit={handleSubmit}
        onClick={e => e.stopPropagation()}
      >
        <div className="panelHead">
          <div>
            <h2 id="admin-reset-title">Reset Password Pengguna</h2>
            <p className="muted">
              Atur password baru untuk <b>{targetUser.username}</b>. Sesi aktif akun ini akan
              otomatis dicabut.
            </p>
          </div>
          <button
            type="button"
            className="iconButton"
            aria-label="Tutup dialog"
            onClick={onClose}
          >
            <Icon name="x" size={16} />
          </button>
        </div>
        <label>
          Password baru (12–72 karakter)
          <PasswordField
            autoFocus
            required
            minLength={12}
            maxLength={72}
            value={newPassword}
            onChange={e => {
              setLocalError("");
              setNewPassword(e.target.value);
            }}
            autoComplete="new-password"
          />
        </label>
        <label>
          Konfirmasi password baru
          <PasswordField
            required
            minLength={12}
            maxLength={72}
            value={confirmPassword}
            onChange={e => {
              setLocalError("");
              setConfirmPassword(e.target.value);
            }}
            autoComplete="new-password"
          />
        </label>
        {displayErr && (
          <div className="error" role="alert">
            {displayErr}
          </div>
        )}
        <div className="modalActions">
          <button type="button" className="secondary" onClick={onClose}>
            Batal
          </button>
          <button className="primary" disabled={busy}>
            {busy ? "Menyimpan…" : "Simpan & Cabut Sesi"}
          </button>
        </div>
      </form>
    </div>
  );
}

export function ConfirmUserActionModal({
  actionRequest,
  busy,
  error,
  onConfirm,
  onClose
}) {
  const modalRef = useRef(null);
  useModalA11y(Boolean(actionRequest), onClose, modalRef);

  if (!actionRequest) return null;
  const { type, user, nextRole } = actionRequest;

  const title =
    type === "delete"
      ? "Hapus Akun Pengguna"
      : type === "role"
        ? "Ubah Peran Pengguna"
        : "Nonaktifkan Akun Pengguna";

  const description =
    type === "delete"
      ? `Apakah Anda yakin ingin menghapus akun "${user.username}" secara permanen? Tindakan ini tidak dapat dibatalkan.`
      : type === "role"
        ? `Apakah Anda yakin ingin mengubah peran "${user.username}" dari ${user.role} menjadi ${nextRole}? Sesi aktif akun ini akan dicabut.`
        : `Apakah Anda yakin ingin menonaktifkan akun "${user.username}"? Sesi aktif akun ini akan segera dicabut.`;

  const isDanger = type === "delete" || type === "deactivate";

  return (
    <div className="modalBackdrop" onClick={onClose}>
      <div
        ref={modalRef}
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-user-action-title"
        onClick={e => e.stopPropagation()}
      >
        <div className="panelHead">
          <div>
            <h2 id="confirm-user-action-title">{title}</h2>
          </div>
          <button
            type="button"
            className="iconButton"
            aria-label="Tutup dialog"
            onClick={onClose}
          >
            <Icon name="x" size={16} />
          </button>
        </div>
        <p>{description}</p>
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        <div className="modalActions">
          <button autoFocus data-autofocus="true" type="button" className="secondary" onClick={onClose}>
            Batal
          </button>
          <button
            type="button"
            className={isDanger ? "dangerButton" : "primary"}
            disabled={busy}
            onClick={onConfirm}
          >
            {busy
              ? "Memproses…"
              : type === "delete"
                ? "Ya, Hapus Akun"
                : type === "role"
                  ? "Ya, Ubah Peran"
                  : "Ya, Nonaktifkan"}
          </button>
        </div>
      </div>
    </div>
  );
}

export function UserAccessModal({
  targetUser,
  connections = [],
  busy,
  error,
  onSave,
  onClose
}) {
  const modalRef = useRef(null);
  const [restrict, setRestrict] = useState(false);
  const [selectedIds, setSelectedIds] = useState([]);
  const [canRunSql, setCanRunSql] = useState(false);

  useModalA11y(Boolean(targetUser), onClose, modalRef);

  useEffect(() => {
    if (!targetUser) return;
    setRestrict(Boolean(targetUser.restrict_connections));
    setSelectedIds((targetUser.allowed_connection_ids || []).map(Number));
    setCanRunSql(Boolean(targetUser.can_run_sql));
  }, [targetUser?.id]);

  if (!targetUser) return null;

  function toggleConn(connId) {
    setSelectedIds(prev =>
      prev.includes(connId) ? prev.filter(id => id !== connId) : [...prev, connId]
    );
  }

  function handleSubmit(e) {
    e.preventDefault();
    onSave(targetUser, {
      restrictConnections: restrict,
      connectionIds: restrict ? selectedIds : [],
      canRunSql
    });
  }

  return (
    <div className="modalBackdrop" onClick={onClose}>
      <form
        ref={modalRef}
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="user-access-title"
        onSubmit={handleSubmit}
        onClick={e => e.stopPropagation()}
      >
        <div className="panelHead">
          <div>
            <h2 id="user-access-title">Hak Akses Server</h2>
            <p className="muted">
              Atur server MySQL yang dapat diakses oleh <b>{targetUser.username}</b>.
            </p>
          </div>
          <button
            type="button"
            className="iconButton"
            aria-label="Tutup dialog"
            onClick={onClose}
          >
            <Icon name="x" size={16} />
          </button>
        </div>

        <label className="checkboxRow">
          <input
            autoFocus
            data-autofocus="true"
            type="checkbox"
            className="checkboxInput"
            checked={restrict}
            onChange={e => setRestrict(e.target.checked)}
          />
          <span>Batasi akses hanya ke server MySQL yang dipilih di bawah</span>
        </label>

        {restrict ? (
          <div className="accessChecklistWrap">
            <div className="accessQuickRow">
              <span className="muted smallText">
                {selectedIds.length} dari {connections.length} server dipilih
              </span>
              <div className="rowActions">
                <button
                  type="button"
                  className="secondary smallButton"
                  onClick={() => setSelectedIds(connections.map(c => Number(c.id)))}
                >
                  Pilih Semua
                </button>
                <button
                  type="button"
                  className="secondary smallButton"
                  onClick={() => setSelectedIds([])}
                >
                  Kosongkan
                </button>
              </div>
            </div>
            {connections.length === 0 ? (
              <p className="muted smallText">Belum ada koneksi server terdaftar.</p>
            ) : (
              <div className="accessChecklist">
                {connections.map(c => {
                  const cid = Number(c.id);
                  const checked = selectedIds.includes(cid);
                  return (
                    <label className="checkboxRow accessCheckItem" key={c.id}>
                      <input
                        type="checkbox"
                        className="checkboxInput"
                        checked={checked}
                        onChange={() => toggleConn(cid)}
                      />
                      <span>
                        <b>{c.connection_name}</b>{" "}
                        <small className="muted">
                          ({CONNECTION_STATUS_LABELS[c.status] || c.status})
                        </small>
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          <div className="secureNote">
            <Icon name="shield" size={16} /> Akun ini dapat menelusuri seluruh server MySQL yang
            tersedia.
          </div>
        )}

        <label className="checkboxRow">
          <input
            type="checkbox"
            className="checkboxInput"
            checked={canRunSql}
            onChange={e => setCanRunSql(e.target.checked)}
          />
          <span>
            Izinkan akses <b>Query Lab SQL</b> (eksekusi SELECT / WITH / EXPLAIN baca-saja)
          </span>
        </label>

        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}

        <div className="modalActions">
          <button type="button" className="secondary" onClick={onClose}>
            Batal
          </button>
          <button className="primary" disabled={busy}>
            {busy ? "Menyimpan…" : "Simpan Hak Akses"}
          </button>
        </div>
      </form>
    </div>
  );
}

export function ShortcutsModal({ open, onClose }) {
  const modalRef = useRef(null);
  useModalA11y(open, onClose, modalRef);

  if (!open) return null;
  return (
    <div className="modalBackdrop" onClick={onClose}>
      <div
        ref={modalRef}
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcuts-modal-title"
        onClick={e => e.stopPropagation()}
      >
        <div className="panelHead">
          <div>
            <h2 id="shortcuts-modal-title">Pintasan Keyboard & Glosarium</h2>
            <p className="muted">Navigasi cepat dan arti indikator tabel di DB Viewer.</p>
          </div>
          <button
            type="button"
            className="iconButton"
            aria-label="Tutup dialog"
            onClick={onClose}
          >
            <Icon name="x" size={16} />
          </button>
        </div>

        <div className="shortcutSection">
          <h3>Pintasan Keyboard</h3>
          <div className="shortcutList">
            <div className="shortcutRow">
              <kbd>/</kbd>
              <span>Fokus ke kotak pencarian aktif di halaman</span>
            </div>
            <div className="shortcutRow">
              <kbd>r</kbd>
              <span>Muat ulang data (Refresh)</span>
            </div>
            <div className="shortcutRow">
              <kbd>?</kbd>
              <span>Buka / tutup panduan pintasan ini</span>
            </div>
            <div className="shortcutRow">
              <kbd>Shift + Klik</kbd>
              <span>Urutkan multi-kolom (maksimal 3 kolom)</span>
            </div>
            <div className="shortcutRow">
              <kbd>Panah / Enter</kbd>
              <span>Navigasi sel grid tabel & buka detail baris</span>
            </div>
            <div className="shortcutRow">
              <kbd>Esc</kbd>
              <span>Tutup dialog atau panel detail baris</span>
            </div>
          </div>
        </div>

        <div className="shortcutSection">
          <h3>Arti Badge & Status</h3>
          <div className="glossaryGrid">
            <div><span className="keyBadge">PRI</span> Primary Key (identifikasi unik baris)</div>
            <div><span className="fkBadge">FK</span> Foreign Key (klik sel/badge untuk lompat ke tabel induk)</div>
            <div><span className="piiBadge">PII</span> Kolom dilindungi / disamarkan demi privasi</div>
            <div><span className="nullValue">NULL</span> vs <span className="emptyStrValue">KOSONG</span> Nilai belum diisi vs string kosong &quot;&quot;</div>
          </div>
        </div>

        <div className="modalActions">
          <button autoFocus data-autofocus="true" type="button" className="primary" onClick={onClose}>
            Tutup
          </button>
        </div>
      </div>
    </div>
  );
}
