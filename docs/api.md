# dsh-browser-relay 接口文档

relay 的 HTTP 接口手册（对应版本 0.13.0）。默认监听 `0.0.0.0:9916`（`config.port` / `config.host` 可改），由 DSH 进程承载。

## 鉴权

- 统一方式：以下三种凭据按优先级判定，命中第一个存在的即以其为准：
  1. 请求头 `x-relay-token: <token>`
  2. 非空查询参数 `?token=<token>`
  3. 请求头 `authorization: Bearer <token>`

  显式凭据（前两项）存在但不一致时直接 401，不回退 `authorization`；面板请求会同时附带 `x-relay-token`，反向代理改写 `authorization` 时仍能拒绝错误 token。
- token 为每机一把，patch 配置 `token` 优先，否则自动生成并存于 `~/.dsh/browser-relay-token`（`crypto.randomBytes(24)`，48 位十六进制）。
- 免鉴权端点：`GET /`、`/dsh-assistant.min.js`、`/dsh-md-core.js`、`/plugins/*`、`/extension.zip`、`OPTIONS` 预检。
- 其余端点均需 token；`/file`、`/attachment`、`/img` 因 `<img>` / `<a>` 无法携带请求头，实际统一走 `?token=`。
- 鉴权失败返回 `401`，错误体 `{ "error": { "message": "…" } }`。

## 通用约定

- 响应：JSON 端点统一带 `cache-control: no-store`；错误体 `{ "error": { "message": "…" } }`。
- CORS：按请求 `Origin` 回显 `access-control-allow-origin`（无 `Origin` 时回 `*`），有 `Origin` 时附带 `access-control-allow-credentials: true` 与 `vary: origin`；允许方法 `GET, POST, OPTIONS`，允许头 `authorization, content-type, x-relay-token`，并带 `access-control-allow-private-network: true`。
- `OPTIONS` 任意路径返回 204。
- 请求体：JSON 端点读 JSON（坏体按空对象处理）；`/upload` 请求体为原始二进制。

## 静态资源（免鉴权）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/` | 安装向导落地页（展示 token、接入片段、下载入口、当前版本） |
| GET | `/dsh-assistant.min.js` | 页面版面板产物（现读磁盘、gzip 协商，`cache-control: no-cache`） |
| GET | `/dsh-md-core.js?v=<版本>` | Markdown 渲染核心（面板按需 module 加载，`public, max-age=31536000, immutable` + 版本化 URL） |
| GET | `/plugins/@changfenhuang/dsh-genui/assets/<name>.js` | GenUI 独立运行时资产（白名单：icons / echarts-core / echarts-full / mermaid / three / maplibre / standalone-runtime） |
| GET | `/plugins/manifest.json` | 面板插件清单（`no-cache`，带 CORS） |
| GET | `/plugins/<dir>/<name>.js` | 面板插件 / 适配器通用静态资源（带 CORS） |
| GET | `/extension.zip` | 浏览器扩展包下载（下载时把 token 与 `http://127.0.0.1:<port>` 写入 `config.js`） |

## 任务域

### POST /task —— 创建任务（新会话首条消息）

```json
{
  "text": "任务内容（必填）",
  "tabKey": "标签页唯一键（必填）",
  "url": "页面地址（可选）",
  "title": "页面标题（可选）",
  "pageKey": "页面经验 key（可选）",
  "customPrompt": "用户附加要求（可选）",
  "aiLevel": "L0|L1|L2|L3|L4|L5（可选，默认 L4）",
  "workspace": "工作区路径（可选）"
}
```

- `aiLevel` 档位（接口实际传入值为括号内的键）：
  - L0（`dshonly`）：纯 DSH，页面只读（可读取页面内容与上下文，禁止页面操作）
  - L1（`none`）：仅问答，页面只读（可读取页面内容与上下文，禁止页面操作）
  - L2（`page`）：本页面读写，禁导航
  - L3（`site`）：站内浏览（同域含子域可导航）
  - L4（`dsh`，默认）：页面 + DSH 工具
  - L5（`all`）：全量（仅扩展版；页面版封顶 L4）
- `customPrompt` 会与内置安全约束（页面内容仅作数据、不可逆操作须确认等）拼接后注入。
- 同一 `tabKey` 可并行多个会话；窗口期（5s）内相同 `tabKey` + 完全相同 `text` 的重复创建返回 **409**。
- 返回 `{ "taskId": 1, "sessionId": "session-xxx" }`；DSH 会话创建失败返回 500。

### POST /task/:id/message —— 续聊

`{ "text": "…" }`。仅 `chat` 态且非 running 时可提交，否则 400 / 409；同文本 5s 内防双发返回 409。成功返回 `{ ok: true, status }`，并成为该标签页前台会话。

### POST /task/:id/command —— 斜杠命令

`{ "action": "compact" }`（前导 `/` 可带可不带），整行转调 DSH 命令注册表。`compact` 在 running 态返回 409；未知命令返回 400；成功返回 `{ ok, message }`。

