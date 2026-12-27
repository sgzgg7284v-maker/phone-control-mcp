-- phone-control MCP / SQLite schema（仅用于本地单进程开发与验证）
-- 生产多实例请使用 PostgreSQL（schema.pg.sql）。

CREATE TABLE IF NOT EXISTS devices (
  device_id       TEXT PRIMARY KEY,
  name            TEXT NOT NULL DEFAULT '',
  secret_hash     TEXT NOT NULL,
  owner           TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  last_seen_at    INTEGER,
  revoked_at      INTEGER
);

CREATE TABLE IF NOT EXISTS pair_codes (
  code            TEXT PRIMARY KEY,
  owner           TEXT NOT NULL,
  expires_at      INTEGER NOT NULL,
  used_at         INTEGER,
  used_device_id  TEXT
);

CREATE TABLE IF NOT EXISTS commands (
  request_id        TEXT PRIMARY KEY,
  device_id         TEXT NOT NULL,
  owner             TEXT NOT NULL,
  tool              TEXT NOT NULL,
  arguments         TEXT NOT NULL,
  status            TEXT NOT NULL,
  created_at        INTEGER NOT NULL,
  dispatched_at     INTEGER,
  finished_at       INTEGER,
  deadline_at       INTEGER NOT NULL,
  result            TEXT,
  result_expires_at INTEGER,
  error             TEXT
);

CREATE INDEX IF NOT EXISTS idx_commands_device_status
  ON commands (device_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_commands_result_expiry
  ON commands (result_expires_at);