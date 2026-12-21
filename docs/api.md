# dsh-browser-relay 接口文档

 relay 的 HTTP 接口手册（对应版本 0.10.13）。默认端口 `127.0.0.1:9916`，由 DSH web 进程承载。

## 鉴权

- 统一方式：请求头 `authorization: Bearer <token>`
- token 为每机一把，存于 `~/.dsh/browser-relay-token`（relay 首次启动自动生成，`crypto.randomBytes(24)` 48 位十六进制）
- 服务器端 relay 的 token 是服务器上同名文件，与本机不同
- 例外：静态资源类（面板产物、渲染核心、GenUI 资产）免鉴权；`/file`、`/img`、`/skills` 等下载类端点额外支持 `?token=` 查询参数（便于 `<img src>`/`<script src>` 场景）
- 鉴权失败返回 `401 invalid api key`

## 静态资源（免鉴权）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/` | 落地页（版本号、接入指引、安装向导入口） |
| GET | `/dsh-assistant.min.js` | 页面版面板产物（每次请求现读磁盘，替换即生效，`cache-control: no-cache`） |
| GET | `/dsh-md-core.js?v=<版本>` | markdown 渲染核心（面板按需 module 加载，一年强缓存 + 版本化 URL 换 key） |
| GET | `/plugins/@changfenhuang/dsh-genui/assets/*` | GenUI 独立运行时（dsh-ui 围栏 iframe 用） |
| GET | `/extension.zip` | 浏览器扩展包下载（token 自动写入 config.js） |
| OPTIONS | 任意 | CORS 预检，返回 204 |

## 任务域

### POST /task —— 创建任务（新会话首条消息）

请求体：

```json
{
  "text": "任务内容（必填）",
  "tabKey": "标签页唯一键（必填，防同页并发任务）",
  "url": "页面地址（可选）",
  "title": "页面标题（可选）",
  "pageKey": "页面经验 key（可选）",
  "customPrompt": "用户附加要求（可选）",
  "aiLevel": "dshonly|none|page|site|dsh|all（可选，默认 dsh；dshonly=L0 纯 DSH 页面只读，none=L1 仅问答页面只读，page=L2 本页面读写，site=L3 站内浏览，dsh=L4 页面+DSH 工具，all=L5 全量仅扩展版；页面版封顶 L4）",
  "workspace": "工作区路径（可选）"
}
```

返回 `{ "taskId": 1, "sessionId": "session-xxx" }`；同 tabKey 已有 running 任务返回 **409**。

### POST /task/:id/message —— 续聊（向已有会话追加消息）

`{ "text": "…", "sessionId": "session-xxx" }`；taskId 与 sessionId 必须配对（防 relay 重启后编号错位取错会话）。

### GET /task/:id/poll —— 长轮询事件流（面板唯一实时通道）

> **0.10.13 起 SSE 推送通道（`/stream`）整体删除，poll 是唯一实时通道**；面板默认即纯长轮询（空闲期 0 请求、执行期 1 条挂起拍）。

查询参数：`after=<seq>`（上次读到的游标）、`sessionId`、`tab`（标签页接管校验）、`frames=1`（stream 模拟形态）、`liveId`/`liveN`（流式瞬态游标，0.11.10，仅快照形态）。

返回任务状态 + `after` 之后的全量事件；挂起等待新事件（上限 25s），响应即任务快照本体。执行中且有流式增量时快照额外带 `assistantStream`：`{attemptId, revision, startedAfterSeq, turn, step, nextIndex, frames}`，`frames[]` 为 DSH `assistant-stream` 的 `chunk` 原帧（`{type:"chunk", attemptId, revision, index, time, chunk}`）；客户端回传 `liveId=<attemptId>&liveN=<已应用帧数>` 即只取增量，无游标/换 attempt 返回全量基线。瞬态流不进入 `events`，不改 `seq` 空间；正式 `assistant/message` 落盘后即清除。

**`frames=1` 帧形态（0.10.6）**：poll 就是 stream 的分批读取，一比一还原 DSH SSE——响应 `{seq, events}`，`seq` 为 journal 流位置（续传游标），`events[]` 每个元素与 DSH SSE 帧逐字段一致：`{type, seq, time, data, ignorable?, surfaceOp?, sourceEventSeqs?}`，**seq 即 DSH journal seq（与 DSH SSE 同一 seq 空间，`after` 续传语义同 Last-Event-ID）**。只含 journal 原件——relay 合成通知（任务已提交/已停止等，DSH 流里本不存在）不进此形态；回合状态从 `turn/start|end` 帧自行折叠。免 `tab` 校验；空闲期挂起等新帧（25s 超时兜底返回，可能为空数组）。

**events 事件形状（0.10.0 破坏性变更）**：`events[]` 为 DSH SSE 同构信封数组 `{seq, type, time, data, js?, surfaceOp?, sourceEventSeqs?}`——type 与 DSH journal/SSE 完全一致（`user/message`、`assistant/message`、`system/message`、`tool/call`、`tool/result`、`todo/write`、`command/run|done`、`deliverables/presented`、`llm/retry` 等）。0.9.x 的 legacy 行（`{text, user?}`/`{text, md?}`）与 `native[]` 双轨字段已删除；relay 合成通知借用 DSH 真实类型（通知=system/message、命令进度=tool/call+tool/result、用户回显=user/message），poll 里的 type 与 DSH 通信 100% 同一词汇表。

### GET /task/:id/history —— 历史回放 / 会话切换

查询参数：`sessionId`（必填）、`tab`。

