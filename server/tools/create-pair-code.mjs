// 生成一次性配对码（5 分钟有效、只能使用一次）
// 用法：
//   node tools/create-pair-code.mjs
// 环境变量与 server.mjs 相同：DATABASE_URL（或 SQLITE_PATH 本地开发）/ MCP_OWNER

import { randomInt } from 'node:crypto';
import { createStore } from '../lib/store.mjs';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去掉易混淆的 0/O/1/I
const CODE_LEN = 8;
const TTL_MS = 5 * 60 * 1000;

function makeCode() {
  let out = '';
  for (let i = 0; i < CODE_LEN; i++) out += ALPHABET[randomInt(ALPHABET.length)];
  return out;
}

const owner = process.env.MCP_OWNER || 'owner';
const store = createStore();
await store.init();
const now = Date.now();
const expiresAt = now + TTL_MS;
const code = makeCode();
await store.createPairCode({ code, owner, expiresAt });
await store.close();

console.log(JSON.stringify({ code, owner, expires_at: new Date(expiresAt).toISOString(), ttl_seconds: TTL_MS / 1000 }, null, 2));