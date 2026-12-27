# 已部署实例（2026-12-27）

## 公网 HTTPS MCP

- MCP URL：`https://phone-control-mcp-production-a3bda3d1.up.railway.app/mcp`
- 健康检查：`https://phone-control-mcp-production-a3bda3d1.up.railway.app/v1/health` → `{"status":"ok"}`
- 鉴权：`Authorization: Bearer <MCP_TOKEN>`（无 / 错令牌 401）
- 托管：Railway（项目 fantastic-dedication，服务 phone-control-mcp，根目录 `server/`，EU West Amsterdam）
  - 当前为 Railway 新账号 Trial：`30 天或 $5` 试用额度，到期后需升级付费或迁移到自己的服务器/其他平台。
- 数据库：Supabase 免费 Postgres（项目 ref `dsgvmlpiklcsakslckgz`，eu-central-1，Session pooler）
  - 免费 500 MB，一周无活动会暂停（手机轮询会保持活跃）
  - 已通过 `server/sql/schema.pg.sql` 建表：`devices` / `pair_codes` / `commands`

## 环境变量（只存在 Railway 与 Supabase 控制台，不写入仓库）

| 变量 | 说明 |
| --- | --- |
| `MCP_TOKEN` | 豆包插件调 `/mcp` 的 Bearer 令牌（32 字节 hex，本机 0600 文件 `.secrets/mcp_token`） |
| `DATABASE_URL` | Supabase 连接串（postgres.dsgvmlpiklcsakslckgz … pooler.supabase.com:5432/postgres） |
| `MCP_OWNER` | `zhenguo`，设备绑定的 MCP 用户 |

## 生成一次性配对码

```bash
cd server
DATABASE_URL='<DATABASE_URL>' MCP_OWNER=zhenguo node tools/create-pair-code.mjs
# → {"code":"XXXXXXXX", ...}  5 分钟有效、只能用一次
```

## 撤消设备凭据

```bash
cd server
DATABASE_URL='<DATABASE_URL>' node tools/device-admin.mjs list
DATABASE_URL='<DATABASE_URL>' node tools/device-admin.mjs revoke <device_id>
```

## 验收记录

`test/e2e-remote.mjs` 针对已部署公网服务运行：24/24 通过（手机桥为模拟桥，真机 4–7/9 项需在手机上复验）。
