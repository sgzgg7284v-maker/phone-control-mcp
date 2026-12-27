// test/e2e.mjs —— 本地端到端验证（真实 HTTP 服务 + 真实 phone-agent + 模拟 DSH Go 手机桥）
// 运行：node test/e2e.mjs
// 说明：在没有真机与 DSH Go 的环境里验证协议、队列、鉴权、配对、长轮询、重连、幂等。
//       模拟桥只用于验证本仓库代码；真机验收仍需在手机上执行。

import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-control-e2e-'));
const PORT = 18787;
const BASE = `http://127.0.0.1:${PORT}`;
const MCP_TOKEN = 'test-mcp-token-0123456789abcdef';
const SQLITE_PATH = path.join(TMP, 'db.sqlite');
const CRED_FILE = path.join(TMP, 'device.json');
const BRIDGE_FILE = path.join(TMP, 'bridge.json');
const SERVER_LOG = path.join(TMP, 'server.log');
const AGENT_LOG = path.join(TMP, 'agent.log');

const results = [];
const record = (name, pass, detail = '') => {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const envBase = {
  ...process.env,
  PORT: String(PORT),
  HOST: '127.0.0.1',
  MCP_TOKEN,
  SQLITE_PATH,
  MCP_OWNER: 'owner',
  PHONE_AGENT_SERVER: BASE,
  PHONE_AGENT_CRED: CRED_FILE,
  PHONE_AGENT_BRIDGE: BRIDGE_FILE,
};
delete envBase.DATABASE_URL;

const procs = [];
function openLog(file) {
  return fs.openSync(file, 'a');
}

function startServer() {
  const fd = openLog(SERVER_LOG);
  const p = spawn(process.execPath, [path.join(ROOT, 'server', 'server.mjs')], { env: envBase, stdio: ['ignore', fd, fd] });
  procs.push(p);
  return p;
}

function startBridge(abstract, token) {
  const fd = openLog(path.join(TMP, 'bridge.log'));
  const p = spawn(
    process.execPath,
    [path.join(ROOT, 'test', 'mock-bridge.mjs'), '--abstract', abstract, '--token', token, '--bridge-file', BRIDGE_FILE],
    { env: envBase, stdio: ['ignore', fd, fd] },
  );
  procs.push(p);
  return p;
}

function startAgent() {
  const fd = openLog(AGENT_LOG);
  const p = spawn(process.execPath, [path.join(ROOT, 'phone-agent', 'phone-agent.mjs'), 'run'], {
    env: envBase,
    stdio: ['ignore', fd, fd],
  });
  procs.push(p);
  return p;
}

async function waitFor(fn, timeoutMs = 15000, stepMs = 300) {
  const until = Date.now() + timeoutMs;
  let last;
  while (Date.now() < until) {
    try {
      last = await fn();
      if (last) return last;
    } catch {}
    await sleep(stepMs);
  }
  return null;
}

let rpcId = 1;
async function mcpRaw(method, params, withAuth = true) {
  const headers = { 'Content-Type': 'application/json' };
  if (withAuth) headers.Authorization = `Bearer ${MCP_TOKEN}`;
  const res = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params }),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, json, text };
}

async function tool(name, args = {}) {
  const r = await mcpRaw('tools/call', { name, arguments: args });
  if (r.status !== 200 || !r.json?.result) throw new Error(`tools/call ${name} failed: HTTP ${r.status} ${r.text.slice(0, 200)}`);
  return r.json.result;
}

