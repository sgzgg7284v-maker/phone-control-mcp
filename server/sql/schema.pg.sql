-- phone-control MCP / PostgreSQL schema
-- 所有时间列都是 epoch 毫秒（BIGINT），跨实例一致，不依赖数据库时区。

CREATE TABLE IF NOT EXISTS devices (
  device_id       TEXT PRIMARY KEY,
  name            TEXT NOT NULL DEFAULT '',
  secret_hash     TEXT NOT NULL,              -- sha256(device_secret) 十六进制
  owner           TEXT NOT NULL,              -- 绑定的 MCP 用户标识
  created_at      BIGINT NOT NULL,
  last_seen_at    BIGINT,
  revoked_at      BIGINT
);

CREATE TABLE IF NOT EXISTS pair_codes (
  code            TEXT PRIMARY KEY,
  owner           TEXT NOT NULL,
  expires_at      BIGINT NOT NULL,
  used_at         BIGINT,
  used_device_id  TEXT
);

CREATE TABLE IF NOT EXISTS commands (
  request_id        TEXT PRIMARY KEY,
  device_id         TEXT NOT NULL REFERENCES devices(device_id),
  owner             TEXT NOT NULL,
  tool              TEXT NOT NULL,
  arguments         JSONB NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('queued', 'dispatched', 'done', 'expired')),
  created_at        BIGINT NOT NULL,
  dispatched_at     BIGINT,
  finished_at       BIGINT,
  deadline_at       BIGINT NOT NULL,          -- 工具级执行截止时间（90s / handoff 660s）
  result            JSONB,                    -- MCP tools/call 结果 { content, isError? }
  result_expires_at BIGINT,                   -- 结果暂存 5 分钟后清理
  error             TEXT
);

CREATE INDEX IF NOT EXISTS idx_commands_device_status
  ON commands (device_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_commands_result_expiry
  ON commands (result_expires_at);