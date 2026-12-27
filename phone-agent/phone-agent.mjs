#!/usr/bin/env node
// phone-agent.mjs —— 运行在 DSH Go 的 Ubuntu 环境里的手机端代理
// 只使用 Node.js 内置模块，不依赖任何 npm 包。
//
// 作用：
//   1. 读取 /var/lib/dsh-app/phone/bridge.json，连接 DSH Go 手机桥（抽象 unix socket）
//   2. 主动通过 HTTPS 长轮询云端任务（云端绝不主动连接手机）
//   3. 把任务转发给手机桥 tools/call，并把结果（content/text/image/isError 原样保留）上传云端
//   4. DSH Go 重启、bridge.json 变化或断线后自动重读 bridge.json 并重连
//   5. 日志只记录 request_id、工具名与状态，不打印 token、密码、输入内容、截图或屏幕内容
//
// 用法：
//   node phone-agent.mjs pair --server https://your-host --code ABCD2345 [--name 荣耀GT]
//   node phone-agent.mjs run
//   node phone-agent.mjs status
//
// 环境变量（可选）：
//   PHONE_AGENT_SERVER   云端地址，默认取 device.json 里的 server
//   PHONE_AGENT_CRED     设备凭据文件，默认 /var/lib/dsh-app/phone/device.json（0600）
//   PHONE_AGENT_BRIDGE   DSH Go 手机桥描述文件，默认 /var/lib/dsh-app/phone/bridge.json

import net from 'node:net';
import https from 'node:https';
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const BRIDGE_FILE = process.env.PHONE_AGENT_BRIDGE || '/var/lib/dsh-app/phone/bridge.json';
const CRED_FILE = process.env.PHONE_AGENT_CRED || '/var/lib/dsh-app/phone/device.json';
const ENV_SERVER = process.env.PHONE_AGENT_SERVER || '';

const MAX_IMAGE_B64 = 2 * 1024 * 1024; // 截图 base64 上限 2 MiB
const TASK_TIMEOUT_DEFAULT_MS = 90 * 1000;
const TASK_TIMEOUT_HANDOFF_MS = 660 * 1000;
const POLL_TIMEOUT_MS = 35 * 1000; // 云端长轮询 20s，客户端留余量
const MAX_RESTARTS = 1000;

// 云端工具名 → 手机桥工具名（参数原样转发）
const BRIDGE_TOOL = {
  phone_screen: 'screen',
  phone_open: 'open',
  phone_tap: 'tap',
  phone_type: 'type',
  phone_scroll: 'scroll',
  phone_key: 'key',
  phone_handoff: 'handoff',
};

// ---------- 日志（不输出 token / 文本 / 屏幕 / 截图） ----------
const ts = () => new Date().toISOString();
const log = (...args) => console.log(ts(), ...args);
const warn = (...args) => console.warn(ts(), ...args);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
      out[key] = val;
    } else out._.push(a);
  }
  return out;
}

// ---------- HTTPS JSON 请求 ----------
function httpJson(urlStr, { method = 'POST', headers = {}, body, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(urlStr);
    } catch (e) {
      reject(new Error('服务地址无效'));
      return;
    }
    const lib = u.protocol === 'https:' ? https : http;
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const req = lib.request(
      u,
      {
        method,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': payload ? payload.length : 0,
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > 4 * 1024 * 1024) {
            req.destroy(new Error('响应过大'));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode || 0, json, text });
        });
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// ---------- 凭据文件 ----------
async function loadCred() {
  let raw;
  try {
    raw = await fsp.readFile(CRED_FILE, 'utf8');
  } catch {
    throw new Error(`找不到设备凭据 ${CRED_FILE}，请先运行 phone-agent.mjs pair`);
  }
  const j = JSON.parse(raw);
  if (!j.device_id || !j.device_secret) throw new Error('设备凭据文件不完整');
  return j;
}

