# DSH 会话内容参考（面向面板 100% 还原）

> 调研基线：本地 SDK `@deepseek-ai/*`（下文 `SDK` = `/mnt/d/DevApps/mise/config/node/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/`）。
> 结论供 dsh-browser-relay 面板还原 DSH 会话使用；relay 现状截至 v0.10.0（events 单轨：双轨已删，events 即 DSH SSE 同构信封，relay 合成事件借用 DSH 真实类型）。

## 1. 会话内容的 5 个数据源

| # | 数据源 | 持久性 | 说明 |
|---|---|---|---|
| 1 | 会话 journal（66 种事件） | 持久，JSONL v4 落盘（可 zstd） | `SDK/dsh-session-persistence-jsonl/src/format.ts`；路径 `项目slug/编码sessionId/v4.jsonl[.zstd]`；损坏尾部按「最后一个合法 turn/end 前」截断恢复 |
| 2 | 流式帧 assistant-stream | 瞬态不落盘 | start/chunk/end + attemptId + block index；但最终 `assistant/message.data.stream` 打包了全部 delta 时间线 → **禁 SSE 也能回放打字机** |
| 3 | 会话投影（30 键派生态） | 由 journal 折叠可重算 | `SDK/dsh-session-projection/src/types.ts`；relay 可经 `ctx.get("sessionProjections").stateOf()` 直读 |
| 4 | 附件字节 | 持久 | `ctx.attachments.readImage(ref)/readFileStream(ref)`；ref 见 §6 |
| 5 | Host HTTP 路由 | Host 能力 | `present.open` / `changes.summary` / `changes.diff` / `changes.open`（deliverables 预览与 diff 用） |

## 2. 事件信封与配对语义

- envelope：`{ type, seq, time, data, ignorable?, surfaceOp?, sourceEventSeqs? }`（`SDK/dsh-session/src/types.ts` L506-529、`SDK/dsh-api-session-controller/src/types.ts` L428-470）
- **未知 type 只有 `ignorable:true` 才可跳过**，否则按契约应拒绝重建（known-event-types.ts L8-21）。relay 作为透传方建议原样转发不解析。
- 配对键：tool/call↔tool/result 按 `callId`；approval 按 `id`；command 按 `commandId`；ptc 子调用按 `subCallId`；compaction 按 `compactionId`；job 按 `jobId`。
- turn/step 嵌套：`turn/start → (step/start → 消息事件 → step/end)* → turn/end`；无 step 的 turn 合法。
- **checkpoint 不是事件**——是持久化 flush 策略（`SDK/dsh-session-checkpoint-policy/src/index.ts` L63-83），不存在 `checkpoint/*` 类型。

### surfaceOp（压缩折叠的关键）

`SDK/dsh-session/src/types.ts` L447-486：5 种 surface 事件（user/assistant/system/developer/message + tool/result）可带：

- `surfaceOp: 'append' | {op:'replace', startSeq, endSeq}`
- `sourceEventSeqs: number[]`

**compaction 语义**（`SDK/dsh-compaction/src/types.ts` L24-89）：`compaction/start{compactionId}` → `compaction/summary{summary:ContentBlock[], shadowedRange, shadowedSeqs, …}` → **紧随其后的 `user/message` 以 `surfaceOp:replace` 替换被压缩区间**（摘要内容进 surface 的是这条 user/message，不是 summary 事件本身）→ `compaction/end`。`compaction/prune` 为无模型调用版。历史是「追加 replace 标记 + 派生视图收缩」，日志不物理改写。**还原方必须实现 replace 折叠，否则压缩后历史重复。**

## 3. 66 种事件全景清单

总表：`SDK/dsh-session/src/known-event-types.ts` L22-86（脚本生成）；核心 17 种在 `SessionEventMap`（`SDK/dsh-session/src/types.ts` L287-436），其余由插件包 `declare module` 合并。

