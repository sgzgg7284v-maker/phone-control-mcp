// test/e2e-remote.mjs —— 针对已部署公网服务的验收测试（真实 HTTPS 服务 + 真实 Supabase Postgres + 真实 phone-agent + 模拟 DSH Go 手机桥）
// 用法：
//   MCP_TOKEN=... DATABASE_URL=... MCP_OWNER=zhenguo PHONE_AGENT_SERVER=https://xxx.up.railway.app node test/e2e-remote.mjs
// 说明：手机桥为模拟桥（本环境没有真机与 DSH Go），用于验证云端链路与代理协议；真机验收需在手机上执行。

import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-control-remote-e2e-'));
const BASE = process.env.PHONE_AGENT_SERVER;
const MCP_TOKEN = process.env.MCP_TOKEN;
const CRED_FILE = path.join(TMP, 'device.json');
const BRIDGE_FILE = path.join(TMP, 'bridge.json');
const AGENT_LOG = path.join(TMP, 'agent.log');
if (!BASE || !MCP_TOKEN) throw new Error('需要 PHONE_AGENT_SERVER 与 MCP_TOKEN');

const results = [];
const record = (name, pass, detail = '') => {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const envBase = {
  ...process.env,
  MCP_TOKEN,
  MCP_OWNER: process.env.MCP_OWNER || 'zhenguo',
  PHONE_AGENT_SERVER: BASE,
  PHONE_AGENT_CRED: CRED_FILE,
  PHONE_AGENT_BRIDGE: BRIDGE_FILE,
};

const procs = [];
function openLog(file) {
  return fs.openSync(file, 'a');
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

try {
  // 0. 健康检查
  const health = await fetch(`${BASE}/v1/health`);
  const healthBody = await health.text();
  record('0. 公网 /v1/health 200 且不泄露设备信息', health.status === 200 && healthBody.trim() === '{"status":"ok"}', healthBody);

  // 1. 无 Authorization 返回 401
  const noAuth = await mcpRaw('tools/list', undefined, false);
  const badAuth = await (async () => {
    const r = await fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list', params: {} }),
    });
    return r.status;
  })();
  record('1. 无 Authorization / 错误令牌返回 401', noAuth.status === 401 && badAuth === 401, `无=${noAuth.status} 错=${badAuth}`);

  // 2. tools/list
  const list = await mcpRaw('tools/list', {});
  const names = (list.json?.result?.tools || []).map((t) => t.name);
  const expected = ['phone_status', 'phone_screen', 'phone_open', 'phone_tap', 'phone_type', 'phone_scroll', 'phone_key', 'phone_handoff', 'phone_wait'];
  const missing = expected.filter((n) => !names.includes(n));
  record('2. tools/list 返回 9 个工具', missing.length === 0, missing.length ? '缺少: ' + missing.join(',') : names.join(','));
  record('10. 无 android_shell / 命令执行入口', !names.some((n) => /shell|exec|adb|file/i.test(n)), names.join(','));

  // 3. 手机离线
  const beforePair = await tool('phone_screen', {});
  record('3a. 未配对时 phone_screen 明确报错', beforePair.isError === true && /尚未配对/.test(resultText(beforePair)), resultText(beforePair).slice(0, 70));

  // 生成配对码（写入真实 Supabase 库）
  const pairOut = execFileSync(process.execPath, [path.join(ROOT, 'server', 'tools', 'create-pair-code.mjs')], { env: envBase, encoding: 'utf8' });
  const pair = JSON.parse(pairOut);
  record('  配对码生成（8 位、5 分钟有效）', typeof pair.code === 'string' && pair.code.length === 8, `expires ${pair.expires_at}`);

  const pairRes = execFileSync(
    process.execPath,
    [path.join(ROOT, 'phone-agent', 'phone-agent.mjs'), 'pair', '--server', BASE, '--code', pair.code, '--name', '云验收测试机'],
    { env: envBase, encoding: 'utf8' },
  );
  const credMode = fs.statSync(CRED_FILE).mode & 0o777;
  record('  phone-agent pair 成功且凭据文件 0600', /配对成功/.test(pairRes) && credMode === 0o600, `mode 0${credMode.toString(8)}`);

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

  const offline = await tool('phone_screen', {});
  record('3b. 手机离线时 phone_screen 明确报错', offline.isError === true && /离线/.test(resultText(offline)), resultText(offline).slice(0, 80));

  // 4. 启动模拟桥 + phone-agent → 在线
  const b1Abstract = `dsh-app.phone.e2e-remote-${process.pid}-a`;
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

  // 5. phone_screen
  const screen = await tool('phone_screen', { image: true });
  const hasImage = (screen.content || []).some((b) => b.type === 'image' && b.mimeType === 'image/png');
  const hasText = /"screen"\s*:\s*"S1"/.test(resultText(screen));
  record('5. phone_screen 返回屏幕文字 + image 内容块（模拟桥）', hasImage && hasText && !screen.isError, `image=${hasImage} text=${hasText}`);

  // 6. phone_open
  const opened = await tool('phone_open', { app: 'com.aliyun.tongyi' });
  record('6. phone_open 打开 com.aliyun.tongyi（模拟桥）', !opened.isError && /已打开 com\.aliyun\.tongyi/.test(resultText(opened)), resultText(opened));

  // 7. 原生确认不绕过 + 屏幕占用错误
  const tapConfirm = await tool('phone_tap', { id: 2 });
  record('7. 触发原生确认时 isError 原样返回、不绕过', tapConfirm.isError === true && /需要本人在手机上确认/.test(resultText(tapConfirm)), resultText(tapConfirm));
  const busyErr = await tool('phone_tap', { text: '忙碌' });
  record('   屏幕被占用错误直接返回（"另一个对话正在使用屏幕"）', busyErr.isError === true && /另一个对话正在使用屏幕/.test(resultText(busyErr)), resultText(busyErr));

  // 8. pending / 单次派发 / phone_wait / 幂等
  const agentProc = procs[procs.length - 1];
  agentProc.kill('SIGTERM');
  await sleep(800);
  const pendingRes = await tool('phone_key', { key: 'back' });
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
  const t2 = await pollOnce();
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

  // 9. 手机桥重启后代理自动重连
  startAgent();
  await waitFor(async () => {
    const r = await tool('phone_status', {});
    return JSON.parse(resultText(r)).online === true;
  }, 15000);
  bridge1.kill('SIGTERM');
  await sleep(500);
  const b2Abstract = `dsh-app.phone.e2e-remote-${process.pid}-b`;
  const b2Token = 'bridge-token-b-' + Date.now();
  startBridge(b2Abstract, b2Token);
  await sleep(5000);
  const afterRestart = await tool('phone_screen', {});
  record('9. 手机桥重启（bridge.json 更新）后代理自动重连并可用', !afterRestart.isError && /"screen"\s*:\s*"S1"/.test(resultText(afterRestart)), resultText(afterRestart).slice(0, 80));

  // 日志脱敏（仅代理本地日志；云端日志在 Railway 控制台）
  const agentLog = fs.existsSync(AGENT_LOG) ? fs.readFileSync(AGENT_LOG, 'utf8') : '';
  const secrets = [MCP_TOKEN, cred.device_secret, b1Token, b2Token];
  const leaked = secrets.filter((s) => agentLog.includes(s));
  record('   代理日志不含 token / device_secret', leaked.length === 0, leaked.length ? '发现泄露' : 'clean');
  record('   代理日志不含输入内容或屏幕内容', !/手动提交的结果|已按键|\\"screen\\"|S1|触发确认|com\.aliyun\.tongyi/.test(agentLog), 'clean');

  console.log(`\n设备 device_id=${cred.device_id}（测试设备，稍后撤销）`);
} catch (err) {
  console.error('REMOTE E2E 运行异常：', err);
  results.push({ name: '异常', pass: false, detail: String(err) });
} finally {
  for (const p of procs) {
    try {
      p.kill('SIGKILL');
    } catch {}
  }
  const failed = results.filter((r) => !r.pass);
  console.log(`\n=== 汇总：${results.length - failed.length}/${results.length} 通过；临时目录 ${TMP} ===`);
  process.exitCode = failed.length ? 1 : 0;
}