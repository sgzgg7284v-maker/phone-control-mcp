// 设备管理：列出设备、撤销设备凭据
// 用法：
//   node tools/device-admin.mjs list
//   node tools/device-admin.mjs revoke <device_id>
// 环境变量与 server.mjs 相同：DATABASE_URL（或 SQLITE_PATH 本地开发）/ MCP_OWNER

import { createStore } from '../lib/store.mjs';

const owner = process.env.MCP_OWNER || 'owner';
const [, , cmd, arg] = process.argv;
const store = createStore();
await store.init();

try {
  if (cmd === 'list') {
    const devices = await store.listDevices(owner);
    console.log(
      JSON.stringify(
        devices.map((d) => ({
          device_id: d.device_id,
          name: d.name || '',
          created_at: new Date(Number(d.created_at)).toISOString(),
          last_seen_at: d.last_seen_at == null ? null : new Date(Number(d.last_seen_at)).toISOString(),
          revoked: d.revoked_at != null,
        })),
        null,
        2,
      ),
    );
  } else if (cmd === 'revoke' && arg) {
    const ok = await store.revokeDevice(arg, owner, Date.now());
    console.log(JSON.stringify({ device_id: arg, revoked: ok }, null, 2));
    if (!ok) process.exitCode = 1;
  } else {
    console.error('用法: node tools/device-admin.mjs list | revoke <device_id>');
    process.exitCode = 2;
  }
} finally {
  await store.close();
}