| 组 | type | payload 要点（声明位置） |
|---|---|---|
| surface 消息 | user/message | `UserMessage`（types.ts L315）；content 块见 §4 |
| | assistant/message | `{turn,step,message,stream:AssistantStreamRecord[],usage?,interrupted?}`（L349） |
| | system/message | `{turn,step,message:SystemMessage}`（L338） |
| | developer/message | `{turn,step,message:DeveloperMessage,headerSeq?}`（L317） |
| | tool/result | `{turn,step,message:ToolResultMessage,error?:{name,code,reason?},meta?:JsonValue}`（L383） |
| log-only | tool/call | `{turn,step,callId,name,arguments}`（arguments 模型原文 JSON 串）（L369） |
| | assistant/attempt | `{turn,step,stream}`——未产生 surface 消息的尝试（失败/重试/取消）（L363） |
| | request/header | `{header:EpochHeader, reason:'initial'|'resume'|'change'|'series', startsSeries?}`（L398） |
| | request/context | `RequestContext{provider,model,contextWindow?,systemPromptUpdate?}`（L410） |
| 回合 | turn/start / turn/end | `{turn}` / `{turn, reason}`；reason: `completed\|aborted{reason}\|blocked\|error{error}\|max-tokens\|interrupted\|forked`（L206-238, L294-307） |
| | step/start / step/end | `{turn,step}`（step=一次模型调用+其工具执行）（L305/307） |
| 状态快照 latest-wins | todo/write | `{todos: TodoItem[]}`，TodoItem=`{content,status:'pending'\|'in_progress'\|'completed'}`（`SDK/dsh-tool-todo/src/types.ts` L23-33） |
| | plan/mode | `{active}`（`SDK/dsh-plan-mode/src/index.ts` L53） |
| | model/selection | `{provider,model,reasoningEffort?}`（`SDK/dsh-agent/src/types.ts` L79-121） |
| | sandbox/mode | `{mode,source?}`（`SDK/dsh-sandbox-policy/src/session-mode.ts` L33） |
| | session/title | `{title,messageSeqs,source}`（`SDK/dsh-session-title/src/types.ts` L41） |
| | goal/change | 快照或 clear 墓碑，operation: create/edit/pause/resume/complete/block/clear（`SDK/dsh-goal/src/domain.ts` L24-44） |
| | working-directory/change | `{cwd}`（`SDK/dsh-working-directory/src/index.ts` L55） |
| | agent-preset/selected | `{agentPreset}`（`SDK/dsh-agent-preset-registry/src/session.ts` L30） |
| 审批/权限 | approval/asked / decided | `SDK/dsh-user-approval/src/types.ts` L44/L55 |
| | approval/policy | `{policy:'ask'\|'never', source?}`（`SDK/dsh-user-approval/src/index.ts` L41） |
| | permission/preset | `{preset}`（`SDK/dsh-permission-presets/src/index.ts` L53） |
| 命令 | command/run / done | 按 commandId 配对（`SDK/dsh-commands/src/types.ts` L105/L112） |
| 压缩 | compaction/start / summary / end / prune | 见 §2 surfaceOp（`SDK/dsh-compaction/src/types.ts` L24-89） |
| LLM 运维 | llm/retry | `{retryId,turn,step,provider,mode,policyKey,retry,maxRetries?,delayMs,failure}`（`SDK/dsh-llm-retry/src/types.ts` L16-40） |
| | llm/retry-started | `{retryId,turn,step,retry}`（L43） |
| | image/offload | `{targets:{seq,imageIndexes[]}[]}`（`SDK/dsh-compaction-image-offload/src/projection.ts` L25）——内容块改写标记 |
| 工具/子调用 | tool/ptc-dispatch-start / ptc-dispatch | 按 `subCallId`（`<parent>:ptc:<n>`）配对，载荷复用 tool/result 词汇（`SDK/dsh-tool-executor-ptc/src/types.ts` L21-61） |
| | tool-workflow/run-start / agent-start / agent-end / run-end | runId/seq/label/childId/outcome/stopReason（`SDK/dsh-tool-workflow/src/types.ts` L14-39） |
| | deliverables/presented | `{turn,callId,files:{path,description?}[]}`（`SDK/dsh-tool-present/src/types.ts` L15） |
| 子代理/团队 | subagent/catalog / descriptor / model-selection-policy | versioned 结构（`SDK/dsh-subagent/src/catalog.ts` L32、descriptor.ts L38-91） |
| | team/mode / member / task / message/queued / message/delivered | `SDK/dsh-agent-team/src/types.ts` L177-190（快照结构 L50-118） |
| | agent/inbox/spliced | `{target:'next-turn'\|'next-step',start,removedCount?,inserted:UserMessage[],outcome?}`（`SDK/dsh-agent/src/types.ts` L110） |
| 会话管理 | session/end-seed | `{inherited?:true}` fork 继承边界（L435） |
| | session/title-llm-request | titleProvider/messageSeqs/route/…（`SDK/dsh-session-title-llm/src/index.ts` L273） |
| | schedule/change、job/registered / settled | `SDK/dsh-schedule/src/types.ts` L232、`SDK/dsh-jobs/src/types.ts` L24-51 |
| 遥测/记录 | feedback/message-put / message-delete / record | rating/note/category（`SDK/dsh-message-feedback/src/types.ts` L38-58） |
| | hook/invoked / hook/result | `{turn,point,dialect,matcher?,handlerId}` / `{…,decision,exitCode?,stderrSummary?,durationMs}`（从 `SDK/dsh-session-format-v0-to-v1/src/payload-validation.ts` L102-119 反推） |
| | workspace/changes | `{turn}`（summary 留 Host 内存按 seq 取）（`SDK/dsh-workspace-changes/src/types.ts` L106） |
| | session-log-deepseek/delivery-accepted、web/deepseek-search-llm-request | 遥测，UI 不展示 |

