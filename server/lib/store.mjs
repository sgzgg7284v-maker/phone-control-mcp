// phone-control MCP —— 持久化存储层
// 生产：PostgreSQL（多实例共享队列，行锁/advisory lock 保证一台手机同一时刻只派发一个任务）
// 本地开发与测试：SQLite（node:sqlite 内置模块）
// 所有时间参数都是 epoch 毫秒整数。

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SQL_DIR = join(HERE, '..', 'sql');

function normalizeCommand(row) {
  if (!row) return null;
  return {
    requestId: row.request_id,
    deviceId: row.device_id,
    owner: row.owner,
    tool: row.tool,
    arguments: typeof row.arguments === 'string' ? JSON.parse(row.arguments) : row.arguments,
    status: row.status,
    createdAt: Number(row.created_at),
    dispatchedAt: row.dispatched_at == null ? null : Number(row.dispatched_at),
    finishedAt: row.finished_at == null ? null : Number(row.finished_at),
    deadlineAt: Number(row.deadline_at),
    result: row.result == null ? null : (typeof row.result === 'string' ? JSON.parse(row.result) : row.result),
    resultExpiresAt: row.result_expires_at == null ? null : Number(row.result_expires_at),
    error: row.error ?? null,
  };
}

export class SqliteStore {
  constructor(file) {
    this.file = file;
    this.db = null;
  }

  async init() {
    const { DatabaseSync } = await import('node:sqlite');
    this.db = new DatabaseSync(this.file);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec(readFileSync(join(SQL_DIR, 'schema.sqlite.sql'), 'utf8'));
  }

  async close() {
    if (this.db) this.db.close();
  }

  async createPairCode({ code, owner, expiresAt }) {
    this.db.prepare('INSERT INTO pair_codes (code, owner, expires_at) VALUES (?, ?, ?)').run(code, owner, expiresAt);
  }