async function saveCred(obj) {
  const dir = path.dirname(CRED_FILE);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  await fsp.writeFile(CRED_FILE, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  await fsp.chmod(CRED_FILE, 0o600);
  await fsp.chmod(dir, 0o700).catch(() => {});
}

function deviceHeaders(cred) {
  return { 'X-Device-Id': cred.device_id, 'X-Device-Secret': cred.device_secret };
}

// ---------- DSH Go 手机桥客户端 ----------
class BridgeConnection {
  constructor() {
    this.sock = null;
    this.buf = '';
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    this.onClose = null;
  }

  static async connect(bridgeFile) {
    const raw = await fsp.readFile(bridgeFile, 'utf8');
    let b;
    try {
      b = JSON.parse(raw);
    } catch {
      throw new Error('bridge.json 不是合法 JSON');
    }
    if (!b || typeof b.abstract !== 'string' || !b.abstract || typeof b.token !== 'string' || !b.token) {
      throw new Error('bridge.json 缺少 abstract 或 token');
    }
    const conn = new BridgeConnection();
    const sock = net.createConnection({ path: '\0' + b.abstract });
    conn.sock = sock;
    await new Promise((resolve, reject) => {
      const onErr = (e) => reject(e);
      sock.once('error', onErr);
      sock.once('connect', () => {
        sock.off('error', onErr);
        resolve();
      });
    });

    sock.setEncoding('utf8');
    sock.on('data', (chunk) => conn._onData(chunk));
    sock.on('close', () => conn._onClose());
    sock.on('error', (e) => warn('bridge socket error', e.code || 'error'));

    // 第一行：握手头
    conn._writeRaw(JSON.stringify({ dshPhone: 1, token: b.token }) + '\n');

    // JSON-RPC initialize
    const init = await conn.request(
      'initialize',
      {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'doubao-phone-agent', version: '1' },
      },
      10000,
    );
    if (init.error) throw new Error('手机桥 initialize 失败：' + (init.error.message || 'unknown'));

    conn._writeRaw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
    return conn;
  }

  _writeRaw(s) {
    if (this.closed || !this.sock) throw Object.assign(new Error('手机桥已断开'), { code: 'BRIDGE_DISCONNECTED' });
    this.sock.write(s);
  }

  _onData(chunk) {
    this.buf += chunk;
    let idx;
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).trim();
      this.buf = this.buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue; // 忽略无法解析的行
      }
      if (msg && msg.id != null && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        p.resolve(msg);
      }
      // 服务端主动通知等其他消息：不处理
    }
  }

  _onClose() {
    if (this.closed) return;
    this.closed = true;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(Object.assign(new Error('手机桥连接已关闭'), { code: 'BRIDGE_DISCONNECTED' }));
    }
    this.pending.clear();
    if (this.onClose) this.onClose();
  }

  request(method, params, timeoutMs) {
    if (this.closed) return Promise.reject(Object.assign(new Error('手机桥已断开'), { code: 'BRIDGE_DISCONNECTED' }));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error('手机桥响应超时'), { code: 'BRIDGE_TIMEOUT' }));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this._writeRaw(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  close() {
    try {
      this.sock?.destroy();
    } catch {}
    this._onClose();
  }
}

class BridgeManager {
  constructor(bridgeFile) {
    this.bridgeFile = bridgeFile;
    this.conn = null;
    this.lastSig = '';
    this.connecting = false;
    this.watcher = null;
  }

  start() {
    // 监听 bridge.json 变化（DSH Go 重启会重写 token/abstract）
    try {
      this.watcher = fs.watchFile(this.bridgeFile, { interval: 1500 }, () => {
        this.refresh();
      });
    } catch {}
  }

  stop() {
    if (this.watcher) fs.unwatchFile(this.bridgeFile);
    this.conn?.close();
    this.conn = null;
  }

  async _signature() {
    try {
      const st = await fsp.stat(this.bridgeFile);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return '';
    }
  }

  async refresh() {
    const sig = await this._signature();
    if (sig && sig !== this.lastSig && this.conn) {
      log('bridge.json 已变化，重连手机桥');
      this.conn.close();
      this.conn = null;
    }
  }

  async ensureConnected(waitMs = 6000) {
    if (this.conn && !this.conn.closed) return this.conn;
    const deadline = Date.now() + waitMs;
    let lastErr = null;
    while (Date.now() < deadline) {
      if (this.connecting) {
        await sleep(200);
        if (this.conn && !this.conn.closed) return this.conn;
        continue;
      }
      this.connecting = true;
      try {
        const sig = await this._signature();
        const conn = await BridgeConnection.connect(this.bridgeFile);
        conn.onClose = () => {
          log('手机桥连接已断开（等待 DSH Go 恢复后重连）');
          if (this.conn === conn) this.conn = null;
        };
        this.conn = conn;
        this.lastSig = sig;
        log('已连接 DSH Go 手机桥');
        return conn;
      } catch (e) {
        lastErr = e;
        await sleep(800);
      } finally {
        this.connecting = false;
      }
    }
    throw lastErr || new Error('手机桥未连接');
  }
}