## 4. 消息 content 块全集

`SDK/dsh-llm/src/types.ts` L144-157 `ContentBlockMap`：

- `text{text}`、`reasoning{text}`、`image{attachment,offloaded?}`、`file{attachment}`、`tool-call{id,name,arguments}`、`tool-addition{toolName}`、`tool-removal{toolName}`（插件可扩展）
- 消息公共结构（`SDK/dsh-llm/src/message.ts` L139-180）：`{id, content, source, role}`；ToolResultMessage 另有 `toolCallId, isError?`
- source 为 merge-extensible：user/model/tool/system-prompt/goal/team-message/ptc-mode/working-directory/'action-cards' 等

## 5. 官方 UI 渲染映射（还原目标形态）

- **架构**：事件 →`ConversationNodeDefinition.match`→ 视图节点 kind → `conversation.chat.node` keyed Slot → React 组件。注册表：`SDK/dsh-client-ui-chat/src/client/conversation-nodes/register.ts`（14 个 Definition）；组件映射 `chat/register-node-renderers.ts`；槽位引擎 `SDK/dsh-client-ui-renderer/src/client/registry.ts`
- **映射表**：

| 事件 | 节点 kind | 视觉形态 |
|---|---|---|
| user/message、developer/message | user / steering / context | 右对齐气泡+附件行；上下文注入=灰色引用行 |
| assistant live chunk + assistant/message | assistant-step | text→MarkdownText；reasoning→独立折叠行；tool-call 头让位 Tool 组 |
| tool/call + tool/result | tool-call | 工具卡树（256 层嵌套）；外壳 ToolRow：加载 shimmer/运行/折叠/错误 |
| command/run+done、compaction/* | command / manual-compaction | 命令横幅卡；checkpoint=会话流内压缩摘要卡 |
| model-retry / turn-error / turn-max-tokens | 同名 kind | 状态条目行 |
| todo/write | tool-call 下 `todo` toolview | 清单 diff 卡（新增/更新/未变分组+并行计数） |
| workspace/changes + present | turnTail deliverables | 回答下方文件卡行（PresentedFileCard + ChangedFiles） |

- **markdown 核心**：`MarkdownText`（`SDK/dsh-client-ui-primitives`，未单独发布、编译进 dsh-web-frontend 主 bundle）。**relay 的 `panel/dsh-md-core.js`（93 处 MarkdownText 引用）即该核心的独立提取形态，与官方同源** ✅
- **reasoning**：`ReasoningRow.tsx` = DisclosureRow + shimmer；每块独立 disclosure；presentation-policy 控制隐藏/揭示
- **user 消息**：文件 chip（FileTypeIcon+名称+大小）/图片缩略图；引用走 `SDK/dsh-message-quotes`（markdown blockquote）；编辑/重发 `MessageIconActions.tsx`
- **第二表面** Trajectory 视图（`SDK/dsh-client-ui-trajectory`）：时间线/表格，工作详情模式，面板暂不需要

## 6. 工具 meta 展示卡协议（还原工作量核心）

**注意**：`dsh-agent-tool-presentation` 是废弃的模型侧选择器，与 UI 无关。真协议在 `SDK/dsh-tools/src/presentation.ts`（389 行纯类型）：

- `presentCall(args): ToolCallView` —— 调用中视图，card 判别联合：`generic` / `terminal`（cwd+命令）/ `diff`（调用时 diff）
- `output.presentationMeta(args, value): JsonValue` —— **meta 卡本体**：纯函数投影 JSON，持久化进 tool/result.meta，回放可还原
- `presentResult(args, result): ToolResultView` —— card 联合：`generic` / `terminal`（output+exitCode）/ `diff` / `search{shape:matches|paths, truncated, total}` / `read{path,offset,lines,totalLines,lang}` / `web{kind:search|fetch}`
- **渲染分发按工具名 keyed 插槽**（`SDK/dsh-client-ui-tool/src/client/tool/ToolCallTree.tsx`），非 meta.kind；fallback=`GenericToolCard`（内部再试 terminal/read/diff/search/web 五模型，全失败→纯通用行）

meta 生产清单（≈15 个工具）：

| 工具 | meta 结构 | 官方视觉 |
|---|---|---|
| read | `{path,offset,lines:[{number,text}],totalLines,lang?}` | 行号代码块（chat 内折叠 8 行） |
| read_image | `{path}`（图走 attachment 防双份） | 图片画廊 |
| edit / write | `{path,diffs:[{path,oldText,newText}]}` / `{operation,path,diffs}` | 内联红绿 diff 卡 |
| apply_patch | `{diffs[],stopped}` | 多文件 diff 卡 |
| bash / pwsh | `{cwd}` | 终端卡（命令标题+输出+ExitCodeBadge） |
| grep | `{shape:'matches',files:[{path,matches:[{lineNumber,line}]}],truncated,total}` | 按文件分组搜索卡 |
| glob | `{shape:'paths',paths[],truncated,total}` | 路径列表卡 |
| web_search | `{sources:[{url,title?,snippet?,publishedAt?}],answer?,truncated}` | 引用来源列表+answer |
| web_fetch | `{url,statusCode,truncated}` | 抓取摘要卡（状态徽章） |
| subagent / *_control | `{kind,name}` / `{kind:'activation',…}` | 通用行+详情字段 |
| office_render/convert/recalculate | `{path}` / `{path,file}` | Office 文件 chip |
| terminal_send | 前台 `{viewport,waitReason,sessionStatus,truncated}`；后台 `null` | 终端交互卡 |
| present / todo_write / skill / str_replace_editor | 无 meta（todo 从 args+投影 diff） | 交付卡 / 清单 diff 卡 / 通用行 |

**重大利好**：全 SDK 无 `browser_*` 工具定义——它们是插件工具，**官方 UI 对其只走 GenericToolCard 通用降级行**，不存在需要追赶的「官方浏览器卡」；面板自定卡即超越官方。

## 7. 流式帧（瞬态）与 journal stream 记录

- wire 帧 `SessionAssistantStreamFrame`（`SDK/dsh-api-session-controller/src/types.ts` L520-550）：`start{attemptId,revision,startedAfterSeq,turn,step}` / `chunk{attemptId,revision,index,time,chunk}` / `end{attemptId,revision,index,outcome}`；outcome=`{kind:'committed',eventType,seq}` 或 `{kind:'abandoned'}`
- chunk（`SDK/dsh-llm/src/types.ts` L490-501）：`block-start{index,blockType}` / `text-delta{index,text}` / `reasoning-delta{index,text}` / `tool-call-delta{index,id,name?,argumentsDelta}` / `block-end{index,block}`（block-end 权威冻结该 index）
- **journal 侧**：delta 打包为 `text-chunks/reasoning-chunks/tool-call-chunks{time0,index,dt,texts|args}`，block-start/end/usage/finish 原样存（`SDK/dsh-llm/src/assistant-stream.ts` L20-44, L108-177）→ **可无损解包逐 delta 时间线，历史会话也能做打字机重放**
- attemptId 语义仅 live 流；落盘侧重试以 `assistant/attempt` 表达

## 8. 会话投影（journal 外的派生态）

`SDK/dsh-session-projection/src/types.ts`（30 键）。面板相关高价值键：

| key | 结构 | 用途 |
|---|---|---|
| userQuestions | `{active:[{callId,questions,state}], settled:[…]}` | 提问卡（relay 已用） |
| todos | `TodoItem[] \| null` | todo 状态条 |
| plan | `{active,pending}` | plan 模式条 |
| goal | `GoalSnapshot{objective,phase,blockedReason?,…}` | goal 状态条 |
| actionCards | `{proposals, decisions}` | action 卡（见 §10） |
| turnOutline | `[{turn,seq,prompt,response}]` | 回合大纲 |
| title / modelSelection / tokenUsage / contextPressure / sessionStats / workingDirectory | … | 元信息 |

`turnBoundary` 为 host-only 投影（`SDK/dsh-agent/src/projection.ts` L22，无 wire）——relay 已用于收敛判定。

## 9. 附件链路

- Ref：`ImageAttachmentRef{attachmentId, mediaType, bytes, width, height, name?, originalDimensions?}`；`FileAttachmentRef{attachmentId(=sha256), name, bytes}`（`SDK/dsh-attachment/src/types.ts` L11-46）
- 读取：`ctx.attachments.readImage(ref)`（sha256 完整性+元数据校验）/ `readFileStream(ref)`；Browser 侧官方走 `SessionAttachmentRequest → {attachment, data(base64)}` Gateway 路由
- 官方 UI：单图长边 240px、宽高比钳 [0.25,4]、多图 64px tile、lightbox、失败重试；文件 chip 带类型图标+大小
- relay 已实现 `/attachment` 代理（v0.9.48，query token 鉴权）

## 10. deliverables 与 action cards

- **deliverables**：`present` 工具成功 → `deliverables/presented {turn,callId,files:[{path,description?}]}`（仅声明现有路径）；同 turn「produced」路径由客户端从 tool/call(write/edit/str_replace_editor)+tool/result 折叠（`SDK/dsh-client-ui-deliverables/src/client/turn-deliverables.ts`）；UI=turn 尾部文件卡行（>4 折叠）+ ChangedFiles diff 卡（走 Host changes.* 路由）
- **action cards**（"GenUI" 的实际对应物）：`SDK/dsh-action-cards`（`propose_action` 工具+kind 注册）+ `SDK/dsh-client-ui-action-cards`（Card 框+按 action keyed Body 注册表）；每 turn 至多一张，渲染在答案后；状态走 `actionCards` 投影。**本 build 不存在 dsh-genui 包/standalone runtime**（relay 的 genui 资产路径是宿主侧扩展，非 SDK 能力）

## 11. 还原路线图（性价比排序）

| 阶段 | 内容 | 增量 |
|---|---|---|
| ✅ 0.9.48 | 消息主干+思考块+工具行+附件+交付 chip | ~70% 日常观感 |
| ✅ P1（0.9.49） | 扩白名单（todo/write、session/title、approval/*、command/*、llm/retry*、image/offload）+ 信封带 surfaceOp + 面板 replace 折叠 | 事件 9→25 种 |
| ✅ 0.10.0 | 双轨删除：events 单轨化即 DSH SSE 同构信封，relay 合成事件借用 DSH 真实类型（system/message、tool/call+result、user/message） | poll type 与 DSH 100% 同词汇表 |
| P2 | 工具 meta 卡：5 种卡模型（terminal/read/diff/search/web）+ browser_* 自定义卡 | 会话主体 100% |
| P3 | 流式重放（解包 assistant/message.stream）+ 投影状态条（todos/goal/plan） | 体验层 100% |
| P4 | 长尾：subagent/team 树、action-cards、workspace/changes diff | 长尾 100% |

## 12. 版本跟随风险提示

DSH 为快速迭代闭源 SDK，wire 协议无稳定性承诺；本参考基于当前本地安装版本，DSH 升级后需复核 known-event-types.ts 与 presentation.ts 的差异。
