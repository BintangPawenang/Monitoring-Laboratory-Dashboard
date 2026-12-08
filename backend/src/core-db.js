const mysql = require("mysql2/promise");
const { core } = require("./config");

const pool = mysql.createPool({
  ...core,
  waitForConnections: true,
  connectionLimit: 8,
  queueLimit: 50,
  enableKeepAlive: true,
  timezone: "Z",
  supportBigNumbers: true,
  bigNumberStrings: true
});

pool.on("connection", conn => {
  conn.query("SET time_zone = '+00:00'", () => {});
});

async function ensureCoreSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS activity_logs (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      user_id BIGINT UNSIGNED NULL,
      action VARCHAR(100) NOT NULL,
      connection_id BIGINT UNSIGNED NULL,
      details JSON NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_activity_created (created_at),
      INDEX idx_activity_action_id (action, id),
      CONSTRAINT fk_activity_user FOREIGN KEY (user_id)
        REFERENCES users(id) ON DELETE SET NULL
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS alarm_acknowledgments (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      fingerprint VARCHAR(255) NOT NULL UNIQUE,
      priority VARCHAR(20) NOT NULL DEFAULT 'HIGH',
      reason VARCHAR(300) NOT NULL DEFAULT '',
      servers_json JSON NULL,
      acknowledged_by_user_id BIGINT UNSIGNED NULL,
      acknowledged_by VARCHAR(80) NOT NULL,
      acknowledged_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_ack_time (acknowledged_at),
      CONSTRAINT fk_ack_user FOREIGN KEY (acknowledged_by_user_id)
        REFERENCES users(id) ON DELETE SET NULL
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_connection_access (
      user_id BIGINT UNSIGNED NOT NULL,
      connection_id BIGINT UNSIGNED NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, connection_id),
      CONSTRAINT fk_uca_user FOREIGN KEY (user_id)
        REFERENCES users(id) ON DELETE CASCADE,
      CONSTRAINT fk_uca_connection FOREIGN KEY (connection_id)
        REFERENCES server_connections(id) ON DELETE CASCADE
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS data_dictionary (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      connection_id BIGINT UNSIGNED NOT NULL,
      schema_name VARCHAR(128) NOT NULL,
      table_name VARCHAR(128) NOT NULL,
      column_name VARCHAR(128) NOT NULL DEFAULT '',
      description VARCHAR(1000) NOT NULL DEFAULT '',
      unit VARCHAR(64) NOT NULL DEFAULT '',
      metric_formula VARCHAR(500) NOT NULL DEFAULT '',
      updated_by VARCHAR(80) NOT NULL DEFAULT '',
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_dict_target (connection_id, schema_name, table_name, column_name),
      INDEX idx_dict_table (connection_id, schema_name, table_name),
      CONSTRAINT fk_dict_connection FOREIGN KEY (connection_id)
        REFERENCES server_connections(id) ON DELETE CASCADE
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS saved_queries (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      user_id BIGINT UNSIGNED NOT NULL,
      connection_id BIGINT UNSIGNED NOT NULL,
      schema_name VARCHAR(128) NOT NULL DEFAULT '',
      title VARCHAR(120) NOT NULL,
      sql_text TEXT NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_saved_queries_user (user_id, updated_at),
      CONSTRAINT fk_sq_user FOREIGN KEY (user_id)
        REFERENCES users(id) ON DELETE CASCADE,
      CONSTRAINT fk_sq_connection FOREIGN KEY (connection_id)
        REFERENCES server_connections(id) ON DELETE CASCADE
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS ui_events (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      user_id BIGINT UNSIGNED NULL,
      event_name VARCHAR(64) NOT NULL,
      target VARCHAR(160) NOT NULL DEFAULT '',
      meta_json JSON NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_ui_events_created (created_at),
      INDEX idx_ui_events_name_created (event_name, created_at),
      CONSTRAINT fk_ui_events_user FOREIGN KEY (user_id)
        REFERENCES users(id) ON DELETE SET NULL
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS data_quality_checks (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      connection_id BIGINT UNSIGNED NOT NULL,
      database_id BIGINT UNSIGNED NOT NULL,
      table_id BIGINT UNSIGNED NOT NULL,
      schema_name VARCHAR(128) NOT NULL,
      table_name VARCHAR(128) NOT NULL,
      check_type VARCHAR(40) NOT NULL,
      severity VARCHAR(16) NOT NULL DEFAULT 'medium',
      column_name VARCHAR(128) NOT NULL DEFAULT '',
      affected_count BIGINT UNSIGNED NOT NULL DEFAULT 0,
      total_rows BIGINT UNSIGNED NOT NULL DEFAULT 0,
      metric_value DECIMAL(12,2) NULL,
      summary_text VARCHAR(500) NOT NULL DEFAULT '',
      details_json JSON NULL,
      checked_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_dq_finding (table_id, check_type, column_name),
      INDEX idx_dq_conn_time (connection_id, checked_at),
      INDEX idx_dq_severity (severity, affected_count),
      CONSTRAINT fk_dq_connection FOREIGN KEY (connection_id)
        REFERENCES server_connections(id) ON DELETE CASCADE
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS analytics_rollup_cache (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      connection_id BIGINT UNSIGNED NOT NULL,
      table_id BIGINT UNSIGNED NOT NULL,
      granularity VARCHAR(16) NOT NULL,
      value_column VARCHAR(128) NOT NULL,
      parameter_column VARCHAR(128) NOT NULL DEFAULT '',
      parameter_id VARCHAR(64) NOT NULL DEFAULT '',
      bucket VARCHAR(32) NOT NULL,
      row_count BIGINT UNSIGNED NOT NULL DEFAULT 0,
      sum_value DOUBLE NULL,
      min_value DOUBLE NULL,
      max_value DOUBLE NULL,
      violation_count BIGINT UNSIGNED NOT NULL DEFAULT 0,
      refreshed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_rollup_bucket (table_id, granularity, value_column, parameter_column, parameter_id, bucket),
      INDEX idx_rollup_lookup (table_id, granularity, value_column, parameter_id, bucket),
      CONSTRAINT fk_rollup_connection FOREIGN KEY (connection_id)
        REFERENCES server_connections(id) ON DELETE CASCADE
    )
  `);

  const migrations = [
    ["users", "token_version", "INT UNSIGNED NOT NULL DEFAULT 1"],
    ["users", "restrict_connections", "TINYINT(1) NOT NULL DEFAULT 0"],
    ["users", "can_run_sql", "TINYINT(1) NOT NULL DEFAULT 0"],
    ["server_connections", "ssl_enabled", "TINYINT(1) NOT NULL DEFAULT 0"],
    ["alarm_acknowledgments", "note", "VARCHAR(500) NOT NULL DEFAULT ''"]
  ];

  for (const [tableName, columnName, definition] of migrations) {
    const [found] = await pool.execute(
      `SELECT COUNT(*) AS total
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
      [tableName, columnName]
    );
    if (!Number(found[0]?.total || 0)) {
      await pool.query(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
    }
  }

  const indexMigrations = [
    {
      table: "activity_logs",
      index: "idx_activity_action_id",
      sql: "ALTER TABLE activity_logs ADD INDEX idx_activity_action_id (action, id)",
      optionalUnique: false
    },
    {
      table: "server_connections",
      index: "uq_server_connection_name",
      sql: "ALTER TABLE server_connections ADD UNIQUE KEY uq_server_connection_name (connection_name)",
      optionalUnique: true
    },
    {
      table: "server_connections",
      index: "uq_server_connection_endpoint",
      sql: "ALTER TABLE server_connections ADD UNIQUE KEY uq_server_connection_endpoint (host, port, mysql_username)",
      optionalUnique: true
    }
  ];

  for (const idx of indexMigrations) {
    const [found] = await pool.execute(
      `SELECT COUNT(*) AS total
       FROM INFORMATION_SCHEMA.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?`,
      [idx.table, idx.index]
    );
    if (!Number(found[0]?.total || 0)) {
      try {
        await pool.query(idx.sql);
      } catch (err) {
        if (idx.optionalUnique) {
          console.warn(`Could not add unique index ${idx.index} on ${idx.table}:`, err.message);
        } else {
          throw err;
        }
      }
    }
  }
}

pool.ensureCoreSchema = ensureCoreSchema;
module.exports = pool;
