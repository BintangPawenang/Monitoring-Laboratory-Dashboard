CREATE DATABASE IF NOT EXISTS monitoring_core
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

USE monitoring_core;

CREATE TABLE IF NOT EXISTS users (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  username VARCHAR(80) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  role ENUM('admin','user') NOT NULL DEFAULT 'user',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  restrict_connections TINYINT(1) NOT NULL DEFAULT 0,
  token_version INT UNSIGNED NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS server_connections (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  connection_name VARCHAR(120) NOT NULL,
  host VARCHAR(255) NOT NULL,
  port INT NOT NULL DEFAULT 3306,
  mysql_username VARCHAR(120) NOT NULL,
  password_encrypted TEXT NOT NULL,
  ssl_enabled TINYINT(1) NOT NULL DEFAULT 0,
  status ENUM('connected','disconnected','error') NOT NULL DEFAULT 'disconnected',
  last_discovered_at DATETIME NULL,
  last_error VARCHAR(500) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_server_connection_name (connection_name),
  UNIQUE KEY uq_server_connection_endpoint (host, port, mysql_username)
);

CREATE TABLE IF NOT EXISTS discovered_databases (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  connection_id BIGINT UNSIGNED NOT NULL,
  schema_name VARCHAR(255) NOT NULL,
  last_seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_connection_schema (connection_id, schema_name),
  CONSTRAINT fk_db_connection FOREIGN KEY (connection_id)
    REFERENCES server_connections(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS discovered_tables (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  database_id BIGINT UNSIGNED NOT NULL,
  table_name VARCHAR(255) NOT NULL,
  table_type VARCHAR(40) NOT NULL,
  last_seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_database_table (database_id, table_name),
  CONSTRAINT fk_table_database FOREIGN KEY (database_id)
    REFERENCES discovered_databases(id) ON DELETE CASCADE
);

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
);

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
);

CREATE TABLE IF NOT EXISTS user_connection_access (
  user_id BIGINT UNSIGNED NOT NULL,
  connection_id BIGINT UNSIGNED NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, connection_id),
  CONSTRAINT fk_uca_user FOREIGN KEY (user_id)
    REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_uca_connection FOREIGN KEY (connection_id)
    REFERENCES server_connections(id) ON DELETE CASCADE
);
