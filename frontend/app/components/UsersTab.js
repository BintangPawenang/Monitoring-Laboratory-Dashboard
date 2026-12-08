import { Icon } from "./Icons";
import { Empty } from "./SharedUi";
import { PasswordField } from "./Modals";

export function UsersTab({
  currentUser,
  users,
  connections = [],
  userForm,
  setUserForm,
  busyKey,
  onCreateUser,
  onActivateUser,
  onRequestDeactivate,
  onRequestRoleChange,
  onRequestDeleteUser,
  onOpenResetPassword,
  onOpenUserAccess
}) {
  const isCreating = busyKey === "create-user";

  return (
    <>
      <div className="pageHeading">
        <div>
          <p className="eyebrow">KONTROL AKSES</p>
          <h1>Manajemen Pengguna</h1>
          <p className="muted">
            Admin dapat membatasi akses server per akun pengguna atau memberikan akses ke semua server.
          </p>
        </div>
      </div>

      <div className="twoCol">
        <section className="panel">
          <div className="panelHead">
            <h2>Buat Akun Baru</h2>
          </div>
          <form className="stackForm" onSubmit={onCreateUser}>
            <label>
              Username
              <input
                value={userForm.username}
                onChange={e => setUserForm({ ...userForm, username: e.target.value })}
                minLength={3}
                maxLength={80}
                required
              />
            </label>
            <label>
              Password (12–72 karakter)
              <PasswordField
                value={userForm.password}
                onChange={e => setUserForm({ ...userForm, password: e.target.value })}
                required
                minLength={12}
                maxLength={72}
                autoComplete="new-password"
              />
            </label>
            <label>
              Peran (Role)
              <select
                value={userForm.role}
                onChange={e => setUserForm({ ...userForm, role: e.target.value })}
              >
                <option value="user">User</option>
                <option value="admin">Admin</option>
              </select>
            </label>
            <button className="primary" disabled={isCreating}>
              {isCreating ? "Menyimpan…" : "Buat Akun"}
            </button>
          </form>
        </section>

        <section className="panel">
          <div className="panelHead">
            <h2>Daftar Pengguna</h2>
            <span className="muted smallText">{users.length} pengguna</span>
          </div>
          {users.length === 0 ? (
            <Empty
              title="Belum ada pengguna"
              desc="Buat akun pengguna baru melalui formulir di samping."
            />
          ) : (
            <div className="userList">
              {users.map(u => {
                const isSelf = Number(u.id) === Number(currentUser.id);
                const isRowBusy = busyKey === `user:${u.id}`;
                const isRestricted = u.role !== "admin" && Boolean(u.restrict_connections);
                const accessLabel = isRestricted
                  ? `${(u.allowed_connection_ids || []).length}/${connections.length} Server`
                  : "Semua Server";
                const hasSqlAccess = u.role === "admin" || Boolean(u.can_run_sql);
                return (
                  <div className="userRow" key={u.id}>
                    <div className="userRowMain">
                      <div className="userAvatar">
                        {(u.username || "?").slice(0, 1).toUpperCase()}
                      </div>
                      <div className="userInfo">
                        <div className="userTitleLine">
                          <b className="userName" title={u.username}>{u.username}</b>
                          <span className={`status ${u.active ? "connected" : "error"}`}>
                            {u.active ? "Aktif" : "Nonaktif"}
                          </span>
                        </div>
                        <div className="userBadges">
                          <span className="userRoleText">{u.role}</span>
                          <span className="userMetaDot" aria-hidden="true">·</span>
                          <span className={`accessBadge ${isRestricted ? "restricted" : ""}`}>
                            {accessLabel}
                          </span>
                          {hasSqlAccess && <span className="sqlAccessBadge">Query Lab</span>}
                        </div>
                      </div>
                    </div>
                    <div className="rowActions userRowActions">
                      <select
                        className="roleSelect"
                        aria-label={`Ubah peran ${u.username}`}
                        value={u.role}
                        disabled={isSelf || isRowBusy}
                        title={isSelf ? "Tidak dapat mengubah peran akun sendiri" : "Ubah peran pengguna"}
                        onChange={e => onRequestRoleChange(u, e.target.value)}
                      >
                        <option value="user">user</option>
                        <option value="admin">admin</option>
                      </select>
                      {onOpenUserAccess && (
                        <button
                          type="button"
                          className="secondary smallButton"
                          disabled={u.role === "admin" || isRowBusy}
                          title={
                            u.role === "admin"
                              ? "Admin selalu memiliki akses ke semua server"
                              : "Atur batas akses server MySQL"
                          }
                          onClick={() => onOpenUserAccess(u)}
                        >
                          <Icon name="lock" size={13} /> Akses
                        </button>
                      )}
                      <button
                        type="button"
                        className="secondary smallButton"
                        disabled={isSelf || isRowBusy}
                        title={isSelf ? "Gunakan menu Ganti Password untuk akun sendiri" : "Reset password user"}
                        onClick={() => onOpenResetPassword(u)}
                      >
                        Reset
                      </button>
                      <button
                        type="button"
                        className="secondary smallButton"
                        disabled={isSelf || isRowBusy}
                        title={isSelf ? "Tidak dapat menonaktifkan akun sendiri" : ""}
                        onClick={() => (u.active ? onRequestDeactivate(u) : onActivateUser(u))}
                      >
                        {u.active ? "Nonaktifkan" : "Aktifkan"}
                      </button>
                      <button
                        type="button"
                        className="iconButton dangerText"
                        disabled={isSelf || isRowBusy}
                        aria-label={`Hapus akun ${u.username}`}
                        title={isSelf ? "Tidak dapat menghapus akun sendiri" : `Hapus akun ${u.username}`}
                        onClick={() => onRequestDeleteUser(u)}
                      >
                        <Icon name="trash" size={15} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </>
  );
}
