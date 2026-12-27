// phone-control MCP —— 云端服务入口
// 节点：node server.mjs
// 必需环境变量：
//   MCP_TOKEN            豆包插件调用 /mcp 时携带的 Bearer 令牌（与 device_secret 不同）
//   DATABASE_URL         PostgreSQL 连接串（生产 / 多实例）；不设时回退到本地 SQLite（仅单进程开发）
//   SQLITE_PATH          未设 DATABASE_URL 时的 SQLite 文件路径
//   PORT / HOST          监听端口与地址（默认 8787 / 0.0.0.0）
//   MCP_OWNER            MCP 用户标识（默认 owner），设备会绑定到该用户

import http from 'node:http';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createStore } from './lib/store.mjs';

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
const MCP_TOKEN = process.env.MCP_TOKEN || '';
const OWNER = process.env.MCP_OWNER || 'owner';
const SQLITE_PATH = process.env.SQLITE_PATH || '';

if (!MCP_TOKEN || MCP_TOKEN.length < 16) {
  console.error('FATAL: 需要设置 MCP_TOKEN（至少 16 字符，建议 openssl rand -hex 32 生成）');
  process.exit(1);
}
if (!process.env.DATABASE_URL) {
  // 本地 SQLite 模式：确保目录存在
  const file = SQLITE_PATH || new URL('./data/phone-control.sqlite', import.meta.url).pathname;
  mkdirSync(dirname(file), { recursive: true });
  if (!SQLITE_PATH) process.env.SQLITE_PATH = file;
  console.warn('[warn] 未设置 DATABASE_URL，使用本地 SQLite（仅适合单实例开发验证，生产请用 PostgreSQL）');
}

const store = createStore();

// ---------- 常量 ----------
const MAX_BODY = 4 * 1024 * 1024; // 请求体上限 4 MiB
const MAX_IMAGE_B64 = 2 * 1024 * 1024; // 截图（base64 数据）上限 2 MiB
const RESULT_TTL_MS = 5 * 60 * 1000; // 屏幕/结果最多暂存 5 分钟
const ONLINE_WINDOW_MS = 45 * 1000; // 45s 内有过轮询即视为在线（长轮询 20s）
const POLL_HOLD_MS = 20 * 1000; // 手机长轮询最长 20s
const MCP_WAIT_MS = 20 * 1000; // MCP 工具等待结果最长 20s
const PAIR_TTL_MS = 5 * 60 * 1000; // 配对码 5 分钟有效
const RATE_LIMIT_PER_MIN = 30; // 每设备每分钟最多 30 个动作
const TASK_TIMEOUT_DEFAULT_MS = 90 * 1000; // 普通手机工具超时
const TASK_TIMEOUT_HANDOFF_MS = 660 * 1000; // handoff 超时

// ---------- 小工具 ----------
const sha256hex = (s) => createHash('sha256').update(s).digest('hex');

function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'payload_too_large', '请求体超过 4 MiB 限制'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', (e) => reject(e));
  });
}

