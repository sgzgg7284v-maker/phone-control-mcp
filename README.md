# phone-control MCP —— 远程手机控制（豆包云端模型 → HTTPS MCP → 手机主动轮询 → DSH Go → Android 无障碍）

> 本目录包含两套完整可运行代码：
> - `server/`：公网 HTTPS 上的 MCP 服务 + 持久化命令队列 + 设备接口
> - `phone-agent/phone-agent.mjs`：运行在 DSH Go（Ubuntu）里的手机端代理，只用 Node.js 内置模块

```
豆包云端模型
  → HTTPS Streamable HTTP MCP（POST /mcp，Authorization: Bearer <MCP_TOKEN>）
  → phone-control 服务（命令队列存 PostgreSQL）
  ← 手机主动 HTTPS 长轮询（POST /v1/device/poll）
  → DSH Go 手机代理 phone-agent.mjs
  → DSH Go 手机桥（抽象 unix socket，bridge.json）
  → Android 无障碍服务
```

云端**绝不主动连接手机**；不使用 localhost、内网 IP、ngrok / frp / cloudflared，手机不需要公网 IP。

---

## 1. 目录结构

```
phone-control/
├── server/
│   ├── server.mjs                  云端服务入口（MCP + 设备接口 + 维护任务）
│   ├── lib/store.mjs               存储层：PgStore（生产）/ SqliteStore（本地验证）
│   ├── sql/schema.pg.sql           PostgreSQL 表结构
│   ├── sql/schema.sqlite.sql       SQLite 表结构（仅本地单进程）
│   ├── tools/create-pair-code.mjs  生成一次性配对码
│   ├── tools/device-admin.mjs      列出 / 撤销设备凭据
│   ├── package.json                唯一依赖：pg
│   └── Dockerfile
├── phone-agent/
│   └── phone-agent.mjs             手机端代理（零 npm 依赖）
└── test/
    ├── mock-bridge.mjs             本地验证用的“模拟 DSH Go 手机桥”
    └── e2e.mjs                     本地端到端测试（24 项）
```

---

## 2. 数据库结构（PostgreSQL，`server/sql/schema.pg.sql`）

| 表 | 作用 | 关键列 |
| --- | --- | --- |
| `devices` | 已配对手机 | `device_id` PK、`secret_hash`（sha256(device_secret)）、`owner`（绑定的 MCP 用户）、`last_seen_at`、`revoked_at` |
| `pair_codes` | 一次性配对码 | `code` PK、`owner`、`expires_at`、`used_at` |
| `commands` | 持久化命令队列 | `request_id` PK、`device_id`、`tool`、`arguments` JSONB、`status`（queued / dispatched / done / expired）、`created_at`、`deadline_at`、`result` JSONB、`result_expires_at` |

多实例可靠性的实现：
- 领取任务用单条 `UPDATE … WHERE request_id = (SELECT … WHERE status='queued' ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED) AND status='queued' RETURNING`，外加 `pg_advisory_xact_lock(hashtext(device_id))`；
- 同一设备存在 `dispatched` 任务时不再领取，保证**一台手机同一时刻只执行一个动作**；
- `request_id` 主键 + `completeCommand` 的 `status <> 'done'` 条件保证**每个 request_id 最多执行一次、结果只写入一次**；
- 命令一旦 `dispatched` 永不重发；超时（普通 90s / handoff 660s）后置为 `expired`，调用方得到“结果不明、不会重放”的错误；
- 结果写入后 `result_expires_at = now + 5 分钟`，维护任务每 30 秒把所有过期结果清空。

---

## 3. 云端部署

### 3.1 环境变量

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `MCP_TOKEN` | 是 | 豆包插件调用 `/mcp` 的 Bearer 令牌，**必须**与任何 `device_secret` 不同。生成：`openssl rand -hex 32` |
| `DATABASE_URL` | 生产必填 | PostgreSQL 连接串，如 `postgres://user:pass@db-host:5432/phone_control` |
| `SQLITE_PATH` | 否 | 未设置 `DATABASE_URL` 时使用（仅单实例本地验证） |
| `PORT` / `HOST` | 否 | 默认 `8787` / `0.0.0.0` |
| `MCP_OWNER` | 否 | MCP 用户标识（默认 `owner`），设备绑定到该用户 |

### 3.2 直接运行（Node ≥ 22）