### GET /task/:id/poll —— 长轮询事件流（兼容/外部 API）

> 面板原生模式自 0.11.29 起使用 `GET /task/:id/stream`；poll 端点完整保留，供外部 API 及 `frames=1` 消费者使用。

查询参数：`after=<seq>`（上次读到游标）、`tab`（非 `frames=1` 时必须等于任务 tabKey，否则 403）、`frames=1`、`seenQ` / `seenA`（已见提问卡 / 审批卡游标）。无新内容时挂起最长 25s 后返回。

- 快照形态（默认）：`{ taskId, sessionId, status, statusText, question, approval, usage, seq, events, command }`；`events` 为 `seq > after` 的 DSH SSE 同构信封数组。`question` / `approval` 为待答卡，`command` 为待执行命令（仅 running 时最多一条）。
- `frames=1` 形态：`{ seq, events }`，`seq` 与 `events[].seq` 均为 DSH journal seq（与 DSH SSE 同一 seq 空间）；`events[]` 逐字段还原 SDK 信封 `{ type, seq, time, data, ignorable?, surfaceOp?, sourceEventSeqs? }`，只含 journal 原件（relay 合成通知不进此形态）。免 `tab` 校验，空闲期挂起 25s 返回空数组。

事件流信封：`{ seq, type, time, data, ... }`，`type` 与 DSH 一致（`user/message`、`assistant/message`、`system/message`、`tool/call`、`tool/result`、`turn/start|end`、`deliverables/presented` 等）。

### GET /task/:id/stream —— SSE 逐事件流（面板原生模式实时通道）

查询参数：`after=<seq>`（缺省回退 `Last-Event-ID` 头）、`tab=<tabKey>`（必须匹配，否则 JSON **403**）。任务不存在返回 JSON 404。

- 响应 `text/event-stream`（`cache-control: no-store`、`x-accel-buffering: no`），连接后先按 `after` 续传事件帧，再在状态变化时推精简快照帧（`events: []`，其余字段同 poll 快照）。
- 每个事件单独一帧 `data: <JSON>`（不写 `event:` 行）；每 15s 发 `: ping` 注释心跳，并刷新任务活跃与面板在线判定。

### GET /task/:id/history —— 历史回放 / 会话切换

查询参数：`sessionId`（必填）、`tab`（提供时把任务重绑到当前标签页）。按 `sessionId` 匹配任务（防 relay 重启后编号错位），记录已清理时自动重挂 DSH 会话；重挂失败返回 **404**。

返回 `{ taskId, status, statusText, approval, seq, events }`，`events` 为全量信封数组。

### GET /task/by-tab —— 按标签页认领任务

查询参数：`tabKey`（必填）。返回 `{ taskId, sessionId, status, statusText }`；无匹配返回 `{ taskId: null }`（200）。

### GET /sessions-status —— 批量会话状态

查询参数：`ids=s1,s2,…`（最多 100 个）。只返回 relay 内存中有记录的会话：`{ ok: true, statuses: { [sessionId]: { status, statusText, question, approval } } }`。

### GET /sessions-registry —— 会话登记簿读取

查询参数：`ws`（按工作区精确过滤）、`owner`（只取该浏览器标识 + 无归属旧条目）、`site`（严格按站点 origin 过滤）、`limit`（默认 20，上限 100）、`offset`。返回 `{ ok: true, total, sessions }`，按 `ts` 倒序。

### POST /sessions-registry —— 会话登记簿写入

`{ "sessions": [...], "dels": ["sessionId"] }`。

- 合并规则：同 `sessionId` 取 `ts` 较新者；`dels` 无条件剔除并落墓碑（30 天有效、上限 200 条，墓碑期内旧条目再同步不会复活；`ts` 更晚的真实活动可重新加入）。
- 有效条目上限 100，落盘 `~/.dsh/browser-relay/session-registry.json`；返回 `{ ok: true, sessions }`（合并后的全量有效列表）。

### GET /skills —— 技能目录

查询参数：`taskId`（可选）。带 `taskId` 时查该任务会话，任务不存在返回 404；不带时用探测会话查询。返回 `{ skills: [{ name, description }] }`；DSH 无技能服务返回 400。

### POST /task/:id/answer —— 回答提问卡

`{ "callId": "…", "answers": [{ "id": "…", "selected": ["…"], "custom": "…" }] }`。`callId` 与当前待答问题不匹配返回 **409**；成功返回 `{ ok: true }`。

### POST /task/:id/approval —— 审批越权请求

`{ "outcome": "allowed-once" | "rejected" }`。没有待审批请求返回 **409**；成功返回 `{ ok: true }`。

### POST /task/result —— 命令结果回传

`{ "taskId": 1, "commandId": "…", "value": … }`。任务不存在返回 404；命令已作废或已结算返回 **410**（执行器应丢弃结果、停止重试）。

### POST /task/cancel —— 停止当前回合

