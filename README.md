# DB Viewer: Multi-MySQL Read-Only

Dashboard web untuk menghubungkan satu pusat pemantauan ke beberapa server MySQL melalui Automatic Discovery. Admin mengelola koneksi server MySQL sumber, hak akses pengguna, dan audit aktivitas, sedangkan pengguna aktif dapat menelusuri database, isi tabel, tren numerik, dan status kesehatan server secara baca-saja.

## Fitur yang tersedia

- Login sesi JWT via cookie `HttpOnly` (`SameSite=Strict`), timing-safe credential check, limiter dual per-IP & per-akun (`skipSuccessfulRequests`), serta revokasi sesi via `token_version`.
- Kontrol akses berbasis peran (`admin` dan `user`), redaksi host/port/error mentah bagi non-admin, **PII & credential masking** otomatis (`[TERLINDUNGI]` untuk kolom password/secret/token serta masking parsial email/telepon untuk non-admin + anti *search-oracle* & opsional `SENSITIVE_DENY_TABLES`), perlindungan transaksional **Last Active Admin**, serta **Hak Akses Granular per Server** (`user_connection_access`).
- Manajemen koneksi server MySQL (tambah, edit, tes koneksi, discovery manual, hapus) dengan enkripsi password `AES-256-GCM` dan sinkronisasi aman terhadap background discovery.
- Allowlist host mendukung hostname, IP, dan subnet **IPv4 CIDR** (`10.20.30.0/24`), proteksi resolusi DNS metadata (`MYSQL_STRICT_DNS_ALLOWLIST`), sesi `SET SESSION TRANSACTION READ ONLY` (fail-closed bila `ENFORCE_READONLY_GRANTS=true`), serta inspeksi grant termasuk role MySQL 8 (`SHOW GRANTS ... USING`).
- Health monitor paralel tiap 20 detik, Auto-Discovery terjadwal berkala, serta **Monitoring Harian & SLA Kesegaran Data** di halaman Ringkasan (deteksi pipeline *stale* terhadap `FRESHNESS_SLA_SECONDS`, cakupan entitas/ruangan sunyi berbasis relasi FK, peringatan status gagal & pelanggaran batas parameter dengan 1-klik *drill-through*), plus HMI Status Banner dengan acknowledgment alarm persisten di database beserta catatan tindak lanjut opsional (`note`).
- **Tab Analitik (`POST /api/analytics/query`)**: agregasi deret waktu & per grup di sisi server (rata-rata, minimum, maksimum, total, hitung baris per jam/hari/minggu/bulan), **Unit Guard** pencegah pencampuran satuan berbeda, garis batas ambang parameter, perbandingan periode sebelumnya, pemisahan entitas tanpa data (*zero-data*), grafik SVG + tabel data alternatif (WCAG 2.2 AA), ekspor CSV, dan *drill-down* langsung ke baris mentah di Explorer.
- **Query Lab Read-Only (`/query/*`)**: editor SQL baca-saja (`SELECT`, `WITH`, `EXPLAIN`) bagi admin atau akun berizin `can_run_sql`, dilengkapi proteksi tokenizer anti-mutasi, batas baris (`QUERY_LAB_MAX_ROWS`), pembatalan kueri aktif (`KILL QUERY`), petunjuk skema per database, query tersimpan, analisis `EXPLAIN`, serta proteksi **anti-bypass PII masking** via metadata kolom asli.
- **Laporan Snapshot Monitoring**: dialog ringkasan siap cetak (`PDF` via print browser atau unduh arsip JSON).
- **Observability & Telemetri (`GET /api/observability/metrics`)**: pemantauan latensi query `p50`/`p95`, daftar *slow query* (di atas `SLOW_QUERY_MS`), statistik error/ekspor, serta ringkasan adopsi fitur 7 hari di halaman Log Aktivitas admin.
- **Fase 3 — Monitor Kualitas Data Otomatis, Rollup Cache & Virtualisasi Tabel**:
  - **Data Quality Monitor (`data_quality_checks`)**: pemindaian baca-saja otomatis untuk kolom `VARCHAR` mencapai batas panjang (tanpa membocorkan nilai PII mentah), duplikat timestamp, jeda telemetri >3× SLA (`DATA_QUALITY_GAP_THRESHOLD_SEC`), lonjakan `NULL` (`DATA_QUALITY_NULL_SPIKE_PCT`), dan pelanggaran ambang parameter, dengan *drill-down* langsung dari tab Ringkasan & Laporan Snapshot.
  - **Materialized Rollup Cache (`analytics_rollup_cache`)**: pra-agregasi aditif berbobot (harian & per jam) di `monitoring_core` untuk analitik berlatensi rendah dan rekonsiliasi konsisten terhadap sumber langsung.
  - **Virtualisasi Tabel Skala Besar**: mendukung tampilan `25` / `50` / `100` / `250` / `500` baris per halaman dengan *virtual windowing* otomatis di atas 100 baris agar rendering tetap ringan.