// ---------- 结果规范化 ----------
function errorResult(text) {
  return { content: [{ type: 'text', text: String(text) }], isError: true };
}

function normalizeBridgeResult(resp) {
  // resp: JSON-RPC 响应 { result } 或 { error }
  if (resp.error) {
    const msg = resp.error.message || String(resp.error.code ?? 'unknown');
    return errorResult(msg);
  }
  const r = resp.result;
  if (!r || typeof r !== 'object') return errorResult('手机桥返回了空的工具结果');
  const content = Array.isArray(r.content) ? r.content : [];
  if (content.length === 0) return errorResult('手机桥返回的工具结果没有 content');
  const out = { content: JSON.parse(JSON.stringify(content)) };
  if (r.isError === true) out.isError = true;
  if (r.structuredContent && typeof r.structuredContent === 'object') out.structuredContent = r.structuredContent;

  // 截图限制：base64 数据不超过 2 MiB，超过则以错误替代，不上传超限图片
  for (const block of out.content) {
    if (block && block.type === 'image' && typeof block.data === 'string' && block.data.length > MAX_IMAGE_B64) {
      return errorResult('截图超过 2 MiB 限制，已丢弃；可降低画质或设置 image=false 后重试');
    }
  }
  return out;
}

// ---------- 任务执行 ----------
async function executeTask(task, bridges) {
  const cloudTool = task.tool;
  const bridgeTool = BRIDGE_TOOL[cloudTool];
  if (!bridgeTool) return errorResult(`云端下发了未知工具：${cloudTool}`);

  let conn;
  try {
    conn = await bridges.ensureConnected(5000);
  } catch (e) {
    return errorResult('手机桥未连接：DSH Go 可能尚未启动，或 bridge.json 不存在/已失效');
  }

  const timeoutMs = (cloudTool === 'phone_handoff' ? TASK_TIMEOUT_HANDOFF_MS : TASK_TIMEOUT_DEFAULT_MS) + 5000;
  try {
    const resp = await conn.request(
      'tools/call',
      { name: bridgeTool, arguments: task.arguments && typeof task.arguments === 'object' ? task.arguments : {} },
      timeoutMs,
    );
    return normalizeBridgeResult(resp);
  } catch (e) {
    if (e.code === 'BRIDGE_TIMEOUT') {
      return errorResult('手机执行超时，结果不明；不会自动重放，请先查看手机当前状态再决定');
    }
    if (e.code === 'BRIDGE_DISCONNECTED') {
      return errorResult('手机桥连接中断，执行结果不明；不会自动重放，请先查看手机当前状态再决定');
    }
    return errorResult('手机执行出错：' + (e.message || 'unknown'));
  }
}

async function uploadResult(server, cred, requestId, result) {
  const url = server.replace(/\/+$/, '') + '/v1/device/result';
  return httpJson(url, {
    method: 'POST',
    headers: deviceHeaders(cred),
    body: { request_id: requestId, result },
    timeoutMs: 20000,
  });
}

// ---------- 子命令 ----------
async function cmdPair(args) {
  const server = String(args.server || ENV_SERVER || '').replace(/\/+$/, '');
  const code = String(args.code || '').trim();
  if (!server || !isCodeOk(code)) {
    console.error('用法: node phone-agent.mjs pair --server https://your-host --code <配对码> [--name <设备名>]');
    process.exitCode = 2;
    return;
  }
  const name = typeof args.name === 'string' ? args.name : '';
  const r = await httpJson(server.replace(/\/+$/, '') + '/v1/devices/pair', {
    method: 'POST',
    body: { code, device_name: name },
    timeoutMs: 20000,
  });
  if (r.status !== 200 || !r.json?.device_id || !r.json?.device_secret) {
    console.error('配对失败：', r.json?.message || r.json?.error || `HTTP ${r.status}`);
    process.exitCode = 1;
    return;
  }
  await saveCred({
    server,
    device_id: r.json.device_id,
    device_secret: r.json.device_secret,
    device_name: name,
    paired_at: new Date().toISOString(),
  });
  console.log(`配对成功，已保存设备凭据到 ${CRED_FILE}（0600）`);
  console.log(`device_id: ${r.json.device_id}`);
}

function isCodeOk(code) {
  return typeof code === 'string' && code.length >= 6;
}

