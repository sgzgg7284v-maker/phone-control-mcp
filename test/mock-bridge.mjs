// test/mock-bridge.mjs —— 仅用于本地验证：模拟 DSH Go 手机桥（抽象 unix socket + 行分隔 JSON-RPC）
// 用法：node test/mock-bridge.mjs --abstract dsh-app.phone.test1 --token testtoken --bridge-file /tmp/.../bridge.json

import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const abstract = args.abstract || 'dsh-app.phone.mock';
const token = args.token || 'mock-token';
const bridgeFile = args['bridge-file'];

const TINY_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const callCounts = {}; // name → 次数（用于验证不会重复执行）

let screenText = '主屏幕';
let currentApp = '';

function reply(sock, obj) {
  sock.write(JSON.stringify(obj) + '\n');
}

function handleCall(id, params) {
  const name = params?.name;
  const a = params?.arguments || {};
  callCounts[name] = (callCounts[name] || 0) + 1;

  const text = (t, isError = false) => ({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) } });

  if (name === 'screen') {
    const content = [
      {
        type: 'text',
        text: JSON.stringify({
          screen: 'S1',
          app: currentApp || 'launcher',
          title: screenText,
          elements: [
            { id: 1, text: '打开' },
            { id: 2, text: '触发确认' },
          ],
        }),
      },
    ];
    if (a.image === true) content.push({ type: 'image', mimeType: 'image/png', data: TINY_PNG });
    return { jsonrpc: '2.0', id, result: { content } };
  }
  if (name === 'open') {
    currentApp = String(a.app || '');
    screenText = `已打开 ${currentApp}`;
    return text(`已打开 ${currentApp}`);
  }
  if (name === 'tap') {
    if (a.text === '触发确认' || a.id === 2) {
      // 模拟“需要本人在手机上确认”的原生确认，工具不得绕过
      return text('需要本人在手机上确认，已交给本人处理', true);
    }
    if (a.text === '忙碌') {
      // 模拟“另一个对话正在使用屏幕”
      return { jsonrpc: '2.0', id, error: { code: -32001, message: '另一个对话正在使用屏幕' } };
    }
    return text(`已点击 ${a.id != null ? 'id=' + a.id : 'text=' + a.text}${a.long ? '（长按）' : ''}`);
  }
  if (name === 'type') return text(`已输入${a.submit ? '并提交' : ''}`);
  if (name === 'scroll') return text(`已滚动 ${a.direction}`);
  if (name === 'key') return text(`已按键 ${a.key}`);
  if (name === 'handoff') return text(`等待本人完成：${String(a.reason || '')}`);
  if (name === '__counts') return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(callCounts) }] } };
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `unknown tool ${name}` } };
}

const server = net.createServer((sock) => {
  let buf = '';
  let authed = false;
  sock.setEncoding('utf8');
  sock.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (!authed) {
        if (msg && msg.dshPhone === 1 && msg.token === token) authed = true;
        else sock.destroy();
        continue;
      }
      if (msg.method === 'initialize') {
        reply(sock, {
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock-dsh-phone', version: '1' } },
        });
      } else if (msg.method === 'tools/call') {
        // 模拟执行耗时
        setTimeout(() => {
          try {
            reply(sock, handleCall(msg.id, msg.params));
          } catch {}
        }, 50);
      } else if (msg.method && msg.id == null) {
        // notification，忽略
      } else if (msg.id != null) {
        reply(sock, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } });
      }
    }
  });
  sock.on('error', () => {});
});

server.listen('\0' + abstract, () => {
  if (bridgeFile) {
    fs.mkdirSync(path.dirname(bridgeFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(bridgeFile, JSON.stringify({ abstract, tcpPort: null, token }) + '\n', { mode: 0o600 });
  }
  console.log(JSON.stringify({ ready: true, abstract, pid: process.pid }));
});

process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 300);
});