- Database Explorer: pengelompokan **Tabel vs View**, pencarian database & tabel, **Filter Builder Multi-Kolom (AND)** sadar tipe data (rentang tanggal dengan preset *Hari Ini / 24 Jam / 7 Hari*, operator numerik `> / < / BETWEEN`, `IS NULL/NOT NULL`, URL shareable), **Struktur Kolom & Kamus Data** (`GET/PUT /api/dictionary`, komentar kolom/tabel, relasi FK masuk/keluar, klik nilai FK untuk lompat ke record induk), hitungan baris akurat untuk *view* & perkiraan baris untuk tabel, pagination `25`/`50`/`100` dengan **keyset cursor** aman pada Primary Key tunggal serta sort deterministik pada *Composite PK* & *view*, **Multi-Sort (`Shift+Klik`)** hingga 3 kolom, **Row Detail Drawer** (pencarian kolom dalam baris, salin JSON, pembeda `NULL` vs `KOSONG`, navigasi FK), toggle Wrap Teks & sembunyikan kolom, *skeleton rows*, ringkasan agregasi terfilter server (`/tables/:id/summary`) & sparkline anti-campur-satuan + tabel alternatif aksesibel, pembatalan query di server (`KILL QUERY`), serta **ekspor streaming** CSV & JSON penuh sesuai filter aktif (maks. 5.000 baris / 10 MB, terlindung dari CSV formula injection & PII masking).
- Aksesibilitas & Produktivitas: skip-link (`Lewati ke konten utama`), atribut `role="grid"`/`aria-*`, serta pintasan keyboard global (`/` cari, `r` muat ulang, `?` modal pintasan & glosarium).
- Kontrol polling real-time (`Jeda`/`Lanjutkan` serta interval `3 dtk`, `10 dtk`, `30 dtk`, dan `Manual`), riwayat Back/Forward browser tanpa merusak stack histori, serta dukungan tema **Mode Terang & Mode Gelap**.
- Manajemen pengguna lengkap (buat akun, ubah peran, atur batas server per akun, aktif/nonaktifkan, reset password, hapus akun dengan dialog konfirmasi) dan Log Aktivitas ber-pagination dengan filter aksi, username/Sistem, rentang tanggal zona-waktu akurat, dan ekspor CSV.
- Keamanan & Observabilitas: header CSP + keamanan Next.js, Next.js `/api/*` `rewrites` opsional (`API_PROXY_TARGET`), `X-Request-Id` correlation & structured JSON logging (`logger.js`), Docker Compose & GitHub Actions CI, serta Error Boundary.

## Prasyarat

- Node.js 20+
- MySQL 8+ atau MariaDB 10.4+ untuk database inti (`monitoring_core`) dan server sumber yang dipantau.
- Akses jaringan dari backend ke server MySQL yang dipantau.

## Menjalankan Secara Lokal