async function cmdStatus() {
  const out = { cred_file: CRED_FILE, bridge_file: BRIDGE_FILE };
  try {
    const cred = await loadCred();
    out.device_id = cred.device_id;
    out.server = cred.server;
    out.paired_at = cred.paired_at;
  } catch (e) {
    out.cred_error = e.message;
  }
  try {
    const b = JSON.parse(await fsp.readFile(BRIDGE_FILE, 'utf8'));
    out.bridge_present = true;
    out.bridge_abstract = b.abstract;
    out.bridge_has_token = typeof b.token === 'string' && b.token.length > 0;
  } catch {
    out.bridge_present = false;
  }
  console.log(JSON.stringify(out, null, 2));
}

async function cmdRun() {
  const cred = await loadCred();
  const server = String(ENV_SERVER || cred.server || '').replace(/\/+$/, '');
  if (!server) throw new Error('缺少服务地址：请检查 device.json 或 PHONE_AGENT_SERVER');
  log('phone-agent 启动', 'device', cred.device_id);

  const bridges = new BridgeManager(BRIDGE_FILE);
  bridges.start();

  let stopping = false;
  const stop = () => {
    stopping = true;
    log('收到停止信号，退出');
    bridges.stop();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  const pendingUploads = []; // [{requestId, result}]
  let restarts = 0;

  while (!stopping && restarts < MAX_RESTARTS) {
    // 1) 先补传上次没传成功的结果
    while (pendingUploads.length) {
      const item = pendingUploads[0];
      try {
        const up = await uploadResult(server, cred, item.requestId, item.result);
        if (up.status === 200 || up.status === 404) {
          pendingUploads.shift();
          log('result uploaded (retry)', item.requestId, up.status === 404 ? 'unknown_request' : 'ok');
        } else {
          await sleep(2000);
          break;
        }
      } catch {
        await sleep(2000);
        break;
      }
    }

    // 2) 长轮询任务
    let poll;
    try {
      const url = server + '/v1/device/poll';
      poll = await httpJson(url, {
        method: 'POST',
        headers: deviceHeaders(cred),
        body: {},
        timeoutMs: POLL_TIMEOUT_MS,
      });
    } catch (e) {
      warn('poll 网络错误：', e.code || e.message || 'network');
      await sleep(2000);
      restarts++;
      continue;
    }
    if (poll.status === 401) {
      warn('设备凭据无效或已被撤销，phone-agent 停止。请重新生成配对码并配对。');
      process.exitCode = 1;
      return;
    }
    if (poll.status !== 200) {
      warn('poll HTTP', poll.status);
      await sleep(2000);
      continue;
    }

    const task = poll.json;
    if (!task || !task.request_id) continue; // 空任务，继续轮询

    log('task', task.request_id, task.tool);
    const result = await executeTask(task, bridges);
    log('task done', task.request_id, 'isError=' + (result.isError === true ? 'true' : 'false'));

    // 3) 上传结果（失败则排队重试；同一 request_id 只执行一次，只重传结果不重放动作）
    let uploaded = false;
    for (let attempt = 1; attempt <= 3 && !uploaded; attempt++) {
      try {
        const up = await uploadResult(server, cred, task.request_id, result);
        if (up.status === 200 || up.status === 404) {
          uploaded = true;
          if (up.status === 404) warn('result 被云端拒绝（unknown_request）', task.request_id);
        } else if (up.status === 413) {
          uploaded = true; // 结果过大重传也没用
          warn('result 过大被云端拒绝', task.request_id);
        } else {
          await sleep(1000 * attempt);
        }
      } catch {
        await sleep(1000 * attempt);
      }
    }
    if (!uploaded) {
      pendingUploads.push({ requestId: task.request_id, result });
      warn('result 上传失败，稍后重试', task.request_id);
    }
  }
}

// ---------- 入口 ----------
const argv = process.argv.slice(2);
const args = parseArgs(argv);
const cmd = args._[0] || '';

if (cmd === 'pair') {
  await cmdPair(args);
} else if (cmd === 'run') {
  await cmdRun();
} else if (cmd === 'status') {
  await cmdStatus();
} else if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
  console.log(`phone-agent.mjs —— DSH Go 手机桥代理（仅用 Node 内置模块）

用法：
  node phone-agent.mjs pair --server https://your-host --code <配对码> [--name <设备名>]
  node phone-agent.mjs run
  node phone-agent.mjs status

环境变量：
  PHONE_AGENT_SERVER   覆盖云端地址
  PHONE_AGENT_CRED     设备凭据文件（默认 ${CRED_FILE}，权限 0600）
  PHONE_AGENT_BRIDGE   DSH Go bridge.json（默认 ${BRIDGE_FILE}）
`);
} else {
  console.error('未知子命令。可用: pair | run | status | help');
  process.exitCode = 2;
}