  async consumePairCode(code, now) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare('SELECT code, owner FROM pair_codes WHERE code = ? AND used_at IS NULL AND expires_at > ?')
        .get(code, now);
      if (!row) {
        this.db.exec('ROLLBACK');
        return null;
      }
      this.db.prepare('UPDATE pair_codes SET used_at = ? WHERE code = ?').run(now, code);
      this.db.exec('COMMIT');
      return { code: row.code, owner: row.owner };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async createDevice({ deviceId, name, secretHash, owner, createdAt }) {
    this.db
      .prepare('INSERT INTO devices (device_id, name, secret_hash, owner, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(deviceId, name, secretHash, owner, createdAt);
  }

  async getDevice(deviceId) {
    const row = this.db.prepare('SELECT * FROM devices WHERE device_id = ?').get(deviceId);
    return row ? { ...row } : null;
  }

  async getActiveDeviceByOwner(owner) {
    const row = this.db
      .prepare(
        'SELECT * FROM devices WHERE owner = ? AND revoked_at IS NULL ORDER BY COALESCE(last_seen_at, created_at) DESC LIMIT 1',
      )
      .get(owner);
    return row ? { ...row } : null;
  }

  async listDevices(owner) {
    return this.db
      .prepare('SELECT device_id, name, created_at, last_seen_at, revoked_at FROM devices WHERE owner = ? ORDER BY created_at DESC')
      .all(owner)
      .map((r) => ({ ...r }));
  }

  async touchDevice(deviceId, now) {
    this.db.prepare('UPDATE devices SET last_seen_at = ? WHERE device_id = ?').run(now, deviceId);
  }

  async revokeDevice(deviceId, owner, now) {
    const res = this.db
      .prepare('UPDATE devices SET revoked_at = ? WHERE device_id = ? AND owner = ? AND revoked_at IS NULL')
      .run(now, deviceId, owner);
    return res.changes > 0;
  }

  async countRecentCommands(deviceId, since) {
    const row = this.db
      .prepare('SELECT COUNT(*) AS c FROM commands WHERE device_id = ? AND created_at >= ?')
      .get(deviceId, since);
    return Number(row.c);
  }

  async enqueueCommand({ requestId, deviceId, owner, tool, args, createdAt, deadlineAt }) {
    this.db
      .prepare(
        'INSERT INTO commands (request_id, device_id, owner, tool, arguments, status, created_at, deadline_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(requestId, deviceId, owner, tool, JSON.stringify(args ?? {}), 'queued', createdAt, deadlineAt);
  }

  async claimNextCommand(deviceId, now) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const busy = this.db
        .prepare("SELECT 1 AS x FROM commands WHERE device_id = ? AND status = 'dispatched' LIMIT 1")
        .get(deviceId);
      if (busy) {
        this.db.exec('COMMIT');
        return null;
      }
      const next = this.db
        .prepare("SELECT request_id, tool, arguments FROM commands WHERE device_id = ? AND status = 'queued' ORDER BY created_at ASC LIMIT 1")
        .get(deviceId);
      if (!next) {
        this.db.exec('COMMIT');
        return null;
      }
      const res = this.db
        .prepare("UPDATE commands SET status = 'dispatched', dispatched_at = ? WHERE request_id = ? AND status = 'queued'")
        .run(now, next.request_id);
      this.db.exec('COMMIT');
      if (res.changes !== 1) return null;
      return { requestId: next.request_id, tool: next.tool, arguments: JSON.parse(next.arguments) };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async releaseCommand(requestId) {
    this.db
      .prepare("UPDATE commands SET status = 'queued', dispatched_at = NULL WHERE request_id = ? AND status = 'dispatched'")
      .run(requestId);
  }

  async getCommand(requestId, owner) {
    const row = this.db.prepare('SELECT * FROM commands WHERE request_id = ? AND owner = ?').get(requestId, owner);
    return normalizeCommand(row);
  }

  async completeCommand({ requestId, deviceId, result, now, resultExpiresAt }) {
    const res = this.db
      .prepare(
        "UPDATE commands SET status = 'done', finished_at = ?, result = ?, result_expires_at = ?, error = NULL WHERE request_id = ? AND device_id = ? AND status <> 'done'",
      )
      .run(now, JSON.stringify(result), resultExpiresAt, requestId, deviceId);
    if (res.changes === 1) return true;
    // 已完成的重复提交属于幂等重试：不覆盖原结果
    const existing = this.db
      .prepare('SELECT 1 AS x FROM commands WHERE request_id = ? AND device_id = ? AND status = ?')
      .get(requestId, deviceId, 'done');
    return existing ? 'duplicate' : false;
  }

  async expireCommands(now) {
    const res = this.db
      .prepare(
        "UPDATE commands SET status = 'expired', finished_at = ?, error = COALESCE(error, 'timeout') WHERE status IN ('queued', 'dispatched') AND deadline_at < ?",
      )
      .run(now, now);
    return res.changes;
  }

  async purgeExpiredResults(now) {
    const res = this.db
      .prepare(
        "UPDATE commands SET result = NULL, error = COALESCE(error, 'result_expired') WHERE result IS NOT NULL AND result_expires_at IS NOT NULL AND result_expires_at < ?",
      )
      .run(now);
    return res.changes;
  }
}

export class PgStore {
  constructor(connectionString) {
    this.connectionString = connectionString;
    this.pool = null;
  }

  async init() {
    const pg = await import('pg');
    const Pool = pg.Pool ?? pg.default.Pool;
    const needsSsl = /sslmode=require/i.test(this.connectionString) || /supabase\.(co|com)/i.test(this.connectionString);
    this.pool = needsSsl
      ? new Pool({ connectionString: this.connectionString, max: 10, ssl: { rejectUnauthorized: false } })
      : new Pool({ connectionString: this.connectionString, max: 10 });
    await this.pool.query(readFileSync(join(SQL_DIR, 'schema.pg.sql'), 'utf8'));
  }

  async close() {
    if (this.pool) await this.pool.end();
  }

  async createPairCode({ code, owner, expiresAt }) {
    await this.pool.query('INSERT INTO pair_codes (code, owner, expires_at) VALUES ($1, $2, $3)', [code, owner, expiresAt]);
  }

  async consumePairCode(code, now) {
    const r = await this.pool.query(
      'UPDATE pair_codes SET used_at = $2 WHERE code = $1 AND used_at IS NULL AND expires_at > $2 RETURNING code, owner',
      [code, now],
    );
    return r.rowCount ? { code: r.rows[0].code, owner: r.rows[0].owner } : null;
  }

  async createDevice({ deviceId, name, secretHash, owner, createdAt }) {
    await this.pool.query(
      'INSERT INTO devices (device_id, name, secret_hash, owner, created_at) VALUES ($1, $2, $3, $4, $5)',
      [deviceId, name, secretHash, owner, createdAt],
    );
  }

  async getDevice(deviceId) {
    const r = await this.pool.query('SELECT * FROM devices WHERE device_id = $1', [deviceId]);
    return r.rowCount ? r.rows[0] : null;
  }

  async getActiveDeviceByOwner(owner) {
    const r = await this.pool.query(
      'SELECT * FROM devices WHERE owner = $1 AND revoked_at IS NULL ORDER BY COALESCE(last_seen_at, created_at) DESC LIMIT 1',
      [owner],
    );
    return r.rowCount ? r.rows[0] : null;
  }

  async listDevices(owner) {
    const r = await this.pool.query(
      'SELECT device_id, name, created_at, last_seen_at, revoked_at FROM devices WHERE owner = $1 ORDER BY created_at DESC',
      [owner],
    );
    return r.rows;
  }

  async touchDevice(deviceId, now) {
    await this.pool.query('UPDATE devices SET last_seen_at = $2 WHERE device_id = $1', [deviceId, now]);
  }

  async revokeDevice(deviceId, owner, now) {
    const r = await this.pool.query(
      'UPDATE devices SET revoked_at = $3 WHERE device_id = $1 AND owner = $2 AND revoked_at IS NULL',
      [deviceId, owner, now],
    );
    return r.rowCount > 0;
  }

  async countRecentCommands(deviceId, since) {
    const r = await this.pool.query('SELECT COUNT(*)::int AS c FROM commands WHERE device_id = $1 AND created_at >= $2', [
      deviceId,
      since,
    ]);
    return Number(r.rows[0].c);
  }

  async enqueueCommand({ requestId, deviceId, owner, tool, args, createdAt, deadlineAt }) {
    await this.pool.query(
      "INSERT INTO commands (request_id, device_id, owner, tool, arguments, status, created_at, deadline_at) VALUES ($1, $2, $3, $4, $5::jsonb, 'queued', $6, $7)",
      [requestId, deviceId, owner, tool, JSON.stringify(args ?? {}), createdAt, deadlineAt],
    );
  }

  async claimNextCommand(deviceId, now) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [deviceId]);
      const busy = await client.query("SELECT 1 FROM commands WHERE device_id = $1 AND status = 'dispatched' LIMIT 1", [
        deviceId,
      ]);
      if (busy.rowCount > 0) {
        await client.query('COMMIT');
        return null;
      }
      const r = await client.query(
        "UPDATE commands SET status = 'dispatched', dispatched_at = $2 WHERE request_id = (SELECT request_id FROM commands WHERE device_id = $1 AND status = 'queued' ORDER BY created_at ASC LIMIT 1 FOR UPDATE SKIP LOCKED) AND status = 'queued' RETURNING request_id, tool, arguments",
        [deviceId, now],
      );
      await client.query('COMMIT');
      if (!r.rowCount) return null;
      const row = r.rows[0];
      return { requestId: row.request_id, tool: row.tool, arguments: row.arguments };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async releaseCommand(requestId) {
    await this.pool.query(
      "UPDATE commands SET status = 'queued', dispatched_at = NULL WHERE request_id = $1 AND status = 'dispatched'",
      [requestId],
    );
  }

  async getCommand(requestId, owner) {
    const r = await this.pool.query('SELECT * FROM commands WHERE request_id = $1 AND owner = $2', [requestId, owner]);
    return normalizeCommand(r.rows[0]);
  }

  async completeCommand({ requestId, deviceId, result, now, resultExpiresAt }) {
    const r = await this.pool.query(
      "UPDATE commands SET status = 'done', finished_at = $3, result = $4::jsonb, result_expires_at = $5, error = NULL WHERE request_id = $1 AND device_id = $2 AND status <> 'done'",
      [requestId, deviceId, now, JSON.stringify(result), resultExpiresAt],
    );
    if (r.rowCount === 1) return true;
    const existing = await this.pool.query(
      "SELECT 1 FROM commands WHERE request_id = $1 AND device_id = $2 AND status = 'done'",
      [requestId, deviceId],
    );
    return existing.rowCount ? 'duplicate' : false;
  }

  async expireCommands(now) {
    const r = await this.pool.query(
      "UPDATE commands SET status = 'expired', finished_at = $1, error = COALESCE(error, 'timeout') WHERE status IN ('queued', 'dispatched') AND deadline_at < $1",
      [now],
    );
    return r.rowCount;
  }

  async purgeExpiredResults(now) {
    const r = await this.pool.query(
      "UPDATE commands SET result = NULL, error = COALESCE(error, 'result_expired') WHERE result IS NOT NULL AND result_expires_at IS NOT NULL AND result_expires_at < $1",
      [now],
    );
    return r.rowCount;
  }
}

export function createStore(env = process.env) {
  if (env.DATABASE_URL) return new PgStore(env.DATABASE_URL);
  return new SqliteStore(env.SQLITE_PATH || join(HERE, '..', 'data', 'phone-control.sqlite'));
}