1. Buat database inti dan tabel:

   ```bash
   mysql -u root -p < backend/schema.sql
   ```

2. Salin `.env.example` menjadi `.env`, lalu isi kredensial database inti, `JWT_SECRET` (minimal 32 karakter), `CREDENTIAL_ENCRYPTION_KEY` (64 karakter hex), dan `ADMIN_PASSWORD` (minimal 12 karakter).

   Buat nilai acak:

   ```bash
   openssl rand -hex 32
   ```

   Gunakan hasil pertama untuk `JWT_SECRET` dan hasil kedua untuk `CREDENTIAL_ENCRYPTION_KEY`.

3. Isi `MYSQL_ALLOWED_HOSTS` dengan hostname, IP, atau subnet CIDR IPv4 server MySQL yang disetujui (contoh: `127.0.0.1,localhost,10.20.0.0/24`). Jangan gunakan wildcard.

4. Install dependencies dan jalankan:

   ```bash
   npm install
   npm run dev
   ```

5. Buka `http://localhost:3000`. API berjalan di `http://localhost:4000`.

6. Login memakai `ADMIN_USERNAME` dan `ADMIN_PASSWORD` dari `.env`. Ganti password admin setelah login pertama melalui ikon kunci di sidebar.

## Menjalankan via Docker Compose (Same-Origin Ready)

Repository menyertakan `Dockerfile.api`, `Dockerfile.web`, dan `docker-compose.yml` yang menjalankan MySQL core, backend API, dan frontend Next.js dengan proxy `/api/*` satu origin (`API_PROXY_TARGET=http://api:4000`):

```bash
docker compose up --build -d
```

Pastikan variabel wajib di `.env` (`CORE_DB_PASSWORD`, `JWT_SECRET`, `CREDENTIAL_ENCRYPTION_KEY`, `ADMIN_PASSWORD`) sudah terisi sebelum menjalankan Docker Compose.

## Pengujian

- Jalankan seluruh test backend + frontend: `npm test` (set `TEST_DB_NAME` bila ingin mengarahkan test backend ke database terisolasi).
- Test unit frontend saja: `npm run test:web`
- Test API backend saja: `npm run test:api`

## Variabel Environment Utama

Lihat [.env.example](.env.example) untuk daftar lengkap:

- `PORT`, `NODE_ENV`, `WEB_ORIGIN`, `NEXT_PUBLIC_API_URL`, `API_PROXY_TARGET`, `COOKIE_SECURE`, `TRUST_PROXY`
- `JWT_SECRET` (min. 32 karakter), `CREDENTIAL_ENCRYPTION_KEY` (64 hex), `ADMIN_USERNAME`, `ADMIN_PASSWORD`
- `CORE_DB_HOST`, `CORE_DB_PORT`, `CORE_DB_USER`, `CORE_DB_PASSWORD`, `CORE_DB_NAME`, `TEST_DB_NAME`
- `MYSQL_ALLOWED_HOSTS` (daftar hostname, IP, atau IPv4 CIDR dipisah koma)
- `MYSQL_SSL_REJECT_UNAUTHORIZED` (default `true`), `MYSQL_SSL_CA_PATH` / `MYSQL_SSL_CA`, `MYSQL_STRICT_DNS_ALLOWLIST` (default `false`)
- `ENFORCE_READONLY_GRANTS` (default `false`; set `true` untuk fail-closed session READ ONLY & menolak akun berhak tulis)
- `PII_MASKING_ENABLED` (default `true`; menyamarkan kolom kredensial plaintext bagi semua peran dan PII bagi non-admin), `SENSITIVE_DENY_TABLES` (daftar nama tabel sensitif dipisah koma yang diblokir bagi non-admin), `FRESHNESS_SLA_SECONDS` (default `300`; batas usia data sebelum Ringkasan menandai pipeline tertunda)
- `USER_CACHE_TTL_MS` (default `5000`; set `0` pada deployment multi-replica), `LOG_FORMAT` (`json` / `pretty`)
- `HEALTH_INTERVAL_MS` (`20000`), `DISCOVERY_INTERVAL_MS` (`300000`, `0` untuk nonaktif), `ACTIVITY_RETENTION_DAYS` (`90`)
- `SLOW_QUERY_MS` (default `1000`; ambang log *slow query* untuk Observability)
- `QUERY_LAB_ALLOW_ALL_USERS` (default `false`; bila `true`, seluruh user aktif dapat mengakses Query Lab tanpa penandaan manual)
- `QUERY_LAB_MAX_ROWS` (default `1000`; batas maksimal baris per eksekusi `SELECT`/`WITH` di Query Lab)
- `DATA_QUALITY_INTERVAL_MS` (default `300000`, `0` untuk nonaktif), `DATA_QUALITY_GAP_THRESHOLD_SEC` (`15`), `DATA_QUALITY_NULL_SPIKE_PCT` (`20`)
- `ROLLUP_AUTO_THRESHOLD_ROWS` (default `500000`), `ROLLUP_MAX_AGE_SECONDS` (`300`)