const resultText = (r) => (r?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');

// ---------- 开始 ----------
try {
  startServer();
  const healthy = await waitFor(async () => {
    const r = await fetch(`${BASE}/v1/health`);
    return r.status === 200;
  }, 10000);
  record('0. 服务启动 /v1/health 200', !!healthy);

  // 1. 无 Authorization 返回 401
  const noAuth = await mcpRaw('tools/list', undefined, false);
  record('1. 无 Authorization 请求返回 401', noAuth.status === 401, `HTTP ${noAuth.status}`);

  // 2. tools/list 返回全部工具
  const list = await mcpRaw('tools/list', {});
  const names = (list.json?.result?.tools || []).map((t) => t.name);
  const expected = [
    'phone_status',
    'phone_screen',
    'phone_open',
    'phone_tap',
    'phone_type',
    'phone_scroll',
    'phone_key',
    'phone_handoff',
    'phone_wait',
  ];
  const missing = expected.filter((n) => !names.includes(n));
  record('2. tools/list 返回 9 个工具', missing.length === 0, missing.length ? '缺少: ' + missing.join(',') : names.join(','));
  record('10. 无 android_shell / 命令执行入口', !names.some((n) => /shell|exec|adb|file/i.test(n)), names.join(','));

  // 3a. 尚未配对时 phone_screen 返回明确错误
  const beforePair = await tool('phone_screen', {});
  record(
    '3a. 未配对时 phone_screen 明确报错',
    beforePair.isError === true && /尚未配对/.test(resultText(beforePair)),
    resultText(beforePair).slice(0, 60),
  );

  // 生成配对码，phone-agent pair
  const pairOut = execFileSync(process.execPath, [path.join(ROOT, 'server', 'tools', 'create-pair-code.mjs')], {
    env: envBase,
    encoding: 'utf8',
  });
  const pair = JSON.parse(pairOut);
  record('  配对码生成（8 位、5 分钟有效）', typeof pair.code === 'string' && pair.code.length === 8, `expires ${pair.expires_at}`);

  const pairRes = execFileSync(
    process.execPath,
    [path.join(ROOT, 'phone-agent', 'phone-agent.mjs'), 'pair', '--server', BASE, '--code', pair.code, '--name', '测试机'],
    { env: envBase, encoding: 'utf8' },
  );
  const credMode = fs.statSync(CRED_FILE).mode & 0o777;
  record('  phone-agent pair 成功且凭据文件 0600', /配对成功/.test(pairRes) && credMode === 0o600, `mode 0${credMode.toString(8)}`);

  // 配对码只能用一次
  let reuseOk = false;
  try {
    const r = await fetch(`${BASE}/v1/devices/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: pair.code }),
    });
    reuseOk = r.status === 401;
  } catch {}
  record('  配对码二次使用被拒绝 401', reuseOk);

  // 3b. 已配对但代理未启动 → 手机离线
  const offline = await tool('phone_screen', {});
  record(
    '3b. 手机离线时 phone_screen 明确报错',
    offline.isError === true && /离线/.test(resultText(offline)),
    resultText(offline).slice(0, 80),
  );

  // 启动模拟手机桥 + phone-agent
  const b1Abstract = `dsh-app.phone.e2e-${process.pid}-a`;
  const b1Token = 'bridge-token-a-' + Date.now();
  const bridge1 = startBridge(b1Abstract, b1Token);
  await waitFor(() => fs.existsSync(BRIDGE_FILE), 5000);
  startAgent();
  const online = await waitFor(async () => {
    const r = await tool('phone_status', {});
    const j = JSON.parse(resultText(r));
    return j.online === true ? j : null;
  }, 15000);
  record('4. 配对后 phone_status 显示在线', !!online, online ? JSON.stringify(online) : 'timeout');

  // 5. phone_screen 返回屏幕与截图
  const screen = await tool('phone_screen', { image: true });
  const hasImage = (screen.content || []).some((b) => b.type === 'image' && b.mimeType === 'image/png');
  const hasText = /"screen"\s*:\s*"S1"/.test(resultText(screen));
  record('5. phone_screen 返回屏幕文字 + image 内容块（模拟桥）', hasImage && hasText && !screen.isError, `image=${hasImage} text=${hasText}`);

  // 6. phone_open com.aliyun.tongyi
  const opened = await tool('phone_open', { app: 'com.aliyun.tongyi' });
  record('6. phone_open 打开 com.aliyun.tongyi（模拟桥）', !opened.isError && /已打开 com\.aliyun\.tongyi/.test(resultText(opened)), resultText(opened));

  // 7. 原生确认不绕过：桥返回 isError → 原样返回，不重试
  const tapConfirm = await tool('phone_tap', { id: 2 });
  record(
    '7. 触发原生确认时 isError 原样返回、不绕过',
    tapConfirm.isError === true && /需要本人在手机上确认/.test(resultText(tapConfirm)),
    resultText(tapConfirm),
  );
  const busyErr = await tool('phone_tap', { text: '忙碌' });
  record('   屏幕被占用错误直接返回（"另一个对话正在使用屏幕"）', busyErr.isError === true && /另一个对话正在使用屏幕/.test(resultText(busyErr)), resultText(busyErr));

  // 8. 同一 request_id 不重复执行：暂停 agent，下命令 → pending → 手动 poll 一次拿到任务 → 再次 poll 不重复下发 → 提交结果 → phone_wait 拿结果 → 重复提交为幂等
  // 先停止 agent（SIGTERM）
  const agentProc = procs[procs.length - 1];
  agentProc.kill('SIGTERM');
  await sleep(500);
  const pendingRes = await tool('phone_key', { key: 'back' }); // 云端等待 20s 后返回 pending
  let pendingJson = null;
  try {
    pendingJson = JSON.parse(resultText(pendingRes));
  } catch {}
  record(
    '8a. 20 秒未完成时返回 pending 文本 JSON（isError=false）',
    pendingJson && pendingJson.status === 'pending' && /^req_/.test(pendingJson.request_id || '') && pendingRes.isError === false,
    resultText(pendingRes),
  );
  const rid = pendingJson?.request_id;
  const cred = JSON.parse(fs.readFileSync(CRED_FILE, 'utf8'));
  const pollOnce = async () =>
    fetch(`${BASE}/v1/device/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-Id': cred.device_id, 'X-Device-Secret': cred.device_secret },
      body: '{}',
    }).then((r) => r.json());
  const t1 = await pollOnce();
  record('8b. 设备 poll 首次拿到该任务', t1?.request_id === rid && t1?.tool === 'phone_key', JSON.stringify(t1));
  const t2 = await pollOnce(); // 该任务处于 dispatched，必须等待 20s 后返回空
  record('8c. 再次 poll 不会重复下发同一任务（返回空）', t2 && Object.keys(t2).length === 0, JSON.stringify(t2));
  const manualResult = { content: [{ type: 'text', text: '手动提交的结果：已按键 back' }] };
  const postResult = async () =>
    fetch(`${BASE}/v1/device/result`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-Id': cred.device_id, 'X-Device-Secret': cred.device_secret },
      body: JSON.stringify({ request_id: rid, result: manualResult }),
    }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
  const r1 = await postResult();
  record('8d. 设备提交结果成功', r1.status === 200 && r1.json?.ok === true, JSON.stringify(r1.json));
  const waited = await tool('phone_wait', { request_id: rid });
  record('8e. phone_wait 返回该请求结果', !waited.isError && /手动提交的结果/.test(resultText(waited)), resultText(waited));
  const r2 = await postResult();
  record('8f. 重复提交同一结果为幂等（duplicate）', r2.status === 200 && r2.json?.duplicate === true, JSON.stringify(r2.json));
  const waitedAgain = await tool('phone_wait', { request_id: rid });
  record('8g. phone_wait 不会再次执行、结果保持第一次的', /手动提交的结果/.test(resultText(waitedAgain)));

  // 9. DSH Go 重启后代理重新连接：替换 bridge.json 并重启模拟桥
  startAgent();
  await waitFor(async () => {
    const r = await tool('phone_status', {});
    return JSON.parse(resultText(r)).online === true;
  }, 15000);
  bridge1.kill('SIGTERM');
  await sleep(500);
  const b2Abstract = `dsh-app.phone.e2e-${process.pid}-b`;
  const b2Token = 'bridge-token-b-' + Date.now();
  startBridge(b2Abstract, b2Token); // 会重写 bridge.json（新 abstract/token）
  await sleep(4000);
  const afterRestart = await tool('phone_screen', {});
  record(
    '9. 手机桥重启（bridge.json 更新）后代理自动重连并可用',
    !afterRestart.isError && /"screen"\s*:\s*"S1"/.test(resultText(afterRestart)),
    resultText(afterRestart).slice(0, 80),
  );

  // 日志脱敏检查
  const serverLog = fs.existsSync(SERVER_LOG) ? fs.readFileSync(SERVER_LOG, 'utf8') : '';
  const agentLog = fs.existsSync(AGENT_LOG) ? fs.readFileSync(AGENT_LOG, 'utf8') : '';
  const secrets = [MCP_TOKEN, cred.device_secret, b1Token, b2Token];
  const leaked = secrets.filter((s) => serverLog.includes(s) || agentLog.includes(s));
  record('   日志不含 token / device_secret', leaked.length === 0, leaked.length ? '发现泄露' : 'clean');
  record('   日志不含输入内容或屏幕内容', !/手动提交的结果|已按键|\\"screen\\"|S1|触发确认|com\.aliyun\.tongyi/.test(agentLog + serverLog), 'clean');
} catch (err) {
  console.error('E2E 运行异常：', err);
  results.push({ name: '异常', pass: false, detail: String(err) });
} finally {
  for (const p of procs) {
    try {
      p.kill('SIGKILL');
    } catch {}
  }
  const failed = results.filter((r) => !r.pass);
  console.log(`\n=== 汇总：${results.length - failed.length}/${results.length} 通过；日志与临时库在 ${TMP} ===`);
  process.exitCode = failed.length ? 1 : 0;
}