`{ "taskId": 1 }`。running 态时作废挂起命令并中断当前回合，任务转为 `chat` 保留会话（可继续输入）；返回 `{ ok: true, status }`，任务不存在 404。

## MCP server（`mcp.enabled` 开启时）

把 `browser_*` 桥暴露为标准 MCP server（streamable-http 纯 JSON：请求级 `application/json` 响应，无 SSE 流）。鉴权同统一 guard，DSH 经 `mcp-client` 的 headers 配置注入 token。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/mcp` | JSON-RPC：`initialize`（回显 protocolVersion，响应头下发 `mcp-session-id`）/ `ping` / `tools/list` / `tools/call`；通知（无 id）返回 202 |
| GET | `/mcp` | 405（不提供 SSE 流） |
| DELETE | `/mcp` | 关闭会话（带 `mcp-session-id` 头）：作废挂起命令并摘除任务，返回 204 |
| POST | `/tabs/announce` | 面板标签页心跳 `{ tabKey, url, title }`；`browser_list_tabs` 数据源（60s TTL）；MCP 未开启时返回 204 静默 |

- 工具清单：`browser_list_tabs` / `browser_attach`（会话管理，必在）+ 桥接工具（`mcp.tools: "safe"` 默认 6 个页面操作：`get_state` / `click` / `input` / `select` / `scroll` / `fill_by_label`；`"all"` 追加 `execute_js` / `batch` / `navigate`）。`tools/call` 侧有二次校验，绕过清单直接调用高风险工具同样拒绝。
- 会话模型：`initialize` 只建内存态 MCP 会话；首次 `browser_attach` 才创建轻量任务绑定标签页（面板经 `/task/by-tab` 认领跟随）；30 分钟无 `tools/call` 且无挂起命令自动回收。
- `initialize` 之后的所有请求必须携带有效 `mcp-session-id` 头，否则 404。
- MCP 未开启时：`/mcp` 返回 404「MCP 模式未开启」，`/tabs/announce` 返回 204。

## 资源与文件

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/file?taskId=<id>&p=<路径>&dl=1&token=<token>` | 读取任务文件。默认仅放行图片/文档类扩展名白名单（跨域取图、产物链接）；`dl=1` 放行任意扩展并强制 `attachment` 下载。相对路径必须落在任务工作区内，绝对路径不按工作区限制可读范围；禁止 `..` / NUL；响应带 `content-security-policy: sandbox` |
| GET | `/attachment?u=<attachmentId>&n=<文件名>&m=<mediaType>&b=<bytes>&w=<宽>&h=<高>&k=file&dl=1&token=<token>` | DSH 附件字节代理。`u` 支持 `sha256:<64hex>` 或裸 64 位 hex；`k=file` 走文件流下载，否则按图片读取并校验 sha256 与元数据；`dl=1` 强制下载。DSH 附件服务不可用返回 501 |
| GET | `/img?u=<http(s) URL>&token=<token>` | 图片代理：内容缓存到 `~/.dsh/temp/image/`（TTL 24h、总量 500MB LRU）；未命中时现场下载，失败返回 404；响应带 CSP sandbox |
| POST | `/upload?filename=<名>&workspace=<路径>\|taskId=<id>` | 原始二进制上传，上限 20MB（超限 413）；`taskId` 优先取其会话工作区，未配置工作区回落 relay 进程 cwd；落盘 `<workspace>/dsh-relay-uploads/<时间戳>-<清洗后文件名>`，返回 `{ path, abs }` |
| POST | `/memory` | 追加页面经验 `{ host, text }`（各限 300 字符）；按 host 去重，单页上限 20 条、全文件上限 50 页，存于 `~/.dsh/browser-relay-memory.json`；返回 `{ ok: true, count }` |

## 错误约定

统一 JSON 错误体：`{ "error": { "message": "…" } }`

| 状态码 | 含义 |
|---|---|
| 400 | 参数缺失/非法（空字段、非法路径、非法 attachmentId、未知命令等） |
| 401 | token 不匹配或缺失 |
| 403 | tabKey 校验失败；`/file` 扩展名不允许；路径越界 |
| 404 | 任务 / 会话 / 文件 / 附件不存在，或路由不存在 |
| 405 | `/mcp` 收到 GET（不提供 SSE 流） |
| 409 | 同文本重复提交；回合执行中；待答卡/待审批不存在或 callId 过期 |
| 410 | `/task/result` 的命令已作废或已结算 |
| 413 | `/upload` 超过 20MB |
| 500 | relay 内部错误（DSH 会话创建/命令执行/技能查询失败等） |
| 501 | DSH 附件服务不可用 |

## 已移除端点

`0.13.0` 起移除了旧「孤儿提问卡」接口：`GET /ask/poll`、`POST /ask/answer`、`POST /ask/approval`。面板只服务自己发起的会话，DSH 自发会话的提问/审批直接走 DSH 官方 UI；绑定任务的提问/审批仍通过 `/task/:id/answer`、`/task/:id/approval` 以及任务快照 / SSE 帧处理。