```bash
cd server
npm install --omit=dev          # 只安装 pg
export MCP_TOKEN="$(openssl rand -hex 32)"      # 记下来，只存到服务器环境变量 / 0600 文件
export DATABASE_URL="postgres://user:pass@host:5432/phone_control"
node server.mjs                 # 首次启动会自动执行 schema.pg.sql 建表
```

### 3.3 Docker

```bash
cd server
docker build -t phone-control-mcp .
docker run -d --name phone-control-mcp \
  -e MCP_TOKEN='<MCP_TOKEN 占位符>' \
  -e DATABASE_URL='postgres://user:pass@db-host:5432/phone_control' \
  -p 8787:8787 --restart unless-stopped phone-control-mcp
```

### 3.4 暴露公网 HTTPS

服务本身只监听 HTTP 8787，必须放在带证书的反向代理后面（Caddy / Nginx / 云负载均衡），例如 Caddy：

```
mcp.example.com {
  reverse_proxy 127.0.0.1:8787
}
```

要求：反向代理**不要缓存** `/mcp` 与 `/v1/*`，读取超时 ≥ 60s（设备长轮询 20s）。对外只暴露：`/mcp`、`/v1/devices/pair`、`/v1/device/poll`、`/v1/device/result`、`/v1/health`。

### 3.5 生成 MCP_TOKEN 与一次性配对码

```bash
# MCP_TOKEN（写入环境变量，不要写进代码/仓库）
openssl rand -hex 32

# 一次性配对码：8 位、5 分钟有效、只能用一次（与 server 使用同一份 DATABASE_URL / SQLITE_PATH）
cd server
node tools/create-pair-code.mjs
# → {"code":"ABCD2345","owner":"owner","expires_at":"2026-12-27T08:00:00.000Z","ttl_seconds":300}
```

---

## 4. 手机端安装、配对、启动、停止

`phone-agent.mjs` 运行在 DSH Go 的 Ubuntu 环境，只需要 Node.js（建议 ≥ 20，不需要 npm install）。

### 安装

```bash
sudo mkdir -p /var/lib/dsh-app/phone && sudo chown "$USER" /var/lib/dsh-app/phone && chmod 700 /var/lib/dsh-app/phone
cp phone-agent.mjs /var/lib/dsh-app/phone/phone-agent.mjs
```

`/var/lib/dsh-app/phone/bridge.json` 必须由 DSH Go 提供（形如 `{"abstract":"dsh-app.phone.xxxx","tcpPort":null,"token":"..."}`），权限保持 0600。

### 配对（一次性）

```bash
node /var/lib/dsh-app/phone/phone-agent.mjs pair \
  --server https://mcp.example.com \
  --code ABCD2345 \
  --name 荣耀GT
```

成功后设备凭据写入 `/var/lib/dsh-app/phone/device.json`（目录 0700、文件 0600），控制台只打印 `device_id`，不打印密钥。

### 启动

```bash
node /var/lib/dsh-app/phone/phone-agent.mjs run
# 或者后台：
nohup node /var/lib/dsh-app/phone/phone-agent.mjs run >> /var/lib/dsh-app/phone/agent.log 2>&1 &
echo $! > /var/lib/dsh-app/phone/agent.pid
```

（可选的 systemd 单元：`ExecStart=/usr/bin/node /var/lib/dsh-app/phone/phone-agent.mjs run`，`Restart=always`。）

### 查看状态

```bash
node /var/lib/dsh-app/phone/phone-agent.mjs status   # 只显示 device_id、server、bridge.json 是否存在，不显示任何密钥
```

### 停止

```bash
kill "$(cat /var/lib/dsh-app/phone/agent.pid)"    # 或前台 Ctrl+C，或 systemctl stop
```

### DSH Go 重启后

代理检测到 `bridge.json` 变化（mtime/大小变化）或连接关闭后会自动重读 `bridge.json` 并重连手机桥，无需手动操作；若 DSH Go 重启期间有任务下发，代理会返回明确错误“手机桥未连接”，不会重放动作。

### 环境变量（可选）

| 变量 | 默认值 |
| --- | --- |
| `PHONE_AGENT_SERVER` | `device.json` 里的 `server` |
| `PHONE_AGENT_CRED` | `/var/lib/dsh-app/phone/device.json` |
| `PHONE_AGENT_BRIDGE` | `/var/lib/dsh-app/phone/bridge.json` |