async function readJson(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  try {
    const v = JSON.parse(buf.toString('utf8'));
    if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('not object');
    return v;
  } catch {
    throw new HttpError(400, 'invalid_json', '请求体必须是 JSON 对象');
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...args) => console.log(new Date().toISOString(), ...args);

// ---------- 鉴权 ----------
function requireMcpToken(req) {
  const h = req.headers.authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (!m || !safeEqual(m[1].trim(), MCP_TOKEN)) {
    throw new HttpError(401, 'unauthorized', '缺少或错误的 Authorization: Bearer <MCP_TOKEN>');
  }
}

async function requireDevice(req) {
  const id = String(req.headers['x-device-id'] || '').trim();
  const secret = String(req.headers['x-device-secret'] || '').trim();
  if (!id || !secret) throw new HttpError(401, 'device_unauthorized', '缺少设备凭据');
  const dev = await store.getDevice(id);
  if (!dev || dev.revoked_at != null || !safeEqual(sha256hex(secret), dev.secret_hash)) {
    throw new HttpError(401, 'device_unauthorized', '设备凭据无效或已撤销');
  }
  return dev;
}

// ---------- MCP 工具定义 ----------
const TOOLS = [
  {
    name: 'phone_status',
    title: '手机代理状态',
    description: '查询手机代理是否在线及最后在线时间。由云端直接回答，不下发到手机。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'phone_screen',
    title: '读取手机屏幕',
    description:
      '读取手机当前屏幕：返回屏幕号、元素编号与文字；image=true 时同时返回截图（MCP image 内容块）。操作前先调用它确认当前界面。',
    inputSchema: {
      type: 'object',
      properties: {
        detail: { type: 'boolean', description: '是否返回更详细的元素信息' },
        image: { type: 'boolean', description: '是否附带截图内容块' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'phone_open',
    title: '打开应用',
    description: '按应用名或 Android 包名打开应用，例如 com.aliyun.tongyi。',
    inputSchema: {
      type: 'object',
      properties: { app: { type: 'string', minLength: 1, description: '应用名或 Android 包名' } },
      required: ['app'],
      additionalProperties: false,
    },
  },
  {
    name: 'phone_tap',
    title: '点击屏幕元素',
    description: '点击当前界面上的元素。id 与 text 至少提供一个，优先使用 id；long=true 为长按。需要确认的操作用户仍需在手机上确认。',
    inputSchema: {
      type: 'object',
      properties: {
        screen: { type: 'string', description: '屏幕号（来自 phone_screen）' },
        id: { type: 'integer', description: '元素编号（来自 phone_screen）' },
        text: { type: 'string', description: '要点击的元素文字' },
        long: { type: 'boolean', description: '是否长按' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'phone_type',
    title: '输入文字',
    description: '向输入框输入文字。可指定元素编号 id 或输入框提示文字 target_text；submit=true 时提交。不要输入密码、验证码或支付密码——这些必须用 phone_handoff 交给本人。',
    inputSchema: {
      type: 'object',
      properties: {
        screen: { type: 'string' },
        id: { type: 'integer' },
        target_text: { type: 'string', description: '目标输入框的提示文字' },
        text: { type: 'string', minLength: 1, description: '要输入的文字' },
        submit: { type: 'boolean', description: '输入后是否提交，默认 false' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'phone_scroll',
    title: '滚动屏幕',
    description: '向上/下/左/右滚动当前屏幕，可按元素编号定位。',
    inputSchema: {
      type: 'object',
      properties: {
        screen: { type: 'string' },
        id: { type: 'integer' },
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
      },
      required: ['direction'],
      additionalProperties: false,
    },
  },
  {
    name: 'phone_key',
    title: '系统按键',
    description: '发送系统导航键：back（返回）、home（桌面）、recents（多任务）。',
    inputSchema: {
      type: 'object',
      properties: { key: { type: 'string', enum: ['back', 'home', 'recents'] } },
      required: ['key'],
      additionalProperties: false,
    },
  },
  {
    name: 'phone_handoff',
    title: '交给本人操作',
    description: '遇到登录、验证码、支付或其他需要本人确认的步骤时调用：把手机交给本人操作，并等待其完成。',
    inputSchema: {
      type: 'object',
      properties: { reason: { type: 'string', minLength: 1, description: '需要本人操作的原因' } },
      required: ['reason'],
      additionalProperties: false,
    },
  },
  {
    name: 'phone_wait',
    title: '查询命令结果',
    description: '按 request_id 查询尚未完成命令的结果。只查询或等待，绝不重复执行原命令。',
    inputSchema: {
      type: 'object',
      properties: { request_id: { type: 'string', minLength: 1 } },
      required: ['request_id'],
      additionalProperties: false,
    },
  },
];

const textResult = (text, isError = false) => ({
  content: [{ type: 'text', text }],
  isError,
});

function pendingResult(requestId) {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          status: 'pending',
          request_id: requestId,
          next: '调用 phone_wait 获取结果，不要重复调用原工具',
        }),
      },
    ],
    isError: false,
  };
}

// ---------- 参数校验（转发前） ----------
function validateArgs(tool, args) {
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const bad = (msg) => `参数不合法：${msg}`;
  switch (tool) {
    case 'phone_screen':
      if (a.detail !== undefined && typeof a.detail !== 'boolean') return bad('detail 必须是 boolean');
      if (a.image !== undefined && typeof a.image !== 'boolean') return bad('image 必须是 boolean');
      return null;
    case 'phone_open':
      if (typeof a.app !== 'string' || !a.app.trim()) return bad('app 必须是非空字符串（应用名或包名）');
      return null;
    case 'phone_tap': {
      const hasId = Number.isInteger(a.id);
      const hasText = typeof a.text === 'string' && a.text.trim().length > 0;
      if (a.id !== undefined && !hasId) return bad('id 必须是整数');
      if (!hasId && !hasText) return bad('id 与 text 至少提供一个（优先使用 id）');
      return null;
    }
    case 'phone_type':
      if (typeof a.text !== 'string' || a.text.length === 0) return bad('text 必填且为非空字符串');
      if (a.id !== undefined && !Number.isInteger(a.id)) return bad('id 必须是整数');
      if (a.submit !== undefined && typeof a.submit !== 'boolean') return bad('submit 必须是 boolean');
      return null;
    case 'phone_scroll':
      if (!['up', 'down', 'left', 'right'].includes(a.direction)) return bad('direction 必须是 up/down/left/right');
      if (a.id !== undefined && !Number.isInteger(a.id)) return bad('id 必须是整数');
      return null;
    case 'phone_key':
      if (!['back', 'home', 'recents'].includes(a.key)) return bad('key 必须是 back/home/recents');
      return null;
    case 'phone_handoff':
      if (typeof a.reason !== 'string' || !a.reason.trim()) return bad('reason 必填');
      return null;
    default:
      return null;
  }
}

// ---------- 结果读取与等待 ----------
async function waitForCommand(requestId, waitMs) {
  const until = Date.now() + waitMs;
  for (;;) {
    const row = await store.getCommand(requestId, OWNER);
    if (row && (row.status === 'done' || row.status === 'expired')) return row;
    if (Date.now() >= until) return row;
    await sleep(250);
  }
}

function commandToMcpResult(row) {
  if (!row) return textResult('未找到该 request_id 对应的命令（可能不属于当前用户或编号有误）。', true);
  if (row.status === 'expired') {
    return textResult(
      `命令已超时，结果不明（request_id: ${row.requestId}）。不会自动重放；请先调用 phone_screen 重新查看手机当前状态，再决定下一步。`,
      true,
    );
  }
  if (row.status === 'done') {
    if (row.result && Array.isArray(row.result.content) && row.result.content.length > 0) {
      const out = { content: row.result.content };
      if (row.result.isError === true) out.isError = true;
      if (row.result.structuredContent && typeof row.result.structuredContent === 'object') {
        out.structuredContent = row.result.structuredContent;
      }
      return out;
    }
    if (row.error === 'result_expired' || row.result == null) {
      return textResult('该命令的结果已超过 5 分钟保留期并被清除；请重新调用 phone_screen 查看手机当前状态。', true);
    }
  }
  return null;
}

// ---------- 工具实现 ----------
async function toolPhoneStatus() {
  const dev = await store.getActiveDeviceByOwner(OWNER);
  if (!dev) {
    return textResult(JSON.stringify({ online: false, paired: false, message: '尚未配对手机设备' }));
  }
  const now = Date.now();
  const last = dev.last_seen_at == null ? null : Number(dev.last_seen_at);
  const online = last != null && now - last <= ONLINE_WINDOW_MS;
  return textResult(
    JSON.stringify({
      online,
      paired: true,
      device_id: dev.device_id,
      device_name: dev.name || '',
      last_seen_at: last == null ? null : new Date(last).toISOString(),
      last_seen_seconds_ago: last == null ? null : Math.round((now - last) / 1000),
    }),
  );
}

async function runPhoneTool(tool, args) {
  const invalid = validateArgs(tool, args);
  if (invalid) return textResult(invalid, true);

  const dev = await store.getActiveDeviceByOwner(OWNER);
  if (!dev) {
    return textResult('尚未配对手机设备：请先生成一次性配对码，在手机上运行 phone-agent pair 完成配对后重试。', true);
  }
  const now = Date.now();
  const last = dev.last_seen_at == null ? null : Number(dev.last_seen_at);
  if (last == null || now - last > ONLINE_WINDOW_MS) {
    const tail = last == null ? '从未上线' : `最后在线 ${new Date(last).toISOString()}`;
    return textResult(`手机代理当前离线（${tail}）。请确认 DSH Go 与 phone-agent 正在运行后重试；不要重复下发同一动作。`, true);
  }

  const recent = await store.countRecentCommands(dev.device_id, now - 60 * 1000);
  if (recent >= RATE_LIMIT_PER_MIN) {
    return textResult(`操作过于频繁：每台手机每分钟最多 ${RATE_LIMIT_PER_MIN} 个动作，请稍后再试。`, true);
  }

  const requestId = `req_${randomUUID().replace(/-/g, '')}`;
  const timeoutMs = tool === 'phone_handoff' ? TASK_TIMEOUT_HANDOFF_MS : TASK_TIMEOUT_DEFAULT_MS;
  await store.enqueueCommand({
    requestId,
    deviceId: dev.device_id,
    owner: OWNER,
    tool,
    args,
    createdAt: now,
    deadlineAt: now + timeoutMs,
  });
  log('enqueue', requestId, tool, 'device', dev.device_id);

  const row = await waitForCommand(requestId, MCP_WAIT_MS);
  const done = commandToMcpResult(row);
  if (done) return done;
  return pendingResult(requestId);
}

async function toolPhoneWait(args) {
  if (typeof args?.request_id !== 'string' || !args.request_id.trim()) {
    return textResult('参数不合法：request_id 必须是非空字符串', true);
  }
  const requestId = args.request_id.trim();
  const initial = await store.getCommand(requestId, OWNER);
  if (!initial) return textResult('未找到该 request_id 对应的命令（可能不属于当前用户或编号有误）。', true);
  const early = commandToMcpResult(initial);
  if (early) return early;
  const row = await waitForCommand(requestId, MCP_WAIT_MS);
  const done = commandToMcpResult(row);
  if (done) return done;
  return pendingResult(requestId);
}

async function callTool(name, rawArgs) {
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
  switch (name) {
    case 'phone_status':
      return toolPhoneStatus();
    case 'phone_wait':
      return toolPhoneWait(args);
    case 'phone_screen':
    case 'phone_open':
    case 'phone_tap':
    case 'phone_type':
    case 'phone_scroll':
    case 'phone_key':
    case 'phone_handoff':
      return runPhoneTool(name, args);
    default:
      return textResult(`未知工具：${name}`, true);
  }
}

// ---------- HTTP：设备接口 ----------
async function handlePair(req, res) {
  const body = await readJson(req);
  const code = typeof body.code === 'string' ? body.code.trim() : '';
  if (!code) throw new HttpError(400, 'missing_code', '缺少配对码 code');
  const now = Date.now();
  const consumed = await store.consumePairCode(code, now);
  if (!consumed) throw new HttpError(401, 'pair_code_invalid', '配对码无效、已使用或已过期');
  const deviceId = `dev_${randomBytes(6).toString('hex')}`;
  const deviceSecret = randomBytes(32).toString('hex');
  const name = typeof body.device_name === 'string' ? body.device_name.slice(0, 64) : '';
  await store.createDevice({
    deviceId,
    name,
    secretHash: sha256hex(deviceSecret),
    owner: consumed.owner,
    createdAt: now,
  });
  log('device paired', deviceId);
  sendJson(res, 200, { device_id: deviceId, device_secret: deviceSecret });
}

async function handlePoll(req, res) {
  const dev = await requireDevice(req);
  const deviceId = dev.device_id;
  const started = Date.now();
  const deadline = started + POLL_HOLD_MS;
  let lastTouch = 0;
  await store.touchDevice(deviceId, started);
  lastTouch = started;
  try {
    for (;;) {
      if (req.socket.destroyed || res.destroyed) return; // 手机已断开：不领取任务
      const now = Date.now();
      await store.expireCommands(now);
      const cmd = await store.claimNextCommand(deviceId, now);
      if (cmd) {
        if (req.socket.destroyed || res.destroyed) {
          // 任务还没写出连接就断了：退回队列，等手机上线下一次轮询领取（未下发，不算重放）
          await store.releaseCommand(cmd.requestId);
          log('release', cmd.requestId, 'device gone before write');
          return;
        }
        await store.touchDevice(deviceId, Date.now());
        log('dispatch', cmd.requestId, cmd.tool, 'device', deviceId);
        sendJson(res, 200, { request_id: cmd.requestId, tool: cmd.tool, arguments: cmd.arguments });
        return;
      }
      if (now >= deadline) {
        await store.touchDevice(deviceId, Date.now());
        sendJson(res, 200, {});
        return;
      }
      if (now - lastTouch >= 5000) {
        await store.touchDevice(deviceId, now);
        lastTouch = now;
      }
      await sleep(Math.min(300, Math.max(0, deadline - Date.now())));
    }
  } catch (err) {
    if (!res.headersSent) throw err;
  }
}

function validateResultPayload(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return 'result 必须是对象';
  }
  if (!Array.isArray(result.content) || result.content.length === 0) {
    return 'result.content 必须是非空数组（MCP content 块）';
  }
  for (const block of result.content) {
    if (!block || typeof block !== 'object' || typeof block.type !== 'string') return 'result.content 含无效内容块';
    if (block.type === 'image') {
      if (typeof block.data !== 'string' || block.data.length === 0) return 'image 块缺少 base64 数据 data';
      if (block.data.length > MAX_IMAGE_B64) return '截图超过 2 MiB 限制';
    }
    if (block.type === 'text' && typeof block.text !== 'string') return 'text 块缺少 text 字符串';
  }
  return null;
}

async function handleResult(req, res) {
  const dev = await requireDevice(req);
  const body = await readJson(req);
  const requestId = typeof body.request_id === 'string' ? body.request_id.trim() : '';
  if (!requestId) throw new HttpError(400, 'missing_request_id', '缺少 request_id');
  const err = validateResultPayload(body.result);
  if (err) {
    if (err.includes('2 MiB')) throw new HttpError(413, 'screenshot_too_large', err);
    throw new HttpError(400, 'invalid_result', err);
  }
  const now = Date.now();
  const outcome = await store.completeCommand({
    requestId,
    deviceId: dev.device_id,
    result: body.result,
    now,
    resultExpiresAt: now + RESULT_TTL_MS,
  });
  await store.touchDevice(dev.device_id, now);
  if (outcome === false) throw new HttpError(404, 'unknown_request', '不存在该设备的这条命令');
  log('result', requestId, outcome === 'duplicate' ? 'duplicate' : 'stored', 'device', dev.device_id);
  sendJson(res, 200, outcome === 'duplicate' ? { ok: true, duplicate: true } : { ok: true });
}

// ---------- HTTP：MCP（Streamable HTTP，JSON 响应） ----------
async function handleMcp(req, res) {
  requireMcpToken(req);
  if (req.method !== 'POST') {
    res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', Allow: 'POST' });
    res.end(JSON.stringify({ error: 'method_not_allowed' }));
    return;
  }
  const msg = await readJson(req);
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
  const method = msg.method;

  // 通知（无 id）不需要响应体
  if (!hasId) {
    res.writeHead(202, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end();
    return;
  }

  const reply = (result) => sendJson(res, 200, { jsonrpc: '2.0', id: msg.id, result });
  const fail = (code, message) => sendJson(res, 200, { jsonrpc: '2.0', id: msg.id, error: { code, message } });

  try {
    switch (method) {
      case 'initialize': {
        const requested = msg.params?.protocolVersion;
        const version = requested === '2025-06-18' || requested === '2025-03-26' ? requested : '2025-03-26';
        reply({
          protocolVersion: version,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'phone-control-mcp', version: '1.0.0' },
        });
        return;
      }
      case 'ping':
        reply({});
        return;
      case 'tools/list':
        reply({ tools: TOOLS });
        return;
      case 'tools/call': {
        const name = msg.params?.name;
        const args = msg.params?.arguments ?? {};
        if (typeof name !== 'string') {
          fail(-32602, '缺少 tools/call params.name');
          return;
        }
        if (!TOOLS.some((t) => t.name === name)) {
          reply({ content: [{ type: 'text', text: `未知工具：${name}` }], isError: true });
          return;
        }
        const result = await callTool(name, args);
        reply(result);
        return;
      }
      default:
        fail(-32601, `Method not found: ${method}`);
    }
  } catch (err) {
    log('mcp error', method, err?.message || err);
    if (!res.headersSent) fail(-32603, '内部错误');
  }
}

// ---------- 路由 ----------
async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;

  if (req.method === 'GET' && path === '/v1/health') {
    sendJson(res, 200, { status: 'ok' });
    return;
  }
  if (req.method === 'POST' && path === '/v1/devices/pair') {
    await handlePair(req, res);
    return;
  }
  if (req.method === 'POST' && path === '/v1/device/poll') {
    await handlePoll(req, res);
    return;
  }
  if (req.method === 'POST' && path === '/v1/device/result') {
    await handleResult(req, res);
    return;
  }
  if (path === '/mcp' || path === '/mcp/') {
    if (req.method === 'POST' || req.method === 'GET') {
      await handleMcp(req, res);
      return;
    }
    res.writeHead(405, { Allow: 'POST' });
    res.end();
    return;
  }
  sendJson(res, 404, { error: 'not_found' });
}

const server = http.createServer((req, res) => {
  res.on('finish', () => {
    // 只记录方法、路径、状态码与耗时，不记录请求体、Authorization、设备凭据
    if (!req.url?.startsWith('/v1/device/poll')) {
      log('http', req.method, new URL(req.url, 'http://x').pathname, res.statusCode);
    }
  });
  route(req, res).catch((err) => {
    if (err instanceof HttpError) {
      if (!res.headersSent) sendJson(res, err.status, { error: err.code, message: err.message });
      return;
    }
    log('route error', err?.message || err);
    if (!res.headersSent) sendJson(res, 500, { error: 'internal_error' });
  });
});

// ---------- 维护任务：过期与清理（每 30 秒） ----------
async function maintenance() {
  try {
    const now = Date.now();
    await store.expireCommands(now);
    await store.purgeExpiredResults(now);
  } catch (err) {
    log('maintenance error', err?.message || err);
  }
}

await store.init();
const timer = setInterval(maintenance, 30 * 1000);
timer.unref?.();
server.listen(PORT, HOST, () => {
  log(`phone-control-mcp listening on http://${HOST}:${PORT}`);
});