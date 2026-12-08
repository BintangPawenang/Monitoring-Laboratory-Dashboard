-- Rekomendasi DDL untuk DBA pada Server Sumber (MySQL 8+ / MariaDB 10.4+)
-- File ini TIDAK dijalankan otomatis oleh DB Viewer (aplikasi bersifat strictly read-only).
-- Tujuan: Menghilangkan full table scan + Using filesort pada tabel telemetry frekuensi tinggi.

-- 1. Index waktu pada pengukuran untuk ORDER BY waktu_pengukuran DESC & filter rentang tanggal
--    Pada tabel produksi besar di InnoDB, gunakan: ALGORITHM=INPLACE, LOCK=NONE
CREATE INDEX idx_pengukuran_waktu
  ON db_monitoring_lab.pengukuran (waktu_pengukuran DESC, id_pengukuran DESC);

CREATE INDEX idx_pengukuran_param_waktu
  ON db_monitoring_lab.pengukuran (id_parameter, waktu_pengukuran DESC);

CREATE INDEX idx_pengukuran_sensor_waktu
  ON db_monitoring_lab.pengukuran (id_sensor, id_parameter, waktu_pengukuran DESC);

-- 2. Index waktu per alat pada tabel kalibrasi
CREATE INDEX idx_kalibrasi_alat_tanggal
  ON db_kalibrasi_alat.kalibrasi (id_alat, tanggal DESC);

-- 3. (Opsional) Transparansi definisi VIEW & EXPLAIN untuk akun monitoring read-only:
-- GRANT SHOW VIEW ON db_monitoring_lab.* TO 'viewer_monitor'@'%';
-- GRANT SHOW VIEW ON db_kalibrasi_alat.* TO 'viewer_monitor'@'%';

-- 4. (Opsional DBA Security) Hapus FK duplikat jika tidak dipakai aplikasi pengirim dan
--    migrasikan kolom password plaintext pada db_monitoring_lab.pengguna ke bcrypt/Argon2 hash
--    serta perlebar kolom email dari varchar(50) menjadi varchar(120) agar tidak terpotong.

-- 5. (Opsional Fase 3 Rollup Sumber >500rb Baris) Template tabel agregasi per jam/hari untuk DBA:
-- CREATE TABLE IF NOT EXISTS db_monitoring_lab.pengukuran_rollup_hourly (
--   bucket DATETIME NOT NULL,
--   id_parameter INT NOT NULL,
--   row_count BIGINT UNSIGNED NOT NULL,
--   sum_value DOUBLE NOT NULL,
--   min_value DOUBLE NOT NULL,
--   max_value DOUBLE NOT NULL,
--   refreshed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
--   PRIMARY KEY (bucket, id_parameter)
-- );
-- INSERT INTO db_monitoring_lab.pengukuran_rollup_hourly
--   (bucket, id_parameter, row_count, sum_value, min_value, max_value)
-- SELECT DATE_FORMAT(waktu_pengukuran, '%Y-%m-%d %H:00:00'), id_parameter,
--        COUNT(*), SUM(nilai_pengukuran), MIN(nilai_pengukuran), MAX(nilai_pengukuran)
-- FROM db_monitoring_lab.pengukuran
-- WHERE waktu_pengukuran >= DATE_SUB(NOW(), INTERVAL 2 DAY)
-- GROUP BY 1, 2
-- ON DUPLICATE KEY UPDATE
--   row_count = VALUES(row_count),
--   sum_value = VALUES(sum_value),
--   min_value = VALUES(min_value),
--   max_value = VALUES(max_value);