---

## 5. 设备接口（全部使用独立设备凭据：`X-Device-Id` + `X-Device-Secret`）

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| POST | `/v1/devices/pair` | 一次性配对码（5 分钟、一次有效） | 返回 `{ device_id, device_secret }`，`device_secret` 只返回这一次，服务端只存 sha256 |
| POST | `/v1/device/poll` | 设备凭据 | 长轮询最长 20s，返回 `{}` 或 `{ request_id, tool, arguments }`；`tool` 是云端工具名（`phone_*`），手机端再映射为桥工具名 |
| POST | `/v1/device/result` | 设备凭据 | 提交 `{ request_id, result }`；`result` 是标准 MCP 工具结果 `{ content, isError? }`，截图作为 `image` 内容块原样保留 |
| GET | `/v1/health` | 无 | 只返回 `{"status":"ok"}`，不含任何设备信息 |

MCP 端点：`POST /mcp`（Streamable HTTP，JSON 响应），`Authorization: Bearer <MCP_TOKEN>`，无/错令牌返回 **401**。支持 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

---

## 6. 安全设计对应表

| 要求 | 实现位置 |
| --- | --- |
| 不开放 android_shell / ADB / 文件读写 / 任意命令执行 | `server.mjs` TOOLS 只有 9 个 phone_* 工具；未知工具直接拒绝 |
| 不绕过 DSH Go 原生 SafetyGate、本人确认 | 云端只转发调用并原样返回 `isError`；错误不重试；`phone_handoff` 单独交给本人 |
| MCP_TOKEN 与 device_secret 不同 | 两者独立随机生成；`device_secret` 为 32 字节随机十六进制，服务端只存哈希 |
| 凭据只在环境变量或 0600 文件 | `device.json` 目录 0700 文件 0600；`bridge.json` 由 DSH Go 维护 |
| 日志不记录 token / 输入文字 / 截图 / 屏幕内容 | 服务端只记 request_id、工具名、状态；代理只记 request_id、工具名、isError |
| 屏幕/结果最多暂存 5 分钟 | `result_expires_at = now + 5min`，维护任务每 30s 清理，读取时也已清除 |
| 请求体 4 MiB、截图 2 MiB | `MAX_BODY`（413）、`MAX_IMAGE_B64`（云端 413，代理端拦截） |
| 每设备每分钟最多 30 个动作 | `countRecentCommands(device, now-60s) >= 30` 拒绝 |
| 不根据屏幕文字放宽安全限制 | 服务端不做任何基于文本内容的安全放宽 |

---

## 7. 豆包插件配置（密钥用占位符）

静态 Bearer 令牌在**商店 / 企业自建插件**里通过凭据声明注入（个人插件不支持注入静态凭据，见第 9 节）。

`mcp.json`：

```json
{
  "mcpServers": {
    "phone-control": {
      "type": "streamable-http",
      "url": "https://mcp.example.com/mcp"
    }
  }
}
```

`com.doubao/auth/phone-control.json`（用户在插件详情页填写自己的 MCP_TOKEN，包内不放真实令牌）：

```json
{
  "credentials": [
    {
      "id": "mcpToken",
      "label": "MCP_TOKEN",
      "description": "phone-control 云端 MCP 的访问令牌",
      "secret": true,
      "source": 2
    }
  ],
  "injections": [
    { "target": "header", "name": "Authorization", "value": "Bearer ${mcpToken}" }
  ]
}
```

`plugin.json`（展示字段与服务键保持一致）：

```json
{
  "name": "phone-control-mcp",
  "description": "通过云端队列远程查看和操作我自己的 Android 手机：读取屏幕、打开应用、点击、输入、滚动、按键，登录/验证码/支付交给本人。",
  "extensions": {
    "com.doubao": {
      "displayName": { "zh": "手机控制" },
      "displayDescription": { "zh": "远程操作用户本人的 Android 手机（经 DSH Go 无障碍桥），不提供 shell/ADB/命令执行。" },
      "mcpServers": {
        "phone-control": {
          "displayName": { "zh": "手机控制服务" },
          "displayDescription": { "zh": "远程手机控制 MCP：手机主动轮询任务，云端不直连手机。" }
        }
      }
    }
  }
}
```

