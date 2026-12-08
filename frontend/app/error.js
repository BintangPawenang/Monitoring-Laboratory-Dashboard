"use client";

export default function GlobalError({ error, reset }) {
  return (
    <main className="loginShell">
      <section className="loginCard" role="alert">
        <p className="eyebrow">PEMULIHAN ANTARMUKA</p>
        <h1>Terjadi kesalahan tampilan</h1>
        <p className="muted">
          Aplikasi mengalami gangguan rendering yang tidak terduga. Data server tidak terpengaruh.
        </p>
        {error?.message && <div className="error">{error.message}</div>}
        <div className="modalActions">
          <button
            type="button"
            className="secondary"
            onClick={() => {
              if (typeof window !== "undefined") window.location.reload();
            }}
          >
            Muat Ulang Halaman
          </button>
          <button type="button" className="primary" onClick={() => reset?.()}>
            Coba Lagi
          </button>
        </div>
      </section>
    </main>
  );
}