返回全量事件（0.10.0 起同 poll 口径：DSH SSE 同构信封数组）供面板回放；relay 重启后内存清空时凭 sessionId 自动重挂 DSH 会话（resolveAgent 拉起 + 历史事件回填）；重挂失败返回 **404**「会话不存在或已被 DSH 清理」（面板收到后自动从列表移除死条目，0.8.13）。

### POST /task/:id/command —— 浏览器命令下发

relay → 扩展的命令投递（browser_* 工具调用落地为该通道）。

### POST /task/result —— 命令结果回传

`{ "taskId": 1, "commandId": "…", "value": … }`；任务不存在返回 404；命令已作废/已结算（回合结束时命令队列统一清空，poll 也不再向已结束回合下发命令）返回 **410**——执行器收到 410 应丢弃结果停止重试，不要当作任务级错误。

### POST /task/cancel —— 停止任务

`{ "taskId": 1 }`；触发运行中回合中断。

### POST /task/:id/answer —— 回答提问卡

`{ "callId": "…", "answers": … }`；对 DSH 选择类提问回填答案。

### POST /task/:id/approval —— 审批结果

`{ "callId": "…", "outcome": "allow" | "deny" … }`；接管 DSH 原生审批弹窗。

## MCP server（0.9.12+，`mcp.enabled` 开启时）

把 browser_* 桥暴露为标准 MCP server（streamable-http 纯 JSON 形态：请求级 `application/json` 响应，无 SSE 流）。鉴权与其余端点同一条 guard 通路（`authorization: Bearer <relay token>`，DSH dsh-mcp-client 经 headers 配置注入）。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/mcp` | JSON-RPC：`initialize`（回显 protocolVersion，下发 `mcp-session-id` 响应头）/ `ping` / `tools/list` / `tools/call`；通知（无 id）回 202 |
| GET | `/mcp` | 405（不提供 SSE 流） |
| DELETE | `/mcp` | 关闭会话（带 `mcp-session-id` 头）：settle 挂起命令 + 摘除任务 |
| POST | `/tabs/announce` | 面板标签页心跳 `{tabKey, url, title}`：`browser_list_tabs` 数据源，60s TTL（面板 30s 心跳续命） |

- 工具清单：`browser_list_tabs` / `browser_attach`（会话管理，必在）+ 桥接工具（`mcp.tools:"safe"` 默认 6 个页面操作；`"all"` 追加 execute_js/batch/navigate；tools/call 侧二次强制校验，绕过清单直接调用同样拒绝）。
- 会话模型：`initialize` 只建 MCP 会话（内存态）；首次 `browser_attach` 才建轻量任务绑定标签页（面板回前台/聚焦对账时经 `/task/by-tab` 认领跟随；task-offer 实时推送已随 SSE 通道删除）；30 分钟无 tools/call 且无挂起命令自动回收。
- 会话校验：`initialize` 之后的所有请求必须携带有效 `mcp-session-id` 头，否则 404。

## 会话登记簿（0.8.12+）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/sessions-registry` | 拉取服务端登记的会话列表 `{ ok, sessions: [{sessionId, taskId, title, ts, …}] }` |
| POST | `/sessions-registry` | 上报本机变动 `{ sessions: […], dels: [sessionId…] }`；合并规则：同 sessionId 新 ts 覆盖，dels 无条件剔除**并落墓碑**（30 天内其他端旧列表再同步不会复活；ts 更晚的真实活动仍可重新加入）；上限 100 条（墓碑另计 200 条）；落盘 `~/.dsh/browser-relay/session-registry.json` |

用于跨浏览器/跨机器共享会话入口；只登记入口元数据，对话内容仍实时从 DSH 拉取。旧版 relay 无此端点（404），面板静默降级为本机 localStorage。

## 页面交互（孤儿提问卡，与任务绑定解耦）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/ask/poll` | 页面级提问/审批快照轮询（无待答内容时挂起最长 25s，立即返回 `{"question":null,"approval":null}` 形快照；面板 0.10.x 起不再调用此端点——孤儿卡随砍，仅供外部 API 消费者）；调用方须自带 ≥3s 节流，禁止「返回即重发」 |
| POST | `/ask/answer` | 回答页面提问 |
| POST | `/ask/approval` | 页面审批结果 |

## 资源与配置

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/file?p=<相对路径>&taskId=<id>` | 读取任务工作区内文件（resolve 后必须落在工作区内，防路径穿越；绝对路径仅限工作区内） |
| GET | `/img?u=<http(s) URL>&taskId=<id>` | 图片代理：预取下载到 `~/.dsh/temp/image/`（TTL 24h + 总量 500MB LRU），失败由面板回退原始 URL |
| POST | `/upload?taskId=<id>&filename=<名>` | 上传附件到任务工作区 |
| GET | `/skills?taskId=<id>` | 拉取该 DSH 会话可用技能列表（实时从 DSH 查询；未绑定任务的空会话无列表） |
| POST | `/memory` | 会话记忆读写 |

## 错误约定

统一 JSON 错误体：`{ "error": { "message": "…" } }`

| 状态码 | 含义 |
|---|---|
| 400 | 参数缺失/非法（含路径穿越拦截） |
| 401 | token 不匹配 |
| 404 | 任务/会话/命令不存在（含死会话自清信号） |
| 409 | 同标签页已有进行中的任务 |
| 403 | tabKey 校验失败（会话已被其他标签页接管） |
| 500 | relay 内部错误（DSH 会话创建失败等） |