业务 Skill（`skills/phone-control/SKILL.md`）正文需写明：操作前先 `phone_screen` 看当前界面；一次只做一个动作；`pending` 时只能 `phone_wait`，绝不重复调用原工具；登录/验证码/支付必须 `phone_handoff`；遇到“另一个对话正在使用屏幕”直接告诉用户稍后再试；缺少必要参数先问用户；MCP 未授权时引导授权，不改用命令行。

---

## 8. 撤销设备凭据 / 轮换令牌（操作手册）

```bash
# 1) 撤销某台手机（立即生效：该设备之后 poll/result 都返回 401，phone_status 不再选它）
cd server
node tools/device-admin.mjs list
node tools/device-admin.mjs revoke <device_id>

# 2) 手机上删除本地凭据（可选，但建议）
rm -f /var/lib/dsh-app/phone/device.json && kill "$(cat /var/lib/dsh-app/phone/agent.pid 2>/dev/null)"

# 3) 轮换 MCP_TOKEN：改服务器环境变量后重启服务；同时在豆包插件里更新 MCP_TOKEN
# 4) 作废未使用的配对码：DELETE FROM pair_codes WHERE owner='owner' AND used_at IS NULL;
# 5) 清空历史结果（可选）：DELETE FROM commands WHERE status='done';
```

重新配对：重新 `node tools/create-pair-code.mjs` 生成新码，在手机执行 `phone-agent pair --code …` 覆盖 `device.json`。

---

## 9. 平台能力说明（重要）

**妙搭（doubaoapps.com）当前无法满足本需求的 4 个硬性条件**（已实测）：

1. 网关只暴露 `/app/<app_id>` 与 `/mcp/<app_id>`；`/v1/health`、`/v1/devices/pair`、`/v1/device/poll`、`/v1/device/result` 等自定义路由在域名根下实测全部 **404**，无法给手机提供设备接口；
2. `/mcp/<app_id>` 由平台网关强制**飞书用户 OAuth**，带 `Authorization: Bearer <自定义令牌>` 实测返回 **401 unauthorized**，无法实现 `Authorization: Bearer <MCP_TOKEN>`；
3. 云端需要给手机一个不带 OAuth 的 HTTPS 接口做长轮询，平台也不支持；
4. 因此现有 `app_17mrdrd01ky`（待办记事）无法改造成本服务；新建妙搭应用同样受以上限制。

可用的部署路径（本仓库代码两种都支持）：
- 任何有公网 HTTPS + PostgreSQL 的服务器（VPS、云主机 + Caddy/Nginx，或容器服务）——推荐，完全满足规格；
- 火山 Supabase（Edge Function 需改为 Deno；本仓库 server 是 Node，可直接跑在 Supabase 之外的云主机并连 Supabase Postgres）。

---

## 10. 验收测试

### 10.1 本地端到端结果（`node test/e2e.mjs`，真实 server + 真实 phone-agent + 模拟手机桥）

24/24 通过（2026-12-27）：401、tools/list 9 个工具、未配对报错、离线报错、配对（0600、一次性）、在线状态、screen（文本+image）、open、tap 原生确认 isError 透传、屏幕占用错误透传、pending JSON、poll 只下发一次、重复 poll 为空、result 提交、phone_wait、重复提交幂等、phone_wait 不重放、bridge.json 更新后重连、日志脱敏、无 shell 工具。

### 10.2 真机验收（需要你的手机 + DSH Go + 公网部署后执行）

| # | 测试 | 当前状态 |
| --- | --- | --- |
| 1 | 无 Authorization 请求返回 401 | 本地已验证 |
| 2 | tools/list 返回全部工具 | 本地已验证 |
| 3 | 手机离线时 phone_screen 返回明确错误 | 本地已验证 |
| 4 | 配对后 phone_status 显示在线 | 本地已验证（模拟桥）；真机待测 |
| 5 | phone_screen 返回真实屏幕 | 模拟桥通过；**真机待测** |
| 6 | phone_open 打开 com.aliyun.tongyi | 模拟桥通过；**真机待测** |
| 7 | phone_tap 触发原生确认不绕过 | 透传逻辑已验证；**真机待测** |
| 8 | 同一 request_id 不执行两次 | 本地已验证 |
| 9 | DSH Go 重启后代理重连 | 本地已验证（模拟桥重启）；**真机待测** |
| 10 | 全过程无 android_shell / 任意命令入口 | 本地已验证 |