## Rekomendasi Index DBA pada Server Sumber

Untuk tabel berfrekuensi tinggi (mis. pembacaan sensor setiap 5 detik) agar pengurutan dan filter rentang waktu tidak memicu *full table scan*, DBA dapat menerapkan indeks komposit yang disediakan di [`sql/recommended-source-indexes.sql`](sql/recommended-source-indexes.sql). Aplikasi tidak pernah menjalankan DDL terhadap server sumber.

## Menambahkan server MySQL

Gunakan akun khusus baca-saja pada server yang dipantau:

```sql
CREATE USER 'monitor_user'@'10.0.0.%'
IDENTIFIED BY 'use-a-long-unique-password';

GRANT SELECT, SHOW VIEW ON *.* TO 'monitor_user'@'10.0.0.%';
```

## Catatan penting sebelum produksi

- Atur `COOKIE_SECURE=true` di belakang HTTPS.
- Sajikan frontend dan API di origin yang sama (mis. lewat `API_PROXY_TARGET` + `NEXT_PUBLIC_API_URL=/api`, atau reverse proxy Nginx/Caddy) karena cookie sesi memakai `SameSite=Strict`.
- Aktifkan `ENFORCE_READONLY_GRANTS=true` dan biarkan `MYSQL_SSL_REJECT_UNAUTHORIZED=true` dengan CA terpercaya.
- Untuk multi-instance/cluster API, set `USER_CACHE_TTL_MS=0` serta gunakan shared store jika memakai sticky/shared rate limit.

## Struktur

```text
sql/
  recommended-source-indexes.sql
backend/
  schema.sql
  src/
    activity.js
    auth.js
    config.js
    connections.js
    core-db.js
    crypto.js
    data-quality.js
    logger.js
    observability.js
    privacy.js
    rollup-cache.js
    server.js
    sql-guard.js
    table-query.js
    middleware/
      validate.js
    routes/
      analytics-routes.js
      auth-routes.js
      connections-routes.js
      dictionary-routes.js
      query-routes.js
      tables-routes.js
      users-routes.js
  tests/
    api.test.js
frontend/
  next.config.js
  app/
    error.js
    globals.css
    icon.svg
    layout.js
    page.js
    lib/
      api.js
      helpers.mjs
    components/
      ActivityTab.js
      AnalyticsTab.js
      ConnectionsTab.js
      DataQualityPanel.js
      DataTable.js
      DatabaseExplorerTab.js
      FilterBuilder.js
      HmiStatusBanner.js
      Icons.js
      Modals.js
      OverviewTab.js
      QueryLabTab.js
      ReportSnapshotModal.js
      RowDetailDrawer.js
      SharedUi.js
      UsersTab.js
  tests/
    helpers.test.mjs
Dockerfile.api
Dockerfile.web
docker-compose.yml
.github/workflows/ci.yml
```
