# 版本变更记录

各版本变更摘要（新版本在上）。安装与使用说明见 [README.md](README.md)。

## 版本 0.10.29 变更摘要（2026-12-16）🎥 执行中观感：占位行全程不灭 + 已完成工具行即时隐藏 + 幽灵折叠条修复

1. **「🤿 深度求索中」占位行全程压在流末尾**（用户反馈「执行的时候都不要灭，放到后面来，避免用户说页面卡死」）：原实现任一新过程行（思考块/工具行/系统行）落地都会移除占位行，长工具执行（如 browser_* 超时重试 5 分钟）期间流末无任何动态指示，观感像卡死。改 `parkLiveLine` 机制——每个新行 append 后把占位行重新压到流末尾续跳，直到回合终态才清；新任务路径此前漏起占位行（仅续聊有），一并补上。
2. **已完成的工具行执行中即时隐藏**（同轮反馈「过程中『已完成』的不要展示」）：`tool/result` 成功后该行加 `done-hide`（display:none）——执行中流里只保留「运行中」行与占位行，不再「browser_scroll · 已完成」逐条刷屏；回合结束 `collapseProcess` 收进折叠条时恢复显示，展开可见全量过程（状态字正确为「· 已完成」）。出错行保持红字常驻。
3. **修复「已完成（1 步）」幽灵折叠条**（每次新任务必现）：执行中到达的 user/message（本回合回显气泡、DSH 注入系统提示词/后台作业通知）会触发无条件 `collapseProcess()`，把当前回合刚落的过程行提前折成幽灵条插在气泡上方。加 `isRunning` 运行态镜像守卫——回合执行中不收场，回合结束照旧收。
4. **审批策略变更回执不再渲染**（用户截图反馈「这个不要行不行」）：用户切换审批模式时 DSH 往会话注入 role=user 合成消息（「The user changed the approval policy from … to …」），黑名单漏判被画成黑底用户气泡。列入合成消息特例③且整条不渲染（连灰行都不要，纯 UI 状态回执非对话内容）。
5. **修复 poll 响应被浏览器缓存导致的 410 死循环**（用户截图实锤：`result` 410 与 `poll?after=5` 200 (disk cache) 每 ~150ms 交替刷屏不止）：relay JSON 响应（http.js `json()`）原不带 `cache-control`，GET 长轮询同 URL（`after` 游标不前进时）被浏览器启发式缓存——缓存的旧快照里还带着当时未结算的 command，面板反复执行/回传已作废命令 → 410 → 再命中缓存 → 死循环。双保险修复：relay 所有 JSON 响应加 `cache-control: no-store`；面板 `api()` fetch 加 `cache:"no-store"`（面板单独升级即可断循环，无需等 relay 重启）。
6. 回归验证（Playwright t39/t35/t39c）：mid-run 探针 `{hasLive:true, liveIsLast:true, hiddenN:1, doneVisible:0, procBoxN:0}`（占位行居流末、已完成行隐藏、无幽灵条）；after-done 折叠条「已完成，用时 12 秒（9 步）」含全部工具行且状态字「· 已完成」；t35 交付卡 live+回放无回归；t39c 回放含审批回执的真实会话——回执 0 渲染、真实气泡 6/6 完好。

## 版本 0.10.28 变更摘要（2026-12-16）🛡️ browser_* 执行器失联自愈（远程「连续 4 次调用超时」定案修复）

1. **根因定案**（远程 journal 实锤）：用户「浏览器工具连续 4 次调用超时（每次 120s）」的会话里，超时前所有 browser_* 都在 1~6s 正常返回；从某一刻起执行器**整体失聪**——单会话最长失聪 12 分钟后自愈（面板页回前台）。链路为 relay 下发命令→面板 poll 取件→页面执行→`/task/result` 回传（回传才 settle），失聪=面板 poll 循环停摆，与智能等级无关（L4 只管放行，放行正常）。两个成因都指向面板侧连接僵死：①挂起 poll fetch 被网关静默掐连/冻结后半开，循环永久卡在 await 上，而回前台对账只认「循环已死」（liveLoopTask 仍指向本任务）不会重启；②面板标签页切后台/RDP 最小化遭浏览器冻结，轮询与命令执行整体暂停，回前台恢复。
2. **面板 poll 看门狗**：挂起 fetch 32s（25s 服务端挂起上限+余量）无响应即 abort，走既有网络错误退避重试——僵尸连接不再卡死循环，冻结恢复后秒级自愈，无需用户切页面触发对账。
3. **relay 执行器心跳闸**：`dispatchCommand` 前置检查 `task.lastPoll`（正常至少 ~26s 一拍），>45s 无轮询即快速失败并返回可读原因（「面板标签页被后台冻结/RDP 最小化…请切回前台」），模型当场改道或提醒用户，不再白等满 120s×N 次把回合拖成十分钟。
4. 回归验证：远程网关实测 browser_get_state 全链路 2s 正常（命令 7.6s 下发、结果 8.9s 回传 200）；本地 t35 live+回放交付卡/操作条无回归。

## 版本 0.10.27 变更摘要（2026-12-16）📦 交付卡改产物口径 + 落位回答正下方 + 完成时刻对齐原生（远程实测）

1. **文件卡只列「产物」，不再混入「已编辑」**（用户远程截图反馈「我不要已编辑文件列表，仅需产物文件列表」）：0.10.24 把本回合全部 write/edit 调用都列进文件卡（含「已编辑」前缀）。改口径——仅「本轮新创建」的文件（`meta.operation` 含 create）与显式 present 交付保留；**同路径先创建后编辑 → 按最新动作移出列表**（latest-wins，与原生「产物=created」语义一致）。chip 文案统一 `📄 文件名 +N -N`（去掉「已创建/已编辑」前缀与 📦 图标），增删统计绿色小字。
2. **文件行从流中段落改为回合尾落位**（同轮反馈「文件列表在对话后面」）：原实现在交付事件到达时即时入流（常插在回答中间段落之间），现缓冲到回合尾 `finalizeTurnEnd` 统一落位——等回答渲染完且 400ms 无新增平铺段后，操作条挂最终回答段、文件行插回答正下方（移除旧操作条/旧文件行再落位，重复收口安全）；live 与刷新回放同一渲染路径。实测远程会话（98 事件/222 事件两例）回放文件行均紧贴最终回答段。
3. **操作条完成时刻改为回合真实消息时间**（同轮反馈「时间也不对」，远程实测面板 16:04 vs DSH 原生 16:03）：原取挂条瞬间墙钟，晚挂/重放偏差数分钟；0.10.27 先改取回合末事件时间，远程复测发现 turn/end 比最后一条 assistant 消息晚 ~20ms、跨分钟边界会显示成下一分钟——最终取**本回合最后一条 assistant/message 时间**，与原生消息完成时刻精确一致（远程会话回放实测 16:03，与原生完全对齐）。
4. **文件 chip 观感对齐附件样式**（同轮反馈「文件列表也不好看」）：原渲染为裸蓝色下划线链接，改为灰底描边 pill chip（hover 加深），与输入区附件 chip 同一观感。
5. 回归验证：本地 Playwright（t35）live+回放产物过滤/落位/时间全过；远程网关（ai-powerequip DSH 0.2.2-rc.1）真实会话两例实锤——「获取当前页面上的客户问题」回放 chips 恰为 journal 里的 create 文件（`vr_matrix.py` + `客户问题_….json`，create 后又被编辑的 `vr_k12l.json` 正确移出）、文件行紧跟回答、完成时刻 16:03 与原生一致。

## 版本 0.10.26 变更摘要（2026-12-16）🎨 过程观感修正：折叠条去灰底 + 思考分段独立成块

1. **执行过程折叠条去灰底**（用户远程截图反馈「过程中的时候那些背景是灰色的」）：`details.proc-box` 原带 `background:#f7f8fa`，执行中默认展开后全部过程内容（思考块/工具行/系统行）都坐在灰底上，DSH 原生折叠条是白底仅有分隔线——去掉背景色，观感对齐原生。
2. **思考分段独立成块**（同轮反馈「思考不是累计的，要一段段」）：原实现把整回合连续思考全部 append 进同一个 `<details class=think>`（单块滚雪球 + 180px 内滚），现每次思考到达都新建独立「思考」块、一段一段按时间序往下排（默认展开，回合结束随折叠条收起不合并）。实测 live 3~4 段各自独立、回放一致。
3. 回归验证（Playwright t34）：多段思考任务全链路——审批卡弹出→允许→回合继续→最终回答（条目统计表）正确渲染、折叠条无灰底（computed backgroundColor=transparent）、思考 4 块各 1 段、刷新回放一致、审批卡应答后正确隐藏。

## 版本 0.10.25 变更摘要（2026-12-16）🔍 提问/审批拦截排查留痕（远程弹卡不同步定案用）

1. **「DSH 弹卡、面板无卡」两个必经分支加排查日志**：远程环境（27.0.22.1）实测 DSH 原生弹出提问/权限确认卡而面板无卡，本地同链路复测全通（0.10.23 t32/t33），说明拦截在远程没发生。按 0.9.31 语义只有两种可能：①会话无绑定任务（relay 重启丢内存 Map / 任务>50 懒清理 / MCP 会话回收）→ 放行官方 UI；②远程 relay 版本旧无拦截或事件形状不匹配。现两条拦截器（user-questions/request、approval/request）在「放行」与「接管」时各留一行日志——远程升级本版复现一次，看 relay 控制台：出现「放行…无绑定任务」= 分支①，出现「接管」而面板仍无卡 = 面板侧问题，两者都没有 = 远程 relay 仍是旧版无拦截。

## 版本 0.10.24 变更摘要（2026-12-16）📦 回合文件交付卡（对齐 DSH 原生 produced 文件卡）

1. **write/edit 产出的文件不再「聊完就没影」**：DSH 原生 web 轨迹里每回合结束会在回答下方渲染文件卡（「已编辑 xxx.md +66 -0」），但 journal 里并没有 `deliverables/presented` 事件（实测抓包：模型 `write` 写文件只发 `tool/call`+`tool/result`，原生 UI 是前端从 write/edit 类调用折叠出 produced 文件）——面板此前只渲染显式 present 事件，导致走 relay 聊完后看不到任何文件交付。现照抄原生语义：`tool/result` 带 `meta.path` 的 write/edit 类成功调用（write/edit/multi_edit/str_replace_editor/notebook_edit/apply_patch 等）计入本回合交付，回答落地时在回合正下方渲染文件卡行（按 path 去重 latest-wins，「已创建/已编辑」前缀，meta.diffs 兼容数字字段与 "+66 -0" 字符串形态取增删行数）。
2. **显式 present 交付并入同一张卡**：`deliverables/presented` 事件不再即时渲染（会被收进折叠条看不见），与 produced 文件合并缓冲到回合尾同一张文件卡行，时序对齐原生「回答下方文件卡」。
3. **文件卡交互**：图片文件走 `/file` 代理新窗口预览；非图片（relay 代理端仅放行图片）点击复制完整磁盘路径 + 「已复制路径」反馈——与附件文件 chip、file:// 链接的既定交互一致。live 与刷新回放同一渲染路径，多回合按回合各归各卡。

## 版本 0.10.23 变更摘要（2026-12-16）💬 续聊回显气泡回归修复（0.10.21 引入）+ 压缩摘要不再冒泡

1. **续聊/提问卡/审批卡的用户气泡全部消失（0.10.21 回归，win 环境实测发现）**：0.10.21 的合成消息过滤用「白名单 kind=user/panel-task」判定真人，但 relay `pushUserMsg` 共有 4 种 panel 系 kind——续聊回显是 `panel-chat`、提问卡回复是 `question-reply`、审批卡回复是 `approval-reply`，全不在白名单里 → 第 2 回合起用户消息全被降级成灰色系统行、气泡消失，折叠条锚点跟着错位把后续行整段吞进旧条（实测单条折叠条吞 2.1 万字符、步数 45→47→49 持续增长）。修复：改为按 role 判定的黑名单——仅 `role=user` 的 user/message 画气泡（relay 4 种回显与 DSH journal 真人消息 role 都是 user），`role=system`（relay 合成系统消息）、缺 role（journal 落盘的压缩 checkpoint）与 `background job` 前缀（DSH 后台作业通知）降级灰行。
2. **/compact 压缩摘要不再冒泡成用户气泡**：DSH 压缩 checkpoint 的信封形状 live 与落盘不一致——live 轮询 `data={content,source,role:"user",id}`（role=user 在顶层，与真人无异），journal 落盘却剥成 `data={content}`（实测抓包）。role 判定兜不住 live 形状，补 checkpoint 固定文案前缀识别（`This is an automatically generated checkpoint condensing…`），两种形状都降级灰行。

## 版本 0.10.22 变更摘要（2026-12-16）🔗 file 链接渲染 + 标题层级对齐 DSH

1. **DSH 报告里的本地文件链接恢复可点**：答案中的 `[📎🌐 xxx.xlsx](file:///C:/Users/...)` 此前被 DOMPurify 默认 URI 白名单剥掉 href（不含 `file:` 协议），渲染成不可点的死文本。在 sanitize 配置放行 `file:` 协议后 href 完整保留，链接照常蓝色可点、新标签打开。另因浏览器安全策略禁止 http 页面跳转本地文件（点击会静默无反应），file:// 链接点击改为复制完整磁盘路径（`file:///C:/a/b.xlsx` → `C:\a\b.xlsx`，与附件 chip 交互一致）。
2. **标题渲染层级对齐 DSH 原生**：此前 CSS 把 h1/h2 压平到 14px 正文大小、h3-h5 无样式，「三、报告文件」「一、用户关注度分档（…）」等标题与正文混作一片。改为按层级递减大字加粗（h1 17px / h2 16px / h3 15px / h4-h5 14px），窄面板内对齐 DSH 原生观感。

## 版本 0.10.21 变更摘要（2026-12-16）🤖 合成用户消息不再画气泡

1. **DSH 后台作业通知不再渲染成用户气泡**：DSH 会往对话注入 user 角色的合成消息（如后台 shell 作业完成通知「background job pwsh-xxx finished…」，喂给 LLM 用），DSH 原生对话页不显示；面板此前照信封画成深色用户气泡，观感像 relay 多发了一条用户消息。修复：user/message 信封按来源过滤——`source.kind=user`（journal 真人消息）与 `panel-task`（relay 提交回显）照常画气泡；其余来源或 `background job ` 前缀降级为灰色系统行，信息不丢。

## 版本 0.10.20 变更摘要（2026-12-16）🧭 运行中不再出「已完成」幽灵条

1. **回合运行中不再出现「已完成，用时 1 秒（1 步）」幽灵折叠条**：新任务路径「已创建 DSH 会话」行先于回显气泡落地，回显触发的收场把它扫进折叠条，且「行前无气泡」兜底取了全局最后一条气泡（= 刚入列的新气泡）——折叠条插在新气泡下面、摘要「已完成」而回合明明在跑（用户实测）。修复：记录本地提交时刻，**刚提交（≤2s）的回显气泡豁免收场**，本回合所有行（含系统行）留待回合终态一起折进折叠条——用时与步数从此真实；回放回声无本地提交时刻，多回合回放折叠不受影响。实测运行中全程零折叠条（30s+ 采样），行数稳定不丢。

## 版本 0.10.19 变更摘要（2026-12-16）📋 工具行一调用一行

1. **工具调用改为一调用一行（对齐 DSH 轨迹）**：journal 里 `tool/call`/`tool/result` 本是逐条独立事件，0.10.12 却把相邻调用合并进单条可展开折叠行（「🔍 已搜索代码，执行了命令，…」），明细藏在展开后的滚动区里，与 DSH 原生轨迹的一条一行不符。改为每个 tool/call 独立平铺行「⊘ read · 描述 · 运行中」，按到达时序与思考行混排；tool/result 回来按 callId 原地改状态「· 已完成」；报错仍走独立红行；原始参数留 title 悬停可查。顺带修合并行时代漏杀「深度求索中」占位行的问题（工具先于思考到达时占位不退场）。

## 版本 0.10.18 变更摘要（2026-12-16）👁️ 过程行默认展开

1. **「思考」与工具明细行默认展开**：此前默认收起只显示 summary，实时过程一眼看不到内容；改为创建即 `open`——执行中思考流与「运行命令 · 描述」明细直接可读，回合结束折进折叠条后随折叠条收起，无叠卷影响。

## 版本 0.10.17 变更摘要（2026-12-16）🧭 占位行归位

1. **「深度求索中」占位行挂到新气泡上面（位置修复）**：续聊提交时占位行先落地（append 在上一回合答案后），回显气泡随后 append 到它下面——空闲提交场景竞态稳定输出「占位行在气泡上方」的错误观感（此前测试恰逢挂起 poll 抢先把气泡画在占位行前，未暴露）。修复：回显气泡入列时把存活的占位行挪到本气泡 me-time 之后，占位行恒在自己回合气泡下方。

## 版本 0.10.16 变更摘要（2026-12-16）🧭 折叠条错位修复

1. **「已完成」折叠条插到新消息下面（错位修复）**：collapseProcess 锚点原取「全局最后一条用户气泡」，而新气泡入列后才会触发收场——上一回合快答、追问紧随其后（或刷新多回合回放）时，旧回合的折叠条被插到新气泡下面，观感即「一发消息就弹个已完成」。锚点改为「第一行过程行之前最近的用户气泡」（= 行所属回合的起点），落位只随行归属、与收场调用时机无关；多回合回放断言每个折叠条均紧跟自己回合气泡。
2. **「深度求索中」占位行被秒杀（配套修复）**：collapseProcess 的过程行收集过滤器未排除 `.step.live`——续聊提交后占位行刚挂出，user/message 回显（毫秒级到达）触发收场即把它当过程行扫进折叠条，产生「已完成，用时 1 秒（1 步）」的幽灵折叠条（那 1 步就是占位行自己），占位形同虚设。过滤器补排除 `.live`，实测回显后占位行正常计时 → 首个可见事件让位 → 终态收条全时序正确。
3. **折叠行展开指示符改 chevron 旋转**：原收起 `▸` / 展开 `▾` 两个 10px 浅灰小三角字形肉眼难辨（观感「展开收起同一个 icon」），改为 `❯` 收起朝右、展开旋转 90° 朝下，带 0.15s 过渡，三处折叠行（思考/工具合并行/已完成折叠条）统一。
4. **`/task/by-tab` 空手认领改回 200 `{taskId:null}`（原 404）**：认领空手是常态（页面加载/回前台每次探测），404 让 DevTools Network 常年飘红误导排障；面板凭 `taskId` 真值判定，200 空载荷与原 404 走同一分支，面板逻辑零改动。

## 版本 0.10.15 变更摘要（2026-12-16）📦 过渡版本（内容并入 0.10.16）

本版本号未对外发布，全部修复内容并入 0.10.16（见上）。

## 版本 0.10.14 变更摘要（2026-12-16）🛡️ 折叠行命令式开关 + 求索占位行

1. **折叠行命令式开关**：宿主页（GitLab 等重前端页面）在 document 级对 click 调 `preventDefault` 会吞掉 `<summary>` 的原生展开/收起——点「思考」「折叠条」只剩焦点框不切换。面板挂载时加捕获级 click 委托，凡点击落在面板内 `<details>` 的 summary 一律 `preventDefault` + 手动翻转 `open`，不再依赖浏览器默认行为。
2. **「深度求索中」占位行**：续聊提交成功但首个可见内容（思考/工具/回答）未到时，消息流显示原生风格灰蓝动态行「🤿 深度求索中，用时 N 秒 …」每秒原地刷新；任何可见渲染到达即让位，停止/失败由回合终态分支清除。填平「poll 已回复但页面空白」的模型首字延迟体感。
3. **续聊间距**：用户气泡顶部外边距 4px → 14px，续聊新气泡与上一回合回答拉开呼吸感。
4. **扩展设置页补 L0 档位**：此前 L0「纯 DSH」只在面板设置抽屉加了下拉项，扩展独立 options 页漏加（仅 L1-L5），补齐。
5. **测试补充**：断网恢复/刷新全量回放用例（28/29）；执行中切后台回前台对账实测通过。

## 版本 0.10.13 变更摘要（2026-12-16）🚀 SSE 推送通道整体删除 + 折叠条用时修正

三项收紧（面板与 relay 配套发版）：

1. **删除 SSE 推送通道（约 -450 行）**：`lib/apis/stream.js`（StreamHub）与面板全部 SSE 机制（连接/看门狗/退避重连/兜底切换）整体移除，`GET /stream`、`POST /stream/sub|unsub` 端点下线——poll 长轮询是唯一实时通道（0.10.x 起面板本就默认纯轮询，此变更把「保留但默认关闭」的通道彻底砍掉）。配套调整：
   - 「面板在线」判定回归 `/ask/poll` 心跳单一依据（原 hub 连接判定并集删除）；
   - MCP `task-offer` 实时推送随通道删除，面板改为回前台/聚焦对账时凭 `/task/by-tab` 认领跟随（零稳态请求）；`tabs/announce` 心跳改为挂载时探测一次——relay 对 MCP 关闭态回 204，面板识别后永久停报（稳态零请求）；
   - `data-transport` 面板属性保留读取但不再分流（恒纯轮询）。
2. **折叠条「用时」改 journal 事件时间差**：原实现收条时用 `Date.now() − sessionStorage 起点` 现算，切会话/刷新回放的折叠条全拿上一个直播回合的陈旧起点相减，出现所有回放折叠条显示同一错误时长（如「43 分 29 秒」）。改为回合首末 journal 事件 `time` 差（`user/message` 重置首末），回放/续聊/刷新全路径正确；`turnStartMs` 及其 sessionStorage 持久化删除。
3. **复制逻辑收敛**：用户气泡与回答操作条两处复制按钮的 clipboard API + execCommand 回退重复实现合并为共享 `copyText`（execCommand 回退保留——内网 http 非安全上下文唯一可用方案）。

## 版本 0.10.12 变更摘要（2026-12-16）🎨 折叠条还原 DSH 原生样式

1. **过程折叠条照 DSH web 原生样式重做**：工具行收敛为「图标 + 短语」（已搜索代码/执行了命令/已完成分析/已调用工具），相邻工具调用合并一行、行内可展开「运行命令 · 描述」明细（原始参数留 title 悬停可查）；思考块收成可展开的「思考」折叠行；tool/result 只渲染附件 chip（缩略图点开新窗口看原图），纯文本结果行不再展示。
2. **回答操作条去掉「用量(tok)」**：只保留复制 icon 与完成时刻（HH:MM）。
3. **面板底色改回纯白**：珍珠白渐变 → `#fff`。
4. **排队与切换竞态修复**：排队消息被吞（lastSent 顺序）、切会话队列泄漏/竞态（先清队列再停回合）。
5. **docs/api.md 对照 0.10.12 更新**；CHANGELOG.md 移入 docs/、build.mjs 移入 scripts/。

## 版本 0.10.11 变更摘要（2026-12-16）🐛 回答里的产物链接变纯文本

模型回答的产物引用是 md 链接（`文件本体仍在：[demo.pptx](<C:\Users\deren\demo.pptx>)`），DSH 渲染核心对非 http 链接只输出纯文本占位——面板里「demo.pptx」不可点。两项修复：

1. **面板**：`prewriteMdImages` 正则 `!` 改可选，图片与链接一遍统一改写（本地路径 → `/file` 绝对地址，http 外链保持原样）；渲染后改写产物链接统一 `target=_blank`（面板是独立文档，当前页跳转会替换掉整个面板）。
2. **relay `/file`**：扩展名白名单新增文档类（pptx/ppt/docx/doc/xlsx/xls/pdf/zip/csv/mp4/mp3）——产物链接点开即下载；非图片一律 `content-disposition: attachment`。源码/配置/数据类扩展仍不放，脱敏边界不松。

## 版本 0.10.10 变更摘要（2026-12-16）🐛 尖括号图片剥壳失效（0.10.9 面板修复自身的正则 bug）

`prewriteMdImages` 的捕获正则 `<?([^()\s]+)>?`：贪婪 `[^()\s]+` 把**右尖括号**吃进 src、`<?` 先吃掉左尖括号，导致 0.10.9 新加的剥壳检查（`/^<...>$/`）永远不命中——尾部 `>` 照旧被编码进 `p` 参数，`/file` 的附件库路径正则（`$` 钉死 hex 结尾）匹配失败 403，回答内联图仍显示斜体 alt 占位。量词改惰性 `+?`（`>?` 优先吃右尖括号，node 四形态验证 src 干净），剥壳改为无脑去首尾尖括号兜底。

## 版本 0.10.9 变更摘要（2026-12-16）🐛 回答内联缩略图 403（真环境必修）

模型回答里的内联缩略图是 DSH 附件库绝对路径（`C:\Users\deren\.dsh\attachments\v1\objects\<2hex>\<64hex>`，内容寻址 blob **无扩展名**）且用尖括号 md 形式 `![alt](<...>)`：

1. **`/file` 403「仅允许读取图片文件」**：扩展名白名单拦住无扩展名对象路径。现按路径形状识别 DSH 附件库对象（正则钉死无穿越空间），整读魔数嗅探只放行图片，不受工作区越界防护约束（不属于任何工作区）。
2. **面板尖括号路径编码污染**：`prewriteMdImages` 把 `<` `>` 一起编进 `p` 参数（`p=%3CC%3A...%3E`），服务端按原路径找不到文件。现剥掉尖括号再解析。

## 版本 0.10.8 变更摘要（2026-12-16）🐛 附件代理打不开图片（真环境必修）

1. **`/attachment` 400「非法 attachmentId」**：正则只认裸 64 位 hex（0.9.48 假设），而 0.10 单轨后 journal 原件的 attachmentId 是 `sha256:<hex>` 带前缀——面板点附件 chip 全部 400，缩略图永远打不开。现允许带前缀/裸 hex 两种，ref 按 journal 原样透传（DSH SDK 校验要带前缀原样，裸 hex 报 "Attachment reference is invalid"；存储对象文件名是剥前缀的纯 hex，`attachments/v1/objects/<前2位>/<hex>` 实测确认）。

## 版本 0.10.7 变更摘要（2026-12-16）📐 面板报错行与附件 chip 可读性

1. **工具报错行带工具名与完整原因**：面板此前只显示 error 对象的 code（如「工具出错： SANDBOX_INVALID_TEMP_ROOT」），看不出谁错、为什么。现在 tool/call 登记 callId→工具名，报错行标注归属工具（「工具出错（pwsh）：」）；原因优先取 tool/result content 首个 text 块的完整描述（DSH 把真正的原因写在 content，error 对象只有 name/code），剥掉 `Error:` 前缀取首行。
2. **多图 chip 按相邻 text 块命名**：office_render 等工具产出多图时 attachment 常无 name，4 张 chip 全叫「图片」分不清。现在按相邻 text 块的 `Page N: ...` 命名（chip 标「Page 1…4」），无 Page 信息时序号兜底（图片1/图片2…），attachment 自带 name 时仍优先。

## 版本 0.10.6 变更摘要（2026-12-16）📐 frames 一比一还原

1. **frames 帧与 DSH SSE 逐字段一比一**：帧 `seq` 改为 **DSH journal seq**（此前是 relay 本地自增 seq，journal seq 藏在 `js` 字段）——帧形状收敛为 SDK 信封原集 `{type, seq, time, data, ignorable?, surfaceOp?, sourceEventSeqs?}`，relay 私有字段零外露，`after` 续传游标与 DSH SSE 的 Last-Event-ID 同一 seq 空间；顶层 `seq` 即 journal 流位置。
2. **frames 只含 journal 原件**：relay 合成事件（「任务已提交/已停止」system/message、续聊回显 user/message、命令进度 tool/call|result——DSH 流里本不存在的内容）不进 frames 形态，保证帧流与 DSH SSE 事件集合一致；合成通知仍走完整快照（面板/扩展用）。
3. **挂起语义对齐 SSE**：frames 形态只认 journal 新帧唤醒（`cursor > after`）——chat 空闲/待答卡不再秒回空帧，防消费者空闲期热轮询；25s 超时兜底返回（可能为空数组，DSH SSE 空闲时同样不推）。

## 版本 0.10.4/0.10.5 变更摘要（2026-12-16）📐 poll 帧形态

1. **poll 新增 `frames=1`：poll 就是 stream 的分批读取**——项目因 SSE CORS 限制只能走长轮询（EventSource 带不了 Bearer 头也不能强制业务系统开放）。`GET /task/:id/poll?after=N&frames=1` 响应为 `{seq, events}`：`events[]` 每个元素就是 DSH SSE 流里的一个 JSON 帧，外层零元信息——回合状态由消费端从 `turn/start|end` 帧自行折叠（与 SDK 消费者同口径）。frames 形态免 `tab` 校验（外部消费者无标签页概念）；面板/扩展不传 frames 仍走完整快照（status/question/approval/command 是面板与执行器协议，本就不在流里）。0.10.5 为措辞校准（不称「模拟」），行为与 0.10.4 一致。

## 发布

正式版本发布在 GitHub Releases：<https://github.com/xianmua/dsh-browser-relay/releases>（含 relay tgz 与浏览器扩展 zip，网页直接下载）。

## 版本 0.10.3 变更摘要（2026-12-15）🐛 真实环境修复

1. **修 tool/result 同构对象结果整条不渲染（缩略图/文本全丢）**：面板 `renderEnvelope` 的 tool/result 分支只认 `nd.message` 为字符串的 relay 合成结果——真实 DSH journal 里它是对象（`{role:"tool", content:[...]}`），落入空分支被静默丢弃，后果：office_render/read_image 等工具产出的文本与图片附件块（pptx 缩略图）在面板全程不可见，只剩报错红行与最终文字回答（DSH 原生 UI 一切正常，对比悬殊）。修复：对象结果按同构信封消费——text 块走 proc md 管线，image/file 附件块复用统一 chip 渲染（图片点开新窗口看原图，文件走 /attachment 代理下载）；对象 error 展示优先 message/code/name 而非裸 JSON。mock E2E 的 tool/result 此前全是字符串形状，测不出该回归——mock-relay4 已补同构对象+附件块用例与断言。

## 版本 0.10.2 变更摘要（2026-12-15）🐛 真实环境修复 + 快照精简

1. **修插件激活失败（TDZ）**：`McpGateway` 构造被放在 `pushSys` 等合成便捷函数声明之前，`const` 暂时性死区在插件 apply 阶段抛 `ReferenceError: Cannot access 'pushSys' before initialization`，relay 激活失败（`1 entry did not activate`）。构造移至便捷函数声明之后。
2. **修 journal 事件全丢（会话扫描器只读变异）**：`watchSessionEvents` 扫描循环对 DSH journal 事件对象原地回填 `ev.js = task.cursor`——事件只读时每拍在首个事件上抛 TypeError 且被静默 catch 吞掉，游标卡死，后果：回答/turn/工具调用事件全不进 events、usage 恒 0、面板只见「任务已提交」无下文。改为浅拷贝回填（`{ ...ev, js }`），回放路径（reattach）同修；扫描异常不再静默（每任务留痕一次日志）。0.9.x 不踩坑是因旧代码不回填 js（`j:1` 另建包装对象）——0.10.0 单轨重构引入的回归，mock E2E 未能覆盖（mock 事件数组非只读）。
3. **修续聊 500（裸调 pushUserMsg）**：messageRoute 内 `pushUserMsg(...)` 漏 `env.` 前缀（模块内无此标识符），续聊必抛 `ReferenceError: pushUserMsg is not defined` 返回 500。改 `env.pushUserMsg(...)`。
4. **poll 快照再精简**：删 `type`（running/done 可由 status 推导）、`durationMs`（回合耗时由面板本地计时驱动）、`chat`（不变式：`status==="chat"` 当且仅当 `task.chat===true`，消费者从 status 推导）；`/task/by-tab` 认领响应同步删 `chat`。快照收敛为 10 字段：`taskId/sessionId/status/statusText/question/approval/usage/seq/events/command`。

## 版本 0.10.0 变更摘要（2026-12-15）⚠️ 破坏性重构

1. **poll/events 单轨化：删除 native 双轨与 legacy 行，events 即 DSH SSE 同构信封**：0.9.48 引入的 `native[]` 双轨（同内容 events+native 两份）与 0.8 时代的 legacy 行（`{text,user?}`/`{text,md?}`）全部删除。`task.events` / 快照 `events[]` / `history` 回放统一为 DSH SSE 同构信封数组 `{seq, type, time, data, js?, surfaceOp?, sourceEventSeqs?}`——type 与 DSH journal/SSE 100% 同一词汇表（NATIVE_TYPES 白名单 19+1 种），`after` 游标同一 seq 空间，外部消费者不再需要理解两套结构。旧 relay 与旧面板互不兼容（配套发版）。
2. **relay 合成事件借用 DSH 真实类型**：通知行 → `system/message`（`data.message.source.kind:"relay"`）；页面命令桥/MCP 工具调用进度 → `tool/call` + `tool/result` 信封配对（resultRoute 回传时补发 result）；续聊/提问回答/审批决定的用户回显 → `user/message`。删 pushEvent/pushFinalReply 及 7 处 journal 派生双发，relay 不再造私有 type。
3. **防双发窗口改旁路字段**：同文本防双发（DUP_SEND_MS=5000）原靠扫描 events 找最近用户消息，重构后改为 `task.lastUserEcho = {text, at}`（pushUserMsg 维护，cancelRoute 置空解除窗口），createTask/message 两处守卫语义不变。
4. **面板单轨消费**：pollLoop 与 replayEvents（taskGone 重挂/会话切换）共用同一 `renderEnvelope` 分发——`system/message` 灰行、`assistant/message` reasoning 进思考块/text 进回合交付缓冲、`tool/call|result` 过程行、`todo/write` 清单卡、`command/run|done` 横幅、`llm/retry*` 重试行、`deliverables/presented` 交付 chip、`surfaceOp replace` 压缩折叠——回放与 live 渲染路径完全一致，不再有任何 legacy 分支与 j:1 去重。
5. **文档与 API**：docs/api.md 改写 poll/stream/history 三处事件形状承诺；升版本 0.10.0（package.json + extension/manifest.json）。
6. 冒烟：`node --check` 与构建通过；本地 headless Chromium E2E 三套全绿——P1 双任务 14 断言（todo latest-wins/命令横幅/重试行/思考块/压缩 replace 折叠）、pptx 图片案例（tool/call+assistant/message 信封驱动，中间图片回答真实加载、echo 行降级过程 md 管线）、审批流程（允许/拒绝/防二次弹卡，mock 事件全部同构信封化）。

## 版本 0.9.49 变更摘要（2026-12-15）

1. **native 白名单扩容（P1，还原 todo/命令/重试/压缩）**：透传白名单新增 11 种 DSH 会话事件——`todo/write`（待办清单快照）、`plan/mode`、`session/title`、`approval/asked|decided|policy`（审批走快照通道，native 仅留档）、`command/run|done`（命令横幅）、`llm/retry|retry-started`（重试提示）、`image/offload`（改写标记）。
2. **信封补 `surfaceOp`/`sourceEventSeqs`/`js`**：compaction 摘要落在紧随其后的 `user/message` 的 `surfaceOp:{op:'replace',startSeq,endSeq}` 上（DSH journal seq 空间）——relay 原样透传这两个扩展字段，并在采集点回填 `js`（DSH journal seq）进每条 native 信封；面板折叠映射必须用 js（journal seq 与 relay 本地 seq 不是同一空间）。live 扫描与历史回放两条采集路径均回填。
3. **面板新 type 渲染**：`todo/write` → 清单卡（latest-wins 新卡直接覆盖旧卡，完成数进标题）；`command/run` → 命令横幅行、`command/done` 按 commandId 原地更新结果；`llm/retry*` → 灰色提示行；`session/title`/`image/offload`/`plan/mode`/`approval/*` 不渲染（元数据或已有通道）。
4. **压缩 replace 折叠**：面板维护 journal seq→已渲染元素登记（jsEls），收到 `surfaceOp:{op:'replace'}` 时删除区间内元素并插入「此前历史已压缩」标记——不实现此折叠，压缩后历史会重复。被替换区间内的回合回答元素（缓冲交付时按其 journal seq 登记）一并折叠，与 DSH 官方压缩语义一致。
5. 冒烟：`node --check` 与构建通过；headless Chromium E2E（mock relay 双任务场景 17 项断言全过）——todo 卡 latest-wins、命令横幅 run+done 合并、llm 重试提示行、思考块渲染、回合回答交付、压缩标记出现、区间内元素（工具行/结果/思考/回答）折叠移除、区间外（用户气泡/回答/摘要气泡）保留（截图 p1-native-render.png）。

## 版本 0.9.48 变更摘要（2026-12-15）

1. **poll 快照新增 `native[]` 原生事件双轨透传**：relay 把 DSH 会话 journal 里的白名单事件（`user/message`、`assistant/message`、`tool/call`、`tool/result`、`deliverables/presented`、`turn/start|end`、`step/start|end`）按与 DSH 官方 SSE 完全同构的信封 `{type,seq,time,data}` 原样塞进快照新字段 `native`——不做有损压缩，arguments 原始 JSON、content 块数组（reasoning/思考块、结构化附件 attachmentId 引用）、工具 meta 全保留。seq 与 events 共用同一自增计数：poll 的 `after` 游标对两个数组语义统一。旧 events 管线照常生成（外部 API 消费者零感知），传输层不动：仍是纯长轮询 + SSE 推送快照。live 扫描（watchSessionEvents）、历史回放（reattachSession）、面板首条提示与续聊消息全部接入；DSH 内部注入/包裹体噪音（INTERNAL_USER_NOISE、relay 提示词壳、ownRequestIds 本地回显、user-question-reply）同步剔除，回放剥壳还原的原文同步进 native（data 覆写）。
2. **journal 派生 legacy 行加 `j:1` 标记防双份渲染**：会话事件既进 native 又进 legacy（执行行/DSH 侧气泡/answer md），relay 给这些 legacy 行打 `j:1` 标记；面板 pollLoop 把 `native[]` 与 `events[]` 合并按 seq 归并排序单循环分发——native 可用时跳过 j:1 行（同内容已有无损原件），relay 合成行（notice/流式思考行/提问文本）照旧渲染；旧 relay 无 native 字段时行为与 0.9.47 完全一致（旧面板忽略新字段零感知）。
3. **面板 native 渲染管线（极大还原 DSH 页面内容）**：`user/message` → 用户气泡（正文 + 结构化附件图形化为链接 chip）；`assistant/message` → reasoning 块进「思考」折叠块、text 块走回合交付缓冲（与 legacy md 同语义，终态定格最终回复）；`tool/call` → 「执行：工具名 参数」过程行；`tool/result` → 错误红字 / 消息走 proc md 管线（工具产出的内联图片如 pptx 预览图真实渲染）；`deliverables/presented` → 交付文件 chip 行；turn/step 边界由快照 statusText/durationMs 驱动不重复渲染。
4. **新增 GET /attachment 附件字节代理**：native 结构化附件是 attachmentId 引用（非路径非 URL），新端点按事件原件携带的 ref 元数据（mediaType/bytes/宽高/文件名，query 透传拼回完整 ref）经 DSH `ctx.attachments.readImage/readFileStream` 读字节流式返回；图片内联渲染（CSP sandbox 防 SVG XSS）、文件带文件名下载；鉴权与 /file 同款（query token 优先，回退 Bearer）。
5. 冒烟：`node --check` 与双产物构建通过；headless Chromium E2E——mock relay 下发 native+legacy 双轨快照，断言 native 气泡（含 🖼 附件 chip）、思考折叠块（reasoning 块）、`执行：office_render` 单份、tool/result 内联图片经 /file 真实加载、最终回复 md 单份（j:1 legacy 去重生效）、📦 交付 chip、🖼 附件 chip 点击经 /attachment 代理取图，全部通过（截图 native-render.png）。

## 版本 0.9.47 变更摘要（2026-12-15）

1. **修复「DSH 有图而面板无图」——pptx 等内联图片在面板不展示**：DSH 回合中间的图片回答（如 pptx 预览图 markdown `![第 N 页](<C:\...\slideN.png>)`）被 turnAnswer 缓冲逻辑顶掉丢弃，面板只剩过程行里的 raw 文本。改为：被顶掉的中间 answer 若含内联图片 markdown（含 DSH 的 `[描述]<路径.图片后缀>` 形式），先落为过程步骤走 md 渲染管线（`addStep(…, "proc")`，本地路径经 prewriteMdImages/rewriteLocalImgs 转 `/file` 代理真实出图），过程行保持可折叠；过程行阶段的图片 markdown 也以 md 渲染而非 raw 文本打印。
2. **修复折叠条内图片不加载**：md 渲染核心输出的 `<img>` 默认 `loading=lazy`，回合终态 collapseProcess 把过程行收进收起态折叠条后视口判定永不满足，图片一直停在 pending（complete=false）。收条与展开（details toggle）时对未完成图片改为 `loading=eager` 并重触发一次加载（DOM 移动打断的加载中断后浏览器不会重发）。
3. **修复审批卡「选完又弹」**：同一审批（toolName+reason+callId）应答成功后记入 answeredApprovals（容量 50 LRU），事件重放/快照回放时不再重复弹卡；resetTask 时清空。
4. 冒烟：`node --check` 与双产物构建通过；Windows Edge 159 真实加载扩展 E2E——mock relay 复现 pptx 图片会话事件序列，断言中间图片回答渲染 `<img>` 且经 `/file` 真实加载、`回复：`echo 行保持纯文本、图片步骤归入执行过程折叠条、最终回答 md 正常渲染。

## 版本 0.9.46 变更摘要（2026-12-15）

1. **命令结果回传补网络重试**：面板把 `browser_*` 执行结果 POST /task/result 的 catch 原先吞掉一切失败（注释只考虑了 404/410 竞态），断网瞬间回传的结果会静默丢失，只能等 relay 重投/agent 命令超时兜底（0.9.45 断网续聊实测 browser_get_state 两次 120s 超时降级）。改为：404/410/「已作废/任务不存在」仍静默丢弃；网络类失败按 1s/2s 退避短暂重试 2 次，耗尽仍失败交给 relay 的 pending 命令重投 + cmdCache 去重兜底（至少一次语义），回传失败不阻塞轮询循环。
2. **唤醒对账瘦身（聚焦零多余请求）**：wakeReconcile 原先每次聚焦/回前台都补发一次 MCP 心跳 POST /tabs/announce。改为陈旧度门槛——距上次心跳 >45s（睡眠冻结 interval、relay 60s TTL 已险）才补报，日常聚焦零额外请求；SSE 健康时 streamEnsure 本就短路零请求，循环存活时也无 poll 请求——重新聚焦仅「循环已死」时才发一次增量 poll 续接会话。
3. 冒烟：`node --check` 与双产物构建通过。

## 版本 0.9.45 变更摘要（2026-12-15）

1. **修复「熄屏/睡眠回来面板不动了」**：睡眠期间网络断开，醒来后标签页往往仍是可见态——visibilitychange 不触发，只有 focus/online 事件，此前无人重拉会话，长轮询循环被断连降级杀掉后面板就卡死不动。原 visibilitychange 可见分支抽成 `wakeReconcile` 唤醒对账，统一挂 visibilitychange（回前台）+ window focus（焦点回归）+ online（网络恢复）三个信号：立即重连 SSE（poll 钉死模式入口短路）、补 MCP 心跳、循环已死则凭断点重入 pollLoop 增量续接会话。3s 防抖与 liveLoopTask 存活判定沿用 0.9.42/0.9.44 口径不变。
2. 冒烟：`node --check` 与双产物构建通过，构建产物已含 focus/online 监听。

## 版本 0.9.44 变更摘要（2026-12-11）

1. **空闲对账改轻量**：回前台对账不再 loadSession 全量拉 history，改重入标准 pollLoop（after=lastSeq 纯增量）——无新事件 25s 空拍后照「done 即停拍」归零；web 侧续聊增量渲染；web 侧回合在跑则循环持续接管（browser 命令照常回本面板执行，history 回放接不住的盲区一并补上）。pollLoop 加 reconSid 对账参数：404（任务被懒清理）静默转 history 重挂，非对账路径 taskGone 提示不变。3s 防抖保留。
2. 冒烟：stream-hub 15/15、dup-guard 11/11、poll-cursor 14/14 回归通过；`node --check` 与双产物构建通过。

## 版本 0.9.43 变更摘要（2026-12-11）

1. **思考块实时入流**（应用户要求）：废除思考的离线归档管线，思考块与执行过程行按到达顺序一列混排、执行中实时可见（每段思考是可展开的「思考」折叠行）；done 后统一按时间序收进「执行过程（N 步）」折叠条。procArchive 离线归档机制删除。
2. 冒烟：stream-hub 15/15、dup-guard 11/11、poll-cursor 14/14 回归通过；`node --check` 与双产物构建通过。

## 版本 0.9.42 变更摘要（2026-12-11）

1. **修复「切走页面再回来，执行中的任务自己停了」**：visibilitychange 对账用 `!snapWaiters.has(t)` 判断「轮询循环已死」，但兜底轮询模式下 snapWaiters 恒空（只有 SSE 等待者才注册）→ 每次回前台都误判 → loadSession → stopRunningTurn 把执行中回合停掉。新增 `liveLoopTask` 真实存活标记（pollLoop 进出维护，代际防同任务重入竞态），对账改为 `t !== liveLoopTask && !snapWaiters.has(t)` 才触发。SSE 模式行为不变。
2. 冒烟：stream-hub 15/15、dup-guard 11/11、poll-cursor 14/14 回归通过；`node --check` 与双产物构建通过。

## 版本 0.9.41 变更摘要（2026-12-11）

1. **执行中过程实时逐条展开**（替代 0.7.x 起的「单行灰字原地刷新」）：progress 过程行随到随显示在消息流里，执行期间就能看到 agent 每一步在干什么；回合结束仍由 collapseProcess 统一收进「执行过程（N 步）」折叠条（默认收起）。思考块保持离线归档（结束随折叠条出现）。liveProcRow 动态行机制删除，回放/续聊口径不变。
2. 冒烟：stream-hub 15/15、dup-guard 11/11、poll-cursor 14/14 回归通过；`node --check` 与双产物构建通过。

## 版本 0.9.40 变更摘要（2026-12-11）

1. **回合交付唯一化：执行中不渲染回答，done 时只展示最后一条 answer**：`type:"answer"` 事件不再随到随显示——执行中仅缓冲（页面只见灰色动态行与折叠面板），回合终态（已完成/已停止/已失败/对话中）时把**最后一条** answer 事件文本作为本回合最终回复渲染，过程折叠条（默认收起）置于其上。中间态回答（如「已核对页面…」与官方总结并存）只保留最后一条，不再重复出气泡。回放（重挂/切会话）同口径（新 helper `replayEvents`），live 轮询与回放渲染语义一致。
2. 冒烟：stream-hub 15/15、dup-guard 11/11、poll-cursor 14/14 回归通过；`node --check` 与双产物构建通过。

## 版本 0.9.39 变更摘要（2026-12-11）

1. **恢复过程折叠条且 done 时默认收起**（替代 0.9.36 的平铺）：`type:"progress"` 的过程行不再与答案混排——执行中仍是单条灰色动态行（procArchive 离线归档），结果落地/回合结束时归档灌入「执行过程（N 步）」折叠条，**不设 open，默认关闭**，点开才见过程；最终回复独立在折叠条下方。多轮回放/续聊每回合各一条折叠条，收尾行归并进本回合折叠条。
2. 冒烟：stream-hub 15/15、dup-guard 11/11、poll-cursor 14/14 回归通过；`node --check` 与双产物构建通过。

## 版本 0.9.38 变更摘要（2026-12-11）

1. **修复提问卡「答完重弹一下又自动关闭」**：根因是在途长轮询竞态——提问挂起期间那条 25s 挂起拍的响应仍带着 question，答案提交完成后才回到面板；而 hideQuestion 会清空幂等游标 qCallId，旧快照据此绕过守卫把卡重新渲染一遍，下一拍 question:null 又把卡收走。现回答成功即把 callId 记入 answeredQs，showQuestion 对已答 callId 直接跳过。relay 侧零改动。
2. 冒烟：stream-hub 15/15、dup-guard 11/11、poll-cursor 14/14 回归通过；`node --check` 与双产物构建通过。

## 版本 0.9.37 变更摘要（2026-12-11）

1. **移除「自动复核」**：写类任务宣布完成后不再自动追加「（自动复核）请立即 browser_get_state 核对…」追问回合（此前每任务最多 1 次，答案落地后还会再冒一条核对总结）。relay 侧 `reviewEligible`/`startBackgroundReview` 两函数及其在首回合/续聊/圈定兜底/静默兜底/权威收敛五条收尾路径的交接分支全删，连带清理 `inReview` 状态守卫（页面命令放行、回合复活判定、DSH 侧拉回、turn/start·turn/end 同步）与 `hadWriteTool`/`recheckUsed`/`lastToolName` 跟踪字段。回合结束即收敛，不再有第二轮。
2. 冒烟：stream-hub 15/15、dup-guard 11/11、poll-cursor 14/14 回归通过；`node --check` 与双产物构建通过。

## 版本 0.9.36 变更摘要（2026-12-11）

1. **取消「自动复合」折叠条动作**：回合结束/结果落地时不再把过程步骤装进「执行过程（N 步）」折叠条（0.9.26 曾改为默认展开，本次按用户要求彻底去掉该动作），过程行直接平铺回消息流原位——紧跟本轮用户气泡之后、最终回复之前，相对顺序不变。执行中仍是单条灰色动态行原地刷新（procArchive 离线归档机制保留），结束后归档平铺可见。relay 侧零改动。
2. 冒烟：stream-hub 15/15、dup-guard 11/11、poll-cursor 14/14 回归通过；`node --check` 与双产物构建通过。

## 版本 0.9.35 变更摘要（2026-12-11）

1. **修复刷新后回前台 `/task/:id/history` 必爆红**：面板可见性对账（visibilitychange）把内存里的 `activeSessionId` 直接传给 history——刷新后它是空串，被服务端「taskId 必须 sessionId 匹配」守卫判 404（即 Network 里每切回标签页必现的红条），还会顺带误触会话列表自清、向登记簿 POST 一笔空 del。现先从会话列表反查 sessionId，查不到（新会话未入列表）直接跳过对账，由首拍 poll/taskGone 管线接管。relay 侧零改动。
2. 冒烟：stream-hub 15/15、dup-guard 11/11、poll-cursor 14/14 回归通过；`node --check` 与双产物构建通过。

## 版本 0.9.34 变更摘要（2026-12-11）

1. **快照瘦身：砍 `answer` 与 `tokens`**：两者均为冗余——`answer` 与 events 末条 `type:"answer"` 事件全文重复（done 转换拍及后续重 poll 会带两份），`tokens` 与 `usage.total` 纯重复。保留 `usage`（input/output/total 全量，面板操作条在用）与 `events`（消费者按 `type:"answer"` 取末条即得最终回复）。词表对齐（事件 `type: progress/answer/user/notice`、顶层 `type: progress/done`、`sessionId`/`durationMs`）不受影响。
2. 冒烟：stream-hub 15/15、dup-guard 11/11、poll-cursor 14/14 回归通过；`node --check` 与双产物构建通过。

## 版本 0.9.33 变更摘要（2026-12-11）

1. **poll 结构对齐 DSH stream 帧 schema**：事件词表与顶层字段向流式 JSON 看齐，relay 扩展属性叠加其上——①事件 `kind` 更名 `type`，取值 `step`→`progress`（与流过程帧同义），全表 `progress/answer/user/notice`；②顶层补 `answer`（done 态最终回复全文，与流 `{type:"done", answer}` 同语义；running 态为 null，流式过程经 events 的 answer 事件增量可见）与 `tokens`（总 token 数字，与流 `tokens` 同形，同源 `usage.total`）。现在的对应关系：流 `progress` 帧 ↔ 事件 `type:"progress"`；流 `delta` 累积 ↔ 事件 `type:"answer"`；流 `{type:"done", sessionId, answer, tokens, durationMs}` ↔ 顶层 `type:"done" + sessionId/answer/tokens/durationMs`。relay 必要扩展保留：`taskId/status/statusText/chat/usage/question/approval/command/seq/events`。面板零改动（渲染走 `user`/`md` 布尔位）。
2. 冒烟：stream-hub 15/15、dup-guard 11/11、poll-cursor 14/14 回归通过；`node --check` 与双产物构建通过。

## 版本 0.9.32 变更摘要（2026-12-11）

1. **快照补回合统计：`durationMs` + `sessionId`（对齐 DSH 流 done 帧语义）**：poll 快照此前缺回合耗时与会话标识，现补齐——`durationMs`：running 态实时拉长（`turnStartAt` 起算），turn/end 时定格存 `lastTurnMs`，done 态返回定格值（与 DSH 流 `{type:"done", durationMs}` 同语义；面板自己续聊在提交即起算，兜住 turn/start 事件落地前的空窗）；`sessionId`：外部消费者历史重挂/定位会话用。**tokens 无需新增**——`usage:{input,output,total}` 一直都在（DSH done 帧的 `tokens` 即 `usage.total`）；`answer` 全文不重复携带——events 里已有同一条（`kind:"answer"`），再带一份只会放大 poll 载荷。poll 本为增量设计：仅首拍全量（回放需要），此后每拍只带 `after` 游标后的新事件，稳态 `events:[]`。
2. 冒烟：stream-hub 15/15、dup-guard 11/11、poll-cursor 14/14 回归通过；`node --check` 与双产物构建通过。

## 版本 0.9.31 变更摘要（2026-12-11）

1. **砍孤儿卡托管：`/ask/poll` 常驻连接归零**：面板只服务自己发起的会话（玉柴决策：不存在「去 DSH web 侧自发会话」的使用方式），孤儿提问/审批卡随砍——relay 两处接管分支（`question`/`approval/request` 的无绑定会话路径）改为一律 `next()` 放行官方 UI，DSH 原生体验零改动；面板侧兜底循环（`/ask/poll` 挂起轮询）整体移除。兜底模式稳态连接降至理论下限：**执行中 1 条任务挂起拍，空闲 0 条**。`/ask/*` 端点与托管池保留（恒返回空快照）仅为外部 API 兼容；绑定任务的提问/审批卡不受影响（走 `/task/:id/poll` 快照字段，其 `askOnline` 在线判定不变——执行中拍经 `pollRoute` 刷心跳）。
2. 冒烟：stream-hub 15/15、dup-guard 11/11、poll-cursor 14/14 回归通过；`node --check` 与双产物构建通过。

## 版本 0.9.30 变更摘要（2026-12-11）

1. **兜底模式「done 即停拍」：回合结束后任务 poll 归零**：0.9.27 修正后空闲任务仍 10 分钟驻泊一拍（保活用），现按「type=done 就不该再 poll」彻底停拍——快照到 done 即退出任务轮询循环，**空闲期任务快照零请求**。职责承接：①面板自己续聊→发送路径「无等待者重拉 pollLoop」即刻恢复轮询；②DSH web 侧续聊→回前台 visibilitychange 对账 loadSession 兜住（可见空闲期不同步，知情取舍）；③任务 30 分钟懒清理后 404→发送路径 history 重挂自愈。停拍时把任务从 followTasks 除名，`/ask/poll` 兜底循环 5s 内恢复挂起拍——askSeen 在线心跳不断，空闲期孤儿提问/审批卡照常进面板（驻泊时代的放行代价一并消除）。执行中（type=progress）行为不变：25s 挂起长轮询、新事件秒级返回。SSE 模式空闲本就零流量，不受影响。
2. 冒烟：stream-hub 15/15、dup-guard 11/11、poll-cursor 14/14 回归通过；`node --check` 与双产物构建通过。

## 版本 0.9.29 变更摘要（2026-12-11）

1. **poll 响应加 `type` 字段：对齐 DSH 流式语义（progress/done）**：外部消费者判回合态此前需理解 `status` 枚举（running/chat/error），现 poll 响应顶层携带 `type`——`"progress"`（回合进行中）/ `"done"`（回合已结束），与 DSH 流的 `{type:"done"}` 语义一致。仅 poll 响应携带：SSE 帧的 `type` 固定 `"snapshot"`（面板协议，帧封装展开顺序决定快照体不能带同名字段），面板 `pollSnapshot` 消费侧本就自行覆盖回 `"snapshot"`，双通道互不影响。事件级类型见 0.9.28 的 `kind`。
2. 冒烟：stream-hub 15/15、dup-guard 11/11、poll-cursor 14/14 回归通过；`node --check` 与双产物构建通过。

## 版本 0.9.28 变更摘要（2026-12-11）

1. **事件加 `kind` 类型标签：step/answer/user/notice**：外部 API 消费者（不走面板）此前只能靠 `user`/`md` 布尔位与文本前缀猜事件类型，现每条事件显式携带 `kind`——`pushEvent` 按既有布尔位自动派生（user→`user`、md→`answer`、其余 `step`），系统提示类调用点（已停止/已提交/回合异常/任务失败/DSH 侧新回合跟随/复核转后台/MCP 任务创建等 13 处）显式标 `notice`。纯增量元数据：面板渲染仍走 `user`/`md` 位，渲染行为零变化；历史回放经同一管线自动派生，新旧事件标签一致。
2. 冒烟：stream-hub 15/15、dup-guard 11/11、poll-cursor 14/14 回归通过；`node --check` 与双产物构建通过。

## 版本 0.9.27 变更摘要（2026-12-11）

1. **修复兜底驻泊时机错误：执行中反而不 poll、结束后反而在 poll（「续聊收不到回复」的第二个根因）**：0.9.25 的空闲驻泊误写成 chat 分支无条件生效——回合 running 期间首拍快照带回后循环即睡 10 分钟，整回合不再发 poll，DSH 侧已生成的回复面板全部收不到；而回合结束后驻泊拍仍每 10 分钟一发。表现与需求恰好相反（玉柴实测：发消息后面板停在首拍，DSH web 已出完整回答）。现修正为仅**空闲态**（`status !== "running"`）驻泊：running 期间保持挂起长轮询（25s 挂住、新事件服务端立即唤醒返回，毫秒~秒级），空闲才驻泊 10 分钟拍一拍（lastPoll 保活防 30 分钟懒清理 + DSH web 侧续聊懒同步；面板自己续聊走重拉 pollLoop 既有路径，无需等驻泊醒）。
2. 冒烟：stream-hub 15/15、dup-guard 11/11、poll-cursor 14/14 回归通过；`node --check` 与双产物构建通过。

## 版本 0.9.26 变更摘要（2026-12-11）

1. **默认禁用 SSE：不再发任何 `/stream` 探测请求**：玉柴网关下 SSE 实测不可用（`/stream` 直接拒连红），继续探测只会在网络面板刷红、徒增「是不是在搞事」的观感。现 `transport` 配置默认归一化为纯轮询（启动、初始挂载、visibility 变化、兜底期间低频探测均**从不发起 SSE 请求**，探测定时器不启动）；仅显式 `data-transport="sse"` 或 `"auto"` 才启用实时通道。原 `"poll"` 钉死值继续兼容（等价于默认）。
2. **修复续聊后面板收不到回复（兜底永不启动的根因）**：网关对 `/stream` 是**直接拒连**而非挂起时，`streamEnsure` 走的是「清看门狗 → scheduleReconnect」分支，`sseBlocked` 永不置位、`startPollFallback` 永不启动，续聊唤醒的快照请求在 `snapWaiters` 上永久空等——面板表现即「发出去、收不回」。现引入 `readySeenAt` 跟踪 + 连续 2 拍无 ready 帧计数：失败达阈值即调 `enterPollFallback()`（置兜底态、唤醒等待者、启动长轮询、状态栏提示「实时通道不可用，已切换轮询模式」），拒连/半死连接/缓冲三种网关形态全部收敛到兜底。
3. **折叠条默认展开（「不要自动复合」）**：回合结束把离线归档灌入折叠条时显式 `det.open = true`——过程归档时序不变，仅默认展开呈现，用户仍可手动收起。
4. 冒烟：stream-hub 15/15、dup-guard 11/11、poll-cursor 14/14 回归通过；`node --check` 与双产物构建通过。

## 版本 0.9.25 变更摘要（2026-12-11）

1. **兜底长轮询空闲驻泊：对话空闲态不再无限轮询**：玉柴反馈「已完成（chat 态）就不要 poll 了」。兜底模式下任务对话空闲拍原为 25s 一拍无限守（2.4 条/分钟永不停止），现驻泊 10 分钟拍一拍：①`lastPoll` 保活防 30 分钟懒清理（任务被清后续聊/历史会 404）②DSH web 侧续聊的懒同步。面板自己发续聊走「无等待者重拉 pollLoop」既有路径（新循环 ++pollGen 令旧驻泊失效自灭），无需显式唤醒。SSE 模式空闲本就零流量，不走此分支。
2. **ask 心跳静默 + 任务轮询代刷心跳**：有跟随任务时 `/ask/poll` 循环静默（每 5s 查一次跟随表、不发请求）——任务长轮询拍经 `pollRoute` 顺带刷新 `askSeen` 面板在线心跳（`respond()` 一行），孤儿卡在线判定共用；无跟随任务才恢复挂起拍。效果：任务活跃/挂卡期间网络面板从 2 条 pending 流降至 1 条；驻泊窗口（10 分钟）内 DSH 自发会话的孤儿卡可能因面板「离线」放行官方 UI（绑定任务的提问/审批卡不受影响，其挂住拍每 25s 刷心跳）。
3. 冒烟：stream-hub 15/15、dup-guard 11/11、poll-cursor 14/14 回归通过；`node --check` 与双产物构建通过。

## 版本 0.9.24 变更摘要（2026-12-11）

1. **长轮询卡游标：挂卡稳态降到 25s 一拍（理论下限）**：0.9.23 用客户端节流把挂卡期请求压到约 12 条/分钟/循环，但根因在服务端秒回条件——`/task/:id/poll` 只要有活跃提问/审批卡就立即返回，卡持续存在期间每拍都秒回。现引入卡游标：面板随请求携带 `seenQ`（已见提问卡 callId）/ `seenA`（已见审批卡 id），服务端仅当「卡新增或变化」才秒回，「面板已见的持续卡」与无卡同拍挂满 25s（卡被答/撤时各增删处的 wakePoll 唤醒不变，毫秒级感知）。审批卡补稳定 `id` 字段（官方 callId 或生成值），随快照透传。不传游标的旧外部消费者行为零变化；0.9.23 的秒回节流保留作双保险。效果：挂卡稳态 12 条/分钟 → **2.4 条/分钟**（与无卡空闲相同），事件实时性不变。
2. 冒烟：stream-hub 15/15、dup-guard 11/11 回归通过；`node --check` 与双产物构建通过。

## 版本 0.9.23 变更摘要（2026-12-11）

1. **长轮询兜底秒回节流：修复挂卡期请求风暴**：玉柴 QAS 实测，任务存在活跃提问/审批（或待处理态）时 `/task/:id/poll` 按设计立即返回而不挂住，而兜底循环「成功即重挂」，两个立即叠加成请求风暴（挂卡期间 70s 213 条）。现任务快照与孤儿卡两条循环均加秒回节流：凡服务端 <2s 秒回（没挂住），内容有变隔 1s 再挂（新事件尽快进消费路径）、内容没变隔 5s 再挂（活跃卡持续挂着的稳态）；服务端正常挂住 25s 的拍零开销不受影响。效果：挂卡稳态从约 3 条/秒降至约 12 条/分钟/循环，事件实时性不变（真变化仍毫秒级返回，仅重挂间隔受节流）。
2. 冒烟：stream-hub 15/15、dup-guard 11/11 回归通过；`node --check` 与双产物构建通过。

## 版本 0.9.22 变更摘要（2026-12-11）

1. **ask 轮询挂起式：网络面板稳态仅 2 条 pending**：0.9.21 长轮询兜底模式下，任务快照已走挂起式 `GET /task/:id/poll`，但孤儿提问/审批卡仍是每 3s 一次的间隔轮询 `GET /ask/poll`（每分钟约 20 条请求刷屏网络面板）。现 relay 侧改回挂起式（仿 `/task/:id/poll` 的 waiter/唤醒模式）：有可展示的孤儿卡立即返回、没有则挂起等唤醒，最长 25s 空手返回，响应形状与鉴权零变化；面板侧 3s 间隔心跳改为「返回即渲染、立刻重挂下一发」的挂起循环（成功无延时，失败退避 2s，鉴权/404 停循环，世代守卫防残留）。唤醒源收口在 `holdForPanel` 的入池/出池两处（新卡、答/撤/超时/中止/离线放行全覆盖），新卡毫秒级送达。配套：挂起期间 relay 每秒自行续 `askSeen` 心跳（面板无需另发，防挂起后半程被 2s 离线扫描误判放走孤儿卡），`ASK_ONLINE_MS` 12s → 30s（≥ 挂起时长 + 余量）；`stopPollFallback` 时主动 abort 在途挂起请求，立刻释放同域连接。0.8.19 曾因同域连接配额改短轮询——现任务快照兜底已同样挂起，边际只多这一条，且该模式属兜底/显式钉死知情启用。
2. **`data-transport="poll"` 接入属性：钉死轮询模式**：网关缓冲 SSE 且无网关配置权限的部署，在 script 标签加 `data-transport="poll"` 即彻底禁用 SSE 通道——启动直接进兜底态（任务快照走 `/task/:id/poll`、孤儿卡走挂起式 `/ask/poll`），`streamEnsure` 入口短路，初始挂载/visibility 变化/兜底期间低频探测**从不发起任何 SSE 请求**，探测定时器不启动；状态栏提示一次「轮询模式（实时通道已禁用）」。仅识别 `"poll"`，其他值忽略走自动探测（ready 看守判定）；不带该属性时 SSE 正常路径行为零改动。
3. 冒烟：stream-hub 15/15、dup-guard 11/11 回归通过；`node --check` 与双产物构建（panel/dsh-assistant.min.js、extension/content/loader.js）通过。

## 版本 0.9.21 变更摘要（2026-12-11）

1. **SSE ready 看守 + 自动回退 HTTP 长轮询（坏网关零配置可用，玉柴 QAS 场景）**：部分业务网关会缓冲流式响应——`/stream` 连接挂着但一个字节都不吐，ready 帧到不了面板，clientId 拿不到、`/stream/sub` 全 404、推送全瘫，而用户通常没有网关配置权限。现面板发起 SSE 连接后启动 **8 秒 ready 看守**，超时未见 ready 帧即掐掉该流并自动回退既有长轮询端点：任务快照改走 `GET /task/:id/poll`（响应即快照本体，与 SSE snapshot 帧同形，补 `type` 后接进原消费路径，秒级延迟）；孤儿提问/审批卡每 3s 轮 `GET /ask/poll`（兼作 relay 侧「面板在线」心跳，必须持续跑）。ready 在后续探测连接上正常到达即自动恢复实时推送并停掉兜底（世代号防旧心跳残留）。配套两处：① **帧级看门狗**——SSE 建立后连续 45s 无任何帧（relay 心跳 15s 一帧）即掐线重连，防网关半死连接；② relay `askOnline` 判定改为 **hub 在线或 `/ask/poll` 心跳新鲜二者取或**——长轮询模式下没有 SSE 连接，仅凭 hub 判定会在 2s 内把提问卡/审批卡放走官方 UI。原 60s 断连降级语义保留不动（兜底模式下不启用，防误杀正常工作的轮询监听）；SSE 正常路径行为零改动。
2. 冒烟：stream-hub 15/15、dup-guard 11/11 回归通过；`node --check` 与双产物构建（panel/dsh-assistant.min.js、extension/content/loader.js）通过。

## 版本 0.9.20 变更摘要（2026-12-11）

1. **CORS 补强：`ACAO: *` 改为按请求回显 Origin（方式二跨域接入适配）**：存在页面与代理不同域且改不了的部署（业务页面与网关分属两域），`*` 的两个硬伤——① 不能随凭证（`credentials:include` 的请求被浏览器直接拒绝，网关若要求业务 cookie 随行即全挂）；② 部分严格网关/WAF 预检校验不认 `*`。现 server 入口统一按 Origin 回显（无 Origin 的 curl/外部 API 消费者回退 `*`）+ `allow-credentials: true` + `vary: origin`（防代理缓存串源）；实现上把 `allow-origin` 从静态 `CORS_HEADERS` 摘出收口到 `createServer` 入口一处 `setHeader`，与各路由 writeHead 头自动合并，覆盖 JSON/SSE/文件/图片/MCP 全部端点及 401/429/500 错误响应，后续新增路由不可能漏带。relay 鉴权是 Bearer token（方式二由代理注入），不依赖 cookie，回显任意 Origin 无越权面。wizard 静态资源保留 `*`（script 标签加载不带凭证，无需回显）。
2. 冒烟：setHeader/writeHead 合并语义实测（回显 Origin、无 Origin 回退 `*`、路由头共存）；stream-hub 15/15 回归通过。

## 版本 0.9.19 变更摘要（2026-12-11）

1. **修复提问卡/审批卡有时不弹出（120s 固定超时撤卡）**：绑定任务的 `ask_user_question`/越权审批接管器原设 120s 固定超时——用户读长报告等场景超时未答即撤卡放行官方 UI；而撤卡后 agent 阻塞在提问上、事件流静止，投影兜底扫描不再触发，面板**永久丢卡**，agent 之后按空结果自行继续（表现即日志里有「执行：ask_user_question」却始终不弹卡，且可能连环重问）。现绑定任务卡改为**面板在线一直持卡等回答/审批，不设上限；面板离线（关页/断连 2s 内）才撤卡放行官方兜底**，对齐孤儿卡 `ensureAskSweep` 语义；孤儿卡（DSH 自发会话）保持 120s 不变。伴生的「120s 边界提交回答撞 409 callId 已过期 → agent 收不到答案重问」竞态随超时移除一并消失。
2. 冒烟：stream-hub 15/15、dup-guard 11/11 回归通过。

## 版本 0.9.18 变更摘要（2026-12-08）

1. **修命令重复投递导致页面重复执行 + 410 噪音**：命令投递是至少一次语义（回传才结算，重连/对账的快照会重发未结算命令），QAS 实测同一 `browser_execute_js`（读 Admin-Token、fetch getDoeInfo）被重复投递执行，重复结果回传被 relay 410 拒收（`task/result` 大量 410）。现面板按 commandId 做结果缓存（sessionStorage，容量 50 条，跨导航存活）：重复投递不再执行——点击/提交类命令杜绝重复触发真副作用——直接回传缓存结果，未结算则正常结算、已结算静默丢弃。
2. 冒烟：dup-guard、stream-hub、MCP、history-404 回归通过；真机 headless 验证（0.9.17 起新会话首句单气泡 + 停止重发同会话续聊）不回归。

## 版本 0.9.17 变更摘要（2026-12-08）

1. **修复新会话首句用户消息渲染成 2 条气泡**：新任务首拍走 HTTP 拉快照，SSE 订阅（`/stream/sub`）在首拍事件应用**之前**发出且断点还是 0，relay 按语义补发 after 之后全量快照 → 同一批事件（含首条用户气泡）经 HTTP 与 SSE 各渲染一次；且第二次 `addUserBubble` 会重置「执行过程」容器，旧折叠条冻结、新折叠条继续走——即 QAS 截图「1 步冻结条 + 34 步活动条」双条形态。现面板事件应用循环加 seq 去重（`ev.seq <= after` 跳过），任何通道重叠都只渲染一次。
2. **停止后重发回归 DSH 行为：同会话续聊，不再新建任务**：0.9.16 的「新任务清空视图」回退为原「── 新任务 ──」分隔线堆叠（与 DSH 一致）；停止链路补齐绑定——`/task/cancel` 成功返回 `status:"chat"` 时面板立即置 `chatMode=true`（不等下一拍 SSE 快照），堵住「停止后快速重发落进新任务分支」的竞态；relay 端停止本就 `chat=true` 会话保留，重发走 `/task/:id/message` 续聊同一会话。
3. 冒烟：dup-guard（含停止解除防重窗口）、stream-hub、MCP、history-404 回归通过。

## 版本 0.9.16 变更摘要（2026-12-08）

1. **新任务不再堆叠上一轮对话（QAS「双气泡」误读修复）**：同一页面连续创建新任务时，面板原保留上一轮对话、仅插「── 新任务 ──」分隔线（0.8.x 设计）；实际使用中「停止旧任务 → 重发同文本」后两条气泡堆叠，极易误读为同文本双发（QAS 实测事件流证明每个会话都只有 1 次真实提交，纯视觉误判）。现新任务提交时清空视图开新对话（卸载 DSH 渲染 root + 清待发送队列，与切会话 `loadSession` 同一套清理），上文仍可从会话列表回放。
2. **手动停止解除同文本防重窗口**：`/task/cancel` 后将该任务最近一条用户消息时间戳清零——「停止 → 立即重发同文本」是明确的重来意图，不再被 relay 5 秒防重窗口当手滑 409 拦截（续聊与建任务两条防重线同时解除）。
3. 冒烟：新增「停止后重发豁免」用例；dup-guard、stream-hub、MCP、history-404 回归通过。

## 版本 0.9.15 变更摘要（2026-12-07）

1. **tabs/announce 心跳按需化（MCP 关闭态零请求）**：面板原无条件每 30s 心跳上报标签页（0.9.12），服务器 `mcp.enabled=false` 时 relay 回 404，浏览器控制台持续爆红且请求全是白发（0.9.14 已将未开启态回包改为 204 静默，但请求仍每 30s 一次）。现 relay 在 `/stream` ready 帧下发 `mcpEnabled`，面板仅在开启时启动心跳（30s 间隔 + 回前台补报不变）；关闭态（含旧 relay 无此字段的组合）零请求，控制台彻底清净。
2. 冒烟：stream-hub 15/15、MCP 30/30、dup-guard 8/8、history-404 3/3 回归通过。

## 版本 0.9.14 变更摘要（2026-12-07）

1. **服务端同文本防双发兜底（tjsmart 双气泡双执行复发，本版必修）**：截图里两条相同气泡各带独立「执行过程」折叠条 = 消息真实提交到 DSH 两次，非渲染回显重复。面板侧 0.9.5/0.9.8 守卫（submitting 在途标记 + 800ms 防抖 + 执行中排队）核对完好，但代理链重试、页面双实例、409 分裂兜底重发等路径面板管不到——relay 照单全收变成第二次真实提交。现加两道服务端防线：
   - `POST /task/:id/message`：5 秒窗口内与该任务最近一条用户消息完全同文本 → 409「相同内容刚已提交，已忽略这次重复发送」，并打 warn 日志留痕（下次复现直接看 relay 日志定位双发来源）；
   - `POST /task`：同 tabKey 5 秒窗口内完全同文本重复建任务 → 409「相同任务刚已创建」。
2. **修复执行中同文本进待发送队列被自动补发（真机验证发现的「发送 2 次」另一半路径）**：回合执行中再次提交完全同文本，原逻辑进队列、回合结束被 flushNextPending 自动补发又执行一遍——用户感知即「发送了 2 次」。现执行中同文本直接忽略（提示「回合结束后可再发」），排队只对「新内容」有意义；待发送队列的自动补发不受影响（autoFlush 豁免）。
3. **修复续聊 running 守卫检查-后-读取竞态**：`messageRoute` 原在 `await jsonBody` **之前**判定 running，两个并发 POST 都能在对方置 running 前通过守卫 → 双回合双执行；现移到 body 读取之后判定，并发第二条必撞 409（冒烟 ⑥ 验证）。
4. **修复历史回看 500（relay 重启后面板持旧 sessionId 回看历史报 Internal Server Error）**：relay 升级重启清空内存任务后，面板对旧 `task/1/history` 请求走 DSH 磁盘重挂回放；回放循环假设历史事件 `content` 一定是数组，老会话事件形态不符即 TypeError 冲出路由变 500（会话真不存在的场景本是 404 友好提示）。现回放循环逐事件 try/catch 容错（坏事件跳过不炸接口）+ `historyRoute` 重挂异常兜底转 404——面板对 404 清空绑定自愈重开，对 500 只能报错卡死。
5. 冒烟：新增 dup-guard-smoke 8/8（首发放行/窗口内拦截且不落 DSH/窗口过期放行/不同文本不限/running 守卫/并发双 POST 单执行/建任务防重）+ history-404-smoke 3/3（重挂异常转 404/会话不存在友好提示/空 sessionId），MCP 30/30、stream-hub 15/15 回归通过；真机（Windows relay 127.0.0.1:9916 + 真 DSH）live 验证 7/7：面板执行中同文本忽略不排队、并发双 POST 全被拦、同文本全程只执行 1 次。

## 版本 0.9.12 变更摘要（2026-12-07）

1. **browser_* 桥 MCP server 化（`/mcp` 端点，默认关闭）**：手写最小 JSON-RPC 层（零 SDK 依赖），实现 `initialize` / `ping` / `tools/list` / `tools/call`（streamable-http 纯 JSON 形态，GET 405 / 通知 202 / DELETE 关会话），任何 MCP 客户端（含 DSH dsh-mcp-client，经 headers 注入 token）可把浏览器页面操作接入为标准 MCP 工具。
   - 配置开关：`mcp.enabled`（默认 **false**——DSH 插件模式原生 browser_* 已注册，两套同义工具并存只会浪费上下文与审批项）；`mcp.tools: "safe" | "all"`（safe=6 个页面操作工具默认，all 追加 execute_js/batch/navigate 高风险工具，tools/call 时二次强制校验防绕过）。
   - 新增会话管理工具 `browser_list_tabs` / `browser_attach`：先列页再绑定（tabKey 精确或 URL 子串唯一匹配），绑定即建**轻量任务**（无 DSH 会话/回合，纯命令载体），复用既有 poll/snapshot/result 全链路与面板执行器——进度行、确认栏天然生效。
   - 配套扩展：面板新增 `POST /tabs/announce` 标签页心跳（启动 + 30s 间隔 + 回前台补报，relay 侧 60s TTL）；SSE 推送中心新增 `task-offer` 消息，本页面板空闲时自动跟随 MCP 任务执行。
   - 会话回收：30 分钟无 tools/call 且无挂起命令自动回收（settle 挂起命令 + 摘任务）；`DELETE /mcp` 立即清。
   - DSH 侧接入示例（dsh-mcp-client）：transport `streamable-http`，url `http://127.0.0.1:9916/mcp`，headers 注入 `authorization: Bearer <relay token>`；工具注册名 `mcp__<serverName>__browser_click` 等。
2. **修复配置了工作区的面板会话列表 404（0.9.7 埋雷，本版必修）**：`/sessions-registry` 路由条件为 `req.url` 精确相等匹配，0.9.7 给面板拉取加 `?ws=` 工作区过滤参数后，带 query 的请求全部落到 404（tjsmart 实测「历史会话」列表报错）；修复为剥 query 再匹配（POST 合并无 query 不受影响；`/skills`、`/task/by-tab` 等其余带参端点本就是前缀匹配，无同类问题）。
3. 冒烟：MCP 网关 30/30（开关/鉴权/协议版本回显/工具清单过滤/attach 建任务+offer/命令成功失败路径/会话回收），stream-hub 回归 15/15。

## 版本 0.9.11 变更摘要（2026-12-07）

1. **面板珍珠白配色**：面板与历史会话抽屉背景改为暖调珍珠白（`165deg` 斜向光泽渐变 `#fcfbf8 → #f2efe7`），头部条改半透明白叠加消除接缝；消息卡/输入框/按钮保持纯白，在珍珠底上形成层次。
2. 回归：面板几何 Playwright 3/3 通过。

## 版本 0.9.10 变更摘要（2026-12-07）

1. **面板左缘整边可拖拽调宽**：新增 6px 左缘拖拽热区（悬停淡淡高亮提示），与左下角把手同一套逻辑（往左拖变宽、最小 380px、宽度 localStorage 记忆不变）。
2. **面板四周 4px 圆角**：面板与历史会话抽屉改为悬浮卡片式（右缘同样回 4px 露出圆角），左下角把手圆角对齐 4px。
3. 回归：Playwright 3/3（默认几何、左缘拖宽 380→530、刷新后记忆保留）。

## 版本 0.9.9 变更摘要（2026-12-07）

1. **会话登记簿请求降频**（整页导航高频的报表平台每次刷新/切模块都会重跑面板启动链，此前每次白打 2 个 registry 请求）：
   - 启动不再拉取登记簿，推迟到首次打开「历史会话」抽屉时才拉（在途防重不变）——启动链只剩 by-tab 认领；
   - 会话条目回写去重：切会话/启动认领时 `taskId` 未重挂不再 POST；`prompt`/`fx` 值未变不回写。
2. 行为不变项：抽屉打开即拉最新（他机会话更新点开即见）、建任务照常入册、跨机删除同步、`?ws=` 工作区过滤下发（0.9.7）均不受影响。

## 版本 0.9.8 变更摘要（2026-12-07）

1. **彻底堵死双发建重复任务（0.9.5 修复的窗口期残留）**：`run()` 从提交到任务真正建出之间有一串 await（readCfg/附件上传/POST /task，经代理链实测可超 800ms），此窗口停止按钮尚未亮起、0.9.5 的 800ms 同文本防抖也已过期——双击/双回车的第二次提交两个守卫全绕过，落到「停旧建新」分支建出第二个任务（tjsmart 复发：双气泡双执行条、EventStream 出现 taskId 1/2）。现引入 `submitting` 提交在途标记：同文本在途期间不设时限全程忽略；执行中/在途的提交（含首次建任务窗口）一律进待发送队列，run() 拆出 runSubmit 以 finally 精确复位标记。
2. 部署核对提示：面板加载时 F12 控制台输出 `[dsh-assistant] 面板版本 v0.9.8`（设置弹层同亮版本），升级后请先核对版本再复测双发场景。

## 版本 0.9.7 变更摘要（2026-12-07）

1. **`GET /sessions-registry` 支持可选 `?ws=` 工作区过滤下发**：带参数时服务端按条目 `ws` 精确相等过滤（与面板渲染层同口径，无 `ws` 标记的旧条目仅在未过滤全量中出现）；不带参数（含空值）仍回全量——合并协议与旧版面板零破坏，过滤纯为减包体/减跨区暴露，非安全边界（防泄漏仍以渲染层过滤+token 鉴权为准）。POST 合并写入不变（仍全量入册，各端各自持有全量历史，切回旧工作区/清空配置可见口径不变）。
2. 面板 `mergeRemoteSessions` 配置了工作区时拉取自动带 `?ws=`（未配置保持全量拉取）；旧 relay 不认参数照常回全量，渲染层过滤兜底，双向兼容。
3. 冒烟扩至数据层 11 项（过滤命中/不含无标记条目/空参与无参全量/未命中空列表）+ 无头浏览器渲染层 4 项，15/15 通过。

## 版本 0.9.6 变更摘要（2026-12-07）

1. **修复复制/用时操作条跑到回答内容上方**（刷新回放必现）：渲染核心异步产出内容（React 调度+动态加载），md 元素刚入列还是空壳；刷新重放时整轮快照同批处理，终态挂条紧随 md 创建同步执行——操作条被 append 成空 md 的第一个子节点，随后渲染的内容把它顶到回答上方，视觉上成了「执行过程折叠条与回答之间的空条」（与 0.8.x 归档孤儿条同位置、不同成因的复发观感）。现挂条改为等内容落地再挂（200ms×15 次重试），顺带修复空内容时挂条导致复制按钮复制不到正文的隐患；实时流式场景渲染早于终态，行为不变。

## 版本 0.9.5 变更摘要（2026-12-07）

1. **修复运行中提交建出重复任务**（双气泡双执行条）：任务首拍快照到达前 `chatMode` 尚为 false，此窗口内的第二次提交（双击发送/连按回车）绕过「执行中排队」判断，落到「停旧建新」分支建出第二个任务——两个任务各回显一条用户气泡，表现为同一条消息出现两次。现运行中（停止按钮亮起）的非斜杠提交一律进待发送队列，不再依赖 chatMode 状态；需立即发送用排队 chip 的 ↑ 插队（自动停当前回合优先发出）。
2. 新增 800ms 同文本防双发护栏：连续两次提交完全相同内容只认第一次（斜杠命令与自动补发不受限），误触双击/双回车不再产生重复排队。

## 版本 0.9.4 变更摘要（2026-12-07）

1. **修复订阅自激请求风暴**：面板 pollLoop 每拍都发 `POST /stream/sub`（原设计「订阅=下一拍拉取」），而服务端 sub 必回一帧快照——空转拍也回帧 → 循环立即醒来再发 sub → 实测形成每秒十几次、永不停止的请求风暴（RTT 自激振荡）。现改为**订阅一次长效生效**：仅任务首次跟随时发一次 sub；快照帧到达时若循环正在处理上一拍（无等待者），入队（每帧为相对服务端断点的增量，逐帧消费不覆盖合并不丢中间增量）供下一拍优先消费——空闲期与运行期均零上行请求。
2. 新增 `POST /stream/unsub` 退订（幂等，连接不存在也成功）：pollLoop 退出且焦点已离开该任务时退订，防僵尸订阅推送无限积压；另设队列积压兜底（>64 帧清队退订自愈，历史切回时重新订阅）。同任务重入（接管重拉）不退订——退订与新一轮 sub 存在乱序竞态。
3. **会话列表工作空间隔离**：会话登记簿是全量共享的（跨机同步），抽屉此前不做空间过滤——配置了工作空间也会列出其他空间的会话。现新建会话条目记录创建时的工作区（`ws`），渲染层按当前页面的工作区（workspaceMap 按路由命中）严格过滤：配置了工作区只见同空间会话，未配置保持全量可见。旧版本条目无 `ws` 标记，在配置了工作区的页面上不再显示（清空工作区配置可见全部历史）。
4. 冒烟新增 ⑤b 组用例：unsub 200、退订后广播不再推送、重新订阅按客户端断点补发，15/15 通过。

## 版本 0.9.3 变更摘要（2026-12-07）

1. 修复 `/stream/sub` 全量 500：index.js 路由调用 `jsonBody(req)` 但未从 http.js 导入（ReferenceError），订阅上行全部失败——面板 SSE 能连上但任务事件推不过来。冒烟测试原直连 hub 绕过了路由层未覆盖此路径，现已改为与路由同构调用防回归。

## 版本 0.9.2 变更摘要（2026-12-07）

1. 修复 SSE 建流响应漏带 CORS 头：`GET /stream` 200 响应未含 `access-control-allow-origin`，跨源页面（如 localhost 开发页指向平台代理链）浏览器按 CORS 策略掐断响应体（`net::ERR_FAILED 200`），表现为面板「连接中断」循环重连；同源页面不受影响。现补齐 `CORS_HEADERS`（与 guard 401/其他端点同源），跨源面板恢复正常读流。0.9.1 曾误判为平台网关杀流式响应体，实测网关透传正常（curl 与浏览器多轮对照定位）。

## 版本 0.9.1 变更摘要（2026-12-07）

1. **推送通道 WS → SSE**：0.9.0 的 WebSocket 在业务代理链（方式二）实测被剥 `Upgrade` 头（wss 握手 404，relay 收到普通 GET），代理层普遍不支持透传。改为 SSE（`GET /stream`，普通 HTTP 流式响应 + `X-Accel-Buffering: no`），与现有 API 走完全相同的代理路径，**业务代理零配置兼容**；上行订阅改为 `POST /stream/sub`（凭 ready 下发的 clientId 关联本连接）。
2. 消息语义与 0.9.0 WS 版完全一致（ready/snapshot/asks）：断点续传、连接即重放孤儿卡、即时广播、500ms×2ⁿ 退避重连、后台标签断流、16 连接上限（超出 429）全部保留；零依赖实现不变（删除 RFC6455 帧编解码约 150 行）。
3. 保活：服务端每 15s 发 SSE 注释行 `: ping`（兼保活与死链探测，写失败即清理）；连接结束经 `res.close` 事件即时回收。

## 版本 0.9.0 变更摘要（2026-12-07）

1. **面板通信全量推流化**：新增零依赖 WebSocket 推送通道 `/ws`（RFC6455 严格子集实现，不引入任何运行时依赖），彻底替代 `/ask/poll` 10s 心跳与 `/task/poll` 25s 长轮询——孤儿卡、任务事件、命令下发全部由 relay 主动推送，对齐 DSH 官方「pending 注册表 + 连接即重放」语义。空闲期零请求零套接字（原 0.8.30 的空闲心跳地板归零），弹卡延迟从最坏 10s 降为即时；任务运行期外部会话的提问卡不再要等息轮才可见。
2. 断点续传不丢事件：WS 断连重连后 sub 帧按 `lastSeqByTask` 断点补发全量增量（0.8.31 续接机制平移到推送通道）；重连退避 500ms×2ⁿ 封顶 10s，断连超 1 分钟沿用原降级语义（告警黄、可从历史会话切回）。
3. 面板息轮机制（0.8.28 pollSleeping、800ms~4s 空闲退避）整体移除——其存在意义只是省空闲请求，推送后空闲期本就零流量。可见性策略保留：后台标签且无跟随任务时关连接（零套接字），跟随任务运行中保持连接（浏览器是命令执行器）。
4. 在线判定重接：`askOnline()` 从 askSeen 心跳改为 WS authed 连接存活（断开 ≤5s 宽限容刷新竞态），孤儿卡离线放行扫描逻辑不变。`/ask/poll`、`/task/poll` HTTP 端点保留（外部 API 消费者），仅面板停用，docs 标注 deprecated-for-panel。
5. 部署注意：业务代理接入（方式二）需代理层支持 HTTP Upgrade 透传（nginx 三行配置 / Node http-proxy `ws: true`）；不支持 Upgrade 的网关该通道不可用，面板状态栏会提示「连接中断」。

## 版本 0.8.22 变更摘要（2026-12-04）

1. 修复会话列表「一会多一会少」：会话列表 = 本机缓存 + relay 登记簿合并，但登记簿原只在页面加载时拉一次且失败静默——平台页面常驻不刷新，看不到他机/后续新登记的条目；某次启动拉取失败就只显示本机子集，下次启动又合并到全量，表现为条目数漂移。现每次打开会话抽屉都重拉一次登记簿（在途防重防抖，完成后自动重绘；不触碰 api() 互递归红线），列表始终以服务端最新为准。

## 版本 0.8.21 变更摘要（2026-12-04）

1. 渲染降级告警不再吓用户：后台标签页下 rAF 被浏览器冻结，渲染核心 2 秒画不出来会被误判为故障而降级，挂出「⚠ 渲染核心未产出内容」黄色告警条，用户误以为报错。现页面不可见期间不计降级时效（回前台再给满 2 秒，10 分钟绝对上限防泄漏），后台误降级基本消除。
2. 良性兜底路径的提示文案中性化：真触发降级时也只显示灰色小字「已用兼容排版显示 / 已重新排版显示 / 已显示原文内容」，不再用 ⚠ 黄色告警样式；技术原因码照旧进控制台与诊断统计（dsh-assistant-legacy-stat），仅真正异常（核心渲染抛错等）保留 ⚠ 黄条。

## 版本 0.8.20 变更摘要（2026-12-04）

1. 修复「断掉的会话切回后发消息迟迟没反应」：断头会话重挂时，探测只要看到 turn/start 晚于 turn/end 就一律标「执行中」，但断头 ≠ 还在跑（relay 断连期间回合可能已终止、turn/end 丢失）。僵尸 running 几乎无收敛路径（重挂任务缺静默计时基线），用户切回后每条消息都被 messageRoute 的 running 守卫 409 拦截。现读 turnBoundary 投影分辨：有步骤正在飞（lastStepBoundary.kind==="start"）才跟随执行态，无步骤在飞按已结束处理（对话中）；投影不可用保持旧行为。同时补上重挂任务的 lastEventAt/lastContentAt 静默计时基线（原缺失致 anyQuiet 恒 0、静默兜底永不生效）。
2. 面板切回会话按真实状态恢复：loadSession 原先无条件 setRunning(false) 熄火，与 relay 的执行态判定分裂（0.8.5 已在 taskGone 修复同类问题，此处补齐同一口径）——重挂探测判定回合仍在跑时面板继续跟随显示执行中。
3. 状态分裂竞态兜底：刚切回会话、首轮 poll 还没带回 running 态的窗口里发消息命中 409 时，面板自动 cancel 残留回合后重发一次，不再走 halt 解绑把用户踢回重新切会话的起点。

## 版本 0.8.19 变更摘要（2026-12-04）

1. `/ask/poll` 长轮询改短轮询，消除「进页面等 25s / 拖慢业务系统」：此前面板常驻 25s 长轮询，每开一个面板就挂死浏览器一条同域连接（HTTP/1.1 每域仅 6 条并发），面板脚本与业务页面同域部署（业务后端代理转发接入）时会挤占业务请求的连接配额，业务请求排队等长轮询超时让位，表现为进入页面要等恰好 25s。现 relay 收到 `/ask/poll` 立即返回孤儿卡快照不再挂起，面板空拍 3s 节流；孤儿卡新卡落地延迟从即时变为 ≤3s，作答撤卡仍即时（本地 hide + 服务端出池）。
2. 面板在线判定从「长轮询连接存在」改为「心跳时间戳」：`/ask/poll` 每拍刷新心跳，12s 窗内无心跳即离线；孤儿卡在池期间每 2s 扫描一次心跳，面板关页/断网超过一个心跳窗即放行全部孤儿卡走 DSH 官方 UI（此前为连接断开 + 5s 宽限），120s 无人应答兜底不变。

## 版本 0.8.18 变更摘要（2026-12-03）

1. 修复生成图面板「图片加载失败」：模型把图表写进工作区后以绝对路径内联（如 `![图](D:\Works\…\weather_bar.png)`），DSH web 端正常显示，面板必现加载失败——根因是任务记录 workspace 为空（面板未配置工作区、或 DSH 重启后重挂的历史任务一律不带 workspace）时，`/file` 端点在路径校验前就 400「任务无工作区」，绝对路径也一刀切拒绝。现绝对路径不再依赖工作区锚点（token 门禁 + 仅图片扩展名 + 禁 `..`/NUL 不变），相对路径仍必须有工作区锚点且受越界防护约束；有工作区时行为与之前完全一致。

## 版本 0.8.17 变更摘要（2026-12-02）

1. 消除「出错：命令不存在或已结束」红字噪音：browser_* 命令在重页面/后台标签页里执行较慢，执行期间回合已收尾（终态收敛/停止/兜底收敛）时 relay 会 settle 掉 pending 命令，面板迟到回传结果命中 404，此前该错误一路抛到轮询外层 catch 画成刺眼红字（最终答案其实已正常落地）。现命令结果回传失败改为静默丢弃（console.warn 留痕），不中断轮询、不影响任务状态——该 404 属预期竞态，结果已无消费方。
2. 方式三代理鉴权示例补登录门禁说明：Nginx 示例保持裸代理（只注口令），提示文案明确「能访问代理前缀的访客均可使用 AI 接口，需收紧可在代理层加业务登录校验（如 auth_request）后再放行」；同时向导页 .code 样式补 white-space:pre-wrap，修复多行 Nginx 示例换行被 HTML 空白折叠吞掉的问题。

## 版本 0.8.16 变更摘要（2026-12-02）

1. 修复偶发回答 2 遍：回合结束时的最终回复去重拿「原始总结文本」与「管线加工后的存储文本」做全等比较，而扫描器下发的 md 文本会经过表格规整/图片改写/断链修复等管线加工——模型回复一含表格、图片或断链 URL，比对必不等，同一答案被最终回复通道原样再推一遍。现将 md 加工管线提取为 toMdText 供下发与去重比对共用，比对口径一致后不再重复下发。
2. DSH 侧停止状态同步：DSH web 里点「停止」本质是当前回合以 turn/end (kind=aborted) 收尾（会话不结束）。此前 relay 不区分该原因——DSH 侧停止会被首回合收尾路径误报成「已失败」，兜底收敛路径一律显示「对话中」。现扫描器记录 lastTurnEndKind 并同步状态文案：DSH 侧停止时面板显示「已停止，可继续输入」并追加提示行，四条收尾路径（首回合/续聊/圈定兜底/静默兜底）统一区分已完成/已停止/已失败。
3. 向导页新增「方式三 · 代理鉴权接入」：多人业务系统的口令不再写进页面 HTML（访客查看源码即可见），接入片段完全省略 data-token，由后端代理/网关转发时统一注入 Authorization 头，口令只存代理配置；卡片支持一键生成接入片段与 Nginx 注入示例，代理层还可先校验业务登录态实现「仅登录用户可用」。README 同步提级为独立小节。

## 版本 0.8.15 变更摘要
- 修复致命 OOM：0.8.12 起会话登记簿拉取 mergeRemoteSessions 被误挂在 api() 函数体内，而其内部又调用 api，形成无限互递归，面板脚本加载即每层发起 fetch，数秒内吃尽数 GB 内存导致页面「Out of Memory」崩溃（0.8.12/0.8.13/0.8.14 全部中招；日常页面因浏览器缓存旧版产物未暴露）
- 修复：mergeRemoteSessions 移至 mountPanel 末尾启动段一次性调用，api() 内留注释防止回归
- 0.8.12 的会话登记簿、0.8.13 的死条目自清、0.8.14 的折叠回退逻辑本身无改动，随本版一同生效

## 版本 0.8.14 变更摘要
- 修复复合信息场景旧答案被误折叠：先文字回答、中间跑工具/思考、再续内容时，之前的平铺回答被收进「执行过程」折叠条（0.7.73 引入的中间结果归档判定误伤）
- 回退该归档逻辑：md 回复一旦平铺就永久保持平铺，折叠条只装过程行（工具调用、思考），不再收纳任何 md 回复
- 同步清理 stepsSinceMd 判定链路（0.8.4 的连续分段判定随之退役），复制/用时条仍只挂在最后一段下方

## 版本 0.8.13 变更摘要（2026-12-01）

1. 死会话条目自动清理：DSH web 重启/清理后旧 sessionId 回放 404，此前点击表现为内容空白/红色报错且条目永远留在列表里；现在命中「会话不存在或已被 DSH 清理」时自动把该条目从本机列表与 relay 登记簿同步移除，状态栏提示「该会话已被 DSH 清理，已从会话列表移除」，其他正常会话不受影响。

## 版本 0.8.12 变更摘要（2026-12-01）

1. 会话列表跨浏览器/跨机器共享：relay 新增 /sessions-registry 端点（token 鉴权），会话登记持久化到 ~/.dsh/browser-relay/session-registry.json，重启不丢；面板每次新增/改写/删除会话条目防抖 400ms 上报，启动时拉取按 sessionId+ts 合并（新时间戳胜出，删除显式传 dels）。localStorage 降级为本机缓存，旧 relay 或代理模式下同步失败静默留在本机。修复换浏览器/换机器/清缓存后会话入口全丢的问题。

## 版本 0.8.11 变更摘要（2026-12-01）

1. 修复历史回放丢用户气泡：首回合消息以「剧本+记忆+任务：原文」包裹体写入 DSH 会话日志，回放过滤器此前把包裹体整条剔除导致用户原始消息消失；现对包裹体剥壳还原「任务：」之后的原文作为用户气泡回放，DSH 内部注入（无任务原文可还原）仍照旧剔除。

## 版本 0.8.10 变更摘要（2026-12-01）

1. 诊断增强：relay-ev-trace.log 探针行新增 busy= 字段（turnBoundary 投影忙碌态：true/false/null），服务器状态分裂一眼定位——busy=null 说明该 DSH 版本无此投影（回退启发式），busy=true 仍收敛说明判定链路有洞。

## 版本 0.8.9 变更摘要（2026-12-01）

1. 状态判定根治：接入 DSH agent-loop 注册的 turnBoundary 投影（sessionProjections.stateOf(session,"turnBoundary")）——openTurnStartSeq 非空=回合未闭合、lastStepBoundary.kind==="start"=有工具/步骤正在执行。圈定兜底与静默兜底（replyLanded/allSilent 两档）全部先查该忙碌态，busy 时不再收敛，深度搜索等长原生工具期间面板不再熄火。
2. 投影不可用时自动退回 0.8.7 启发式行为（90s 静默 + prematureConverged 自愈）；busy 超过 10 分钟（疑似 agent 死亡、step 永不闭合）走超长兜底收敛。

## 版本 0.8.8 变更摘要（2026-12-01）

1. 修复 DSH 防重复调用内部告警「Repeated tool call detected: …」（assistant 通道注入，与 0.8.6 的 user 通道变体同族异文）被当 md 回复平铺展示：INTERNAL_USER_NOISE 补特征，live 透传与历史回放的 assistant 分支同步应用过滤器。

## 版本 0.8.7 变更摘要（2026-12-01）

1. 修复深度搜索等 DSH 原生长工具执行期间面板提前熄火：全静默兜底阈值 15s→90s（长原生工具执行期间 relay 侧无任何事件，15s 误判回合实质结束，服务器实测深度搜索 81s 期间面板熄火）；
2. 新增误收敛自愈：静默兜底在回合圈未闭合（turn/end 从未出现）时收敛属于猜测，标记 prematureConverged，下一个内容事件（tool/call / assistant/message）到达即拉回执行中；正常 whenIdle/turn/end 收敛路径不受影响，真挂死回合最迟 90s 兜底。

## 版本 0.8.6 变更摘要（2026-12-01）

1. 修复会话回放把 DSH 内部系统提示当用户气泡展示：INTERNAL_USER_NOISE 新增「You are repeating the exact same tool call（防重复调用告警）」「Time sampled while preparing turn（时间采样快照）」两类；live 透传与历史回放共用该过滤器，一处修复双路径生效。

## 版本 0.8.5 变更摘要（2026-12-01）

1. 修复 relay 重启后「DSH 回合还在跑、面板已熄火」的状态分裂：reattachSession 重挂时探测回合未闭合（最后一条 turn/start 晚于 turn/end），是则标记 running + 「已自动重挂跟随」；面板 taskGone 重挂后按 d.status 真实恢复运行态（running 则保持执行按钮与状态行），不再无条件置空闲。

## 版本 0.8.4 变更摘要（2026-12-01）

1. 修复长回答被拆多条 md 时只平铺最后一段的问题（0.7.73 规则副作用）：归档判定改为「上一条 md 之后有过工具活动（过程行/思考）才归档」，连续到达的 md 分段视为同一最终回答，全部保持平铺；旧 md 的复制/用时条随新段到达作废（用时为整回合口径，条只留最后一段下方）。中间叙述（隔工具调用的 md）折叠行为不变。

## 版本 0.8.3 变更摘要（2026-12-01）

1. 修复 0.8.2 编辑失误：新会话首句「/技能名 + 说明」仍被「请先发起任务」守卫拦截（守卫误置于 !hit 分支之前）；现守卫仅管非技能命令，/技能名+说明 无任务直接走新任务链路。无头端到端实测 POST /task 创建成功。

## 版本 0.8.2 变更摘要（2026-12-01）

1. 新会话/空面板可用技能目录（对齐 DSH web）：relay 新增惰性探测会话（probeSessionId），GET /skills 无 taskId 时用探测会话查目录，失效自动重建；面板 ensureSkills 无任务时走无参查询并缓存（key=0）。
2. 光杆 /技能名 在无任务时也可回填输入框；/技能名 + 说明 无任务时直接走新任务链路；仅非技能命令（/compact 等）保留「请先发起任务」守卫。

## 版本 0.8.1 变更摘要（2026-12-01）

1. 回退 0.8.0 的技能 tag 交互（挂 tag 后再次选技能受干扰），恢复 0.7.100 行为：菜单点选技能或手输光杆 /技能名 → 回填输入框（带尾随空格），补说明后手动发送；/技能名 + 说明直接发送；菜单不含 /plan 入口。

## 版本 0.8.0 变更摘要（2026-12-01）

里程碑版本，功能与 0.7.101 一致，累积收录近期交互重构：

1. 技能调用交互定稿：命令菜单点选技能或手输光杆 /技能名 → 输入框上方挂可移除 tag，补任务说明后发送时自动拼回 /技能名 + 说明；/compact 等命令保持选后立即执行；菜单移除 /plan 入口（手输仍透传）。
2. 提问卡升级：新增【跳过】按钮（全部不选按推荐方案继续）；「文字描述/自定义/其他」类选项选中自动展开输入框，提交值走 custom 答案。
3. 待发送队列：执行中消息排队、chip 撤回/立即发送、折叠展开、置于输入框边框内。
4. 附件图形化：用户消息附件渲染为链接式 chip（图片点击新开预览、文件点击复制路径）。
5. 执行过程折叠条全程收纳（浅灰背景、按回合落位），仅最终结果平铺；中间结果自动归档。
6. 收尾兜底体系：内容事件静默计时收敛、turn/end 与 whenIdle 多路径兜底、写类任务后台复核、L0-L4 智能等级、页面版等级自选。

## 版本 0.7.101 变更摘要（2026-12-01）

1. 命令菜单移除「计划模式（/plan）」入口（/plan 手输仍透传 DSH，仅菜单不再展示）。
2. 技能选中改为 tag 交互：菜单点选或手输光杆 /技能名，输入框上方挂浅蓝可移除 tag（✕ 移除），输入说明后发送时自动拼回 /技能名 + 说明；仅 tag 无说明时提示补充；新增会话自动清 tag。

## 版本 0.7.100 变更摘要（2026-12-01）

1. 修复 0.7.99 技能拦截过宽导致「/技能名 + 说明文字」无法发送的问题：仅拦光杆 /技能名（回填等补说明），技能名后带文字说明视为已补齐，按普通文本直接发送。

## 版本 0.7.99 变更摘要（2026-12-01）

1. 技能斜杠命令不再立即发送：命令菜单点选技能（如 /diagram-design）只回填输入框（带尾随空格便于补说明），用户补充后手动发送；/plan、/compact 等 DSH 命令保持选择后立即执行。
2. 直接输入 /技能名 回车同样只回填输入框不发送，状态栏提示「补充说明后手动发送」。
3. 提问卡新增【跳过】按钮（与【提交回答】并排、白底次要样式）：全部不选，按「（跳过：请按推荐方案继续）」提交，已填的文字描述仍随答案带上。
4. 提问卡「其他主题（文字描述）」类选项（匹配 文字描述/自定义/其他）选中后自动展开输入框，提交值作为该问 custom 答案；取消选中自动收起。

## 版本 0.7.98 变更摘要

- 「+ 新增会话」从左上角移到右上角会话列表按钮左边，右侧顺序：+ 、会话列表、设置、最小化；左上角仅保留标题

## 版本 0.7.97 变更摘要

- 用户气泡附件改统一链接式 chip（弃用缩略图——/file 端点时序依赖常破图）：图片 🖼 点击新窗口看原图，文件 📄 点击复制完整路径，蓝色链接样式
- /compact 等斜杠命令执行期间面板进执行态（发送按钮变停止），避免压缩跑几十秒期间看起来没反应、误以为还能发消息

## 版本 0.7.96 变更摘要

- 面板头部按钮重排：左上角改为「+ 新增会话」；会话列表（☰）移到右上角设置按钮左侧；会话列表抽屉内的「创建会话」按钮移除（入口统一到头部 +）

## 版本 0.7.95 变更摘要

- **修复附件路径原样回显成一坨文本**：relay pushEvent 把用户消息也走了进度行的单行化+160 截断，换行丢失导致面板附件图形化正则（依赖换行）失配；现用户消息保留换行、上限放宽到 2000 字符，附件块恢复图形化为文件 chip（气泡内蓝色样式，替代裸路径文本）；文件 chip 加蓝色着色与 hover 反馈

## 版本 0.7.94 变更摘要

- 待发送 chip 新增「↑ 立即发送」按钮（✕ 撤回旁）：点击即中断当前回合（等同点停止，会话保留）并优先发出该条，不再等回合结束自动补发；hover 蓝色与撤回红色区分

## 版本 0.7.93 变更摘要

- 执行过程折叠条视觉优化：整条加浅灰背景（#f7f8fa）+ 8px 圆角，展开的过程行透明叠加在浅灰底上，与白色消息区形成层次区分

## 版本 0.7.92 变更摘要

- **修复斜杠命令被待发送队列吞掉**：任务执行中输入 /compact、/plan 等命令会进待发送队列，回合结束后被当普通续聊文本补发（DSH 不识别，命令失效）；现斜杠命令绕过队列立即走命令路由（执行中 relay 返回 409 明确提示「当前回合执行中」）；relay 端 /compact 已真机验证正常（Compacted 4 history items）

## 版本 0.7.91 变更摘要

- **修复复制/用时操作条错位**：中间回复被归档进折叠条时，紧随其后的复制/用时操作条未随之作废，残留原地成为孤儿，显示在折叠条与下一条回复之间（用户截图红框处）；现归档时同步移除，且挂条逻辑排除折叠条内的已归档 md，操作条只会出现在平铺最终回复正下方

## 版本 0.7.90 变更摘要

- **修复方式二（页面免装接入）等级选择全链路不生效（0.7.89 遗留三处）**：①env.js 页面版 cfgSave/cfgClear/cfgOverrides 原为空操作，补上 localStorage 本机覆盖层（键 dsh-assistant-page-cfg，字段语义与扩展 chrome.storage 一致）；②loader 设置抽屉页面版在绑定保存/清除前提前 return，移除该分支；③页面版模板原渲染「配置由 script 标签固定」提示、无保存/清除按钮，改为与扩展版同款 row2 按钮
- 设置抽屉（页面版）现可改智能等级 L0-L4 并保存生效（Relay 地址/Token/工作区三项仍随 script 标签锁定）；无头 Chrome 端到端 9 项断言全过：下拉可编辑、L0-L4 无 L5、选择写覆盖层、改选跟随、覆盖层封顶拉回（all→dsh）、覆盖优先于 script 默认、清除回落

## 版本 0.7.89 变更摘要

- **方式二（页面免装接入）智能等级放开用户自选**：设置抽屉等级下拉在页面版不再禁用，接入方 `data-ai-level` 仅作默认值，用户可自行切换 L0-L4（L5 仍仅扩展版），改动写入本机覆盖、下个任务起生效；README 同步说明

## 版本 0.7.88 变更摘要

- **新增智能等级 L0「纯 DSH」（dshonly）**：禁止与页面交互、不读取页面信息（9 个 browser_* 工具在执行层硬拦截），全量放行 DSH 能力（接口请求/命令行/文件/搜索等）；面板设置下拉新增 L0 选项（页面版可用，L5 仍仅扩展版），README 同步六档说明

## 版本 0.7.87 变更摘要

- **修复后台复核轮读不到页面**：browser_* 工具执行入口对 `status!=="running"` 一刀切拒绝，复核轮（chat 态）的 browser_get_state 被拦，实测复核只能重申「已填写成功、无法二次校验」；现放行 `inReview` 状态的页面命令，复核轮可真正读取页面逐项核对

## 版本 0.7.86 变更摘要

- **修复续聊回合漏掉自动复核**：续聊收尾走 armChatIdle，旧逻辑无条件收敛「对话中」（注释仍是旧设计「用户在场不做自动复核」），复核交接只接在首回合与兜底路径——实测续聊写类任务（表单填写）答案落地即「对话中」且无复核轮。复核交接提成模块级 reviewEligible/startBackgroundReview，首回合/续聊/圈定兜底/静默兜底四条收尾路径共用

## 版本 0.7.85 变更摘要

- 待发送队列条移入输入框边框内（textarea 上方），待发送 chip 与输入区同属一个输入壳，视觉上不再分离

## 版本 0.7.84 变更摘要

- **修复 0.7.83 复核分支对全部任务失效**：写类工具判定数组误用裸名（input/batch…），真实工具名带 `browser_` 前缀导致 `includes` 永不命中、`hadWriteTool` 恒为 false——写类任务的「自动复核转后台」从未执行过
- **兜底抢跑交接**：回合圈定/静默兜底可能在 whenIdle 兑现前 1.5s 收敛，原实现直接收敛成「对话中」导致复核分支被跳过；现在复核交接提成 `startBackgroundReview`，兜底收敛时对写类任务同样转后台复核（statusText 正确显示「已完成，可继续输入」）
- **修复收敛后面板仍转圈最久 25 秒**：长轮询在 chat 空闲态继续挂起，收敛唤醒只惠及当时挂着的请求，收敛后才补发的轮询要挂满 25s 超时才看到「已完成」；现 chat 空闲态立即返回（面板自带 800ms~4s 退避，无热轮询）

## 版本 0.7.83 变更摘要

- **修复「回答完还转圈 25 秒」的真凶——自动复核轮阻塞收尾**：
  - 只读任务（全程无页面写操作）直接跳过自动复核——没有「漏填」可防，复核纯属浪费一轮模型调用
  - 写类任务的复核转后台：答案落地立即切「已完成，可继续输入」，复核在后台逐项核对，发现遗漏自动补齐并更新总结；期间面板不再被拖回执行中转圈（turn/start 与静默自愈分支均豁免复核轮）
- debug：修复 FIT 探针 `s.seq` 越界引用（0.7.80 引入，致探针自身静默失效）

## 版本 0.7.82 变更摘要

- debug：FIT 探针升级为每 2s 必记 status/chat/inTurn/cursor（定位兜底阻塞点，复测后删除）

- 待发送队列改版：占满一行的列表式布局（每条整行展示、超长省略、右侧撤回按钮），头部新增「待发送（N 条）」折叠/展开开关，收起后只占一行高度不再挤占输入区

## 版本 0.7.80 变更摘要

- debug：事件追踪探针升级（FIT 每 2s 必记 status/inTurn/cursor/seq，定位兜底阻塞点，复测后删除）

## 版本 0.7.79 变更摘要

- debug：临时事件追踪探针（定位首轮收敛拖 25s 真凶，复测后删除）

- 移除 guard() 中遗留的 cookie-probe 临时探针日志（身份方案验证期产物，注释已标「验证后删除」）：此前每个鉴权请求（含面板长轮询心跳 /task/poll、/ask/poll）都向控制台打印一行，造成后台 PowerShell 持续刷屏
- 说明：面板开着时 /task/poll 与 /ask/poll 长轮询心跳本身是正常行为，刷屏观感全部来自该探针日志

## 版本 0.7.77 变更摘要

- 会话列表四列宽度固定对齐：名称列定宽 96px（超长省略）、session id 列弹性填充并省略、时间列定宽 118px、删除按钮定宽 22px；各行同列纵向对齐不再随内容长度漂移

## 版本 0.7.76 变更摘要

- 修复「新任务首轮回复完卡 25s+ 才收敛」：真机实测定位根因——回合结束后 DSH 会继续向同一会话追加标题生成/摘要/checkpoint 等非内容事件，不断刷新静默计时并把最后事件类型从 assistant/message 顶掉，3s 静默兜底被饿死，只能干等 whenIdle 兑现（实测 25.4s）；续聊/重挂无标题生成故 2.6~2.8s 正常收敛
- 静默兜底改为按「内容事件」（tool/call、assistant/message、user/message）单独计时，双档收敛：①回复落地档——最后内容事件为 assistant/message 且 3s 无新内容事件；②全静默档——15s 无任何会话事件且无在飞页面命令（覆盖 abort/工具收尾无回复场景）
- 流式增量（推理开始/思考与回复 delta）同步刷新内容事件计时；任务创建与续聊提交时重置计时基准为 user/message，防上一回合残留状态触发提交瞬间误收敛

## 版本 0.7.75 变更摘要

- 修复「回复已读完仍卡在执行中很久」：静默收敛兜底原来只认最后事件是 assistant/message，但 DSH 回复落地后通常还跟一条 step/end（用量统计）把最后事件类型顶掉，兜底永不触发，只能干等 whenIdle 慢慢兑现；现 step/end 同样视为回复已完整落地
- 修复「第一段回复显示后发送图标与执行状态错位」：回合中间模型推理停顿 >3s 时静默兜底误判回合结束，面板切到「对话中/发送箭头」而 agent 实际仍在执行（同回合内继续推进不会发 turn/start，状态回不去）。三处治理：①流式增量（推理开始/思考与回复 delta）视为回合活动，重置静默计时，大幅降低误判概率；②新增自愈分支——回合未关（无 turn/end）而 tool/call、assistant/message、user/message 内容事件又在推进时，立即拉回执行中；③误收敛后恢复路径打通，消除持续错位

## 版本 0.7.74 变更摘要

- 修复页面版渲染核心从未加载成功的隐藏 bug：`relayBase` 声明在 `mountPanel` 函数作用域内，而 `loadCore` 是模块顶层函数，页面版每次引用都抛 `ReferenceError: relayBase is not defined`，渲染核心静默降级 marked 备胎（扩展版走 isExt 分支不受影响）；声明提升到模块顶层后核心正常按需加载
- 修复回合收场时序：用户气泡入列前已归档的过程行（如「已创建 DSH 会话」）会在残局收场时被折成游离折叠条插到气泡上方（时序颠倒）；收场动作移到气泡入列之后执行，折叠条严格紧跟当前回合的用户气泡，收尾保持「一条执行过程折叠条 + 最终总结」
- 无头浏览器端到端验证通过：mock relay 脚本化多步事件流（过程行×4 → 中间小结 md → 过程行×2 → 最终总结 md → 终态），断言平铺 md 恰好 1 个且为最终总结、折叠条唯一且紧跟用户气泡、中间小结与全部步骤行归档、无残留动态行

## 版本 0.7.73 变更摘要

- 中间结果收纳（对齐 DSH web「一回合只留最后结果」）：同一回合内多个 markdown 回复时，新结果到达即把上一个平铺结果归入「执行过程」折叠条，视口只保留最后一个结果；多段叙述+总结的长回合不再刷屏

## 版本 0.7.72 变更摘要

- 彻底修复 `Cannot read properties of null (reading 'appendChild')`：0.7.69 只修了「回合首行是思考行」一条路径，回合首行是普通过程进度行时同样在归档容器创建前使用它（扩展版堆栈定位）；现在过程行挂载统一先 `ensureLiveProc()`，`procArchive` 全部引用点已核对无漏网

## 版本 0.7.71 变更摘要

- 会话列表删除后抽屉保持打开：删除按钮原先调 toggleSessions 重绘，被「已打开即收起」的开合逻辑误关；拆出 renderSessions 仅重绘列表，删除后留在会话列表页

## 版本 0.7.70 变更摘要

- 诊断增强：红色出错行附带堆栈首帧（bundle 列号可精确定位出错调用点），面板加载时控制台打印版本号便于核对产物新旧

## 版本 0.7.69 变更摘要

- 修复会话列表渲染进「设置」抽屉：设置抽屉与会话抽屉共用 `.sessbox` 壳类，`$(".sessbox")` 取到设置抽屉导致「会话列表」标题与「创建会话」按钮永远不出现（用户看到的仍是旧「设置」标题列表）；选择器改为排除 `.setbox`
- 修复回合首行是「思考：」时面板报错 `Cannot read properties of null (reading 'appendChild')`：思考块挂载早于过程归档容器创建，先 `ensureLiveProc()` 再挂
- 标题栏「+」按钮移除：创建会话入口统一收进会话抽屉标题右侧的「创建会话」按钮

## 版本 0.7.68 变更摘要

- 修复面板整体加载失败：0.7.67 构建混入误编辑产生的顶层裸标识符，脚本一执行即抛 ReferenceError，IIFE 中断导致悬浮窗/面板完全不出现；已清除并加产物语法校验

## 版本 0.7.67 变更摘要

- 会话列表入口移到标题前面（汉堡按钮在「页面 AI 助手」左侧），抽屉标题由「设置」改为「会话列表」，标题右侧新增「创建会话」按钮（点击断开当前任务并开新会话）
- 会话列表每行新增删除按钮（灰色 ✕，悬停变红）：从 localStorage 会话列表中移除该条目，不影响 DSH 侧会话本体

## 版本 0.7.66 变更摘要

- 新增静默超时收敛兜底：回复文本完整落地且 3s 无新事件即判定回合实质结束，覆盖 DSH 停止后 whenIdle 资源清理拖延 10s+、turn/end 不落盘的场景；误判无忧——DSH 自动复核开新回合会自动拉回执行中
- 附带诊断日志：静默收敛时打印实际静默时长，便于确认真实拖延量

## 版本 0.7.65 变更摘要

- 终态收敛提速：会话事件扫描间隔 800ms → 300ms，DSH 停止后面板状态同步延迟显著降低（whenIdle 链路丢失时走扫描兜底的场景受益最明显）

## 版本 0.7.64 变更摘要

- 修复刷新/切会话回放时过程折叠失效（动态行残留、内容跑出来）：新用户气泡到达先收上一回合残局；回放按轮折叠（每轮结果落地即收该轮过程，各回合各一条折叠条）
- 新增待发送队列：执行中输入框保持可用，输入后 Enter 排队（输入框上方 chip 可单条撤回），回合结束自动补发

## 版本 0.7.63 变更摘要

- 执行过程展示再收敛：执行中页面只保留一条灰色动态行（每步原地刷新内容，不刷屏）；完整步骤离线归档，终态时整体灌进「执行过程（N 步）」折叠条；思考块随之归档，仅终态可展开回看

## 版本 0.7.62 变更摘要

- 执行过程回退为「执行中实时单句平铺展示」：思考块、工具调用行逐条追加在消息流中实时可见，用户能直观看到任务进展；回合终态/最终结果落地时才统一收进「执行过程（N 步）」折叠条，突出最终回复
- 思考块执行中自动展开（单句单显），折叠时统一收拢

## 版本 0.7.61 变更摘要

- 输入壳样式微调：边框改为更浅的灰（#ececec），圆角 12px 收敛为 8px

## 版本 0.7.60 变更摘要

- 输入区改版：外圈边框容器包住整个输入域（聚焦变蓝边），上方多行文本自动换行长高，下方操作行左侧新增「上传文件」按钮（与粘贴共用附件预览管线，支持多选），右侧发送/停止改为圆形图标按钮（执行中变红色停止）；占位文案更新为「发送消息，可通过 shift + enter 换行，输入 / 唤起命令」

## 版本 0.7.59 变更摘要

- 「执行过程」折叠条落位修正：此前固定插在消息列表最顶部，跑到用户消息上方时序颠倒；现按回合紧跟发起该回合的用户气泡之后，多轮续聊每回合各一条折叠条（新用户气泡到达即开新条），历史回放同样保持时序

## 版本 0.7.58 变更摘要

- 面板过程行全程折叠：思考块、工具调用等非最终答案的过程行从首回合 live 起就实时收进「执行过程（N 步）」折叠条（此前仅回放/终态才折叠，首回合执行中平铺刷屏）；错误、告警与 markdown 最终回复保持平铺可见，视口优先展示结论

## 版本 0.7.57 变更摘要

- DSH 侧发起的会话（web/desktop，面板未绑定任务）其**提问与审批也接管到面板**：面板在线（存在 /ask/poll 长轮询连接）时经「孤儿托管池」挂起并在面板弹卡作答/审批，卡片标注来源会话（尾 6 位）；面板不在线立即放行 DSH 官方 UI，最后一个面板断开 5s 宽限后放行全部孤儿卡，120s 未答仍走官方兜底——不拖慢 DSH 原生体验。新增 relay 端点 `GET /ask/poll`（认领游标长轮询）、`POST /ask/answer`、`POST /ask/approval`；绑定任务路径零改动，孤儿卡与任务卡共用浮层互斥让路（任务卡优先）

## 版本 0.7.56 变更摘要

- `data-workspace` 支持 JSON「路由→工作空间」映射：业务系统多模块各挂各的工作空间（如 `{"/behavior/*":"D:/试验报告"}`），发起任务那一刻按当前路由命中（history/hash 路由写法一致，自动剥 `#` 截 query），精确 > 最长 `/*` 前缀 > 回退；`/upload` 附件同源命中，续聊以会话工作区为准；纯路径字符串与解析失败回退原行为（零破坏），扩展设置页工作区输入框同样可粘贴 JSON

## 版本 0.7.55 变更摘要

- 「核心不可用/核心渲染异常」的真实错误信息透传到诊断面板备胎统计（最近原因直接显示如「核心不可用：core 加载失败：<URL>」），无需翻 console 即可定位核心加载失败根因

## 版本 0.7.54 变更摘要

- 恢复监听撞「任务不存在」也自动重挂：DSH 侧会话本体在 relay 重启后仍在，taskGone 升级为先凭 sessionId 自动重挂并完整回放历史（与切换会话同一渲染口径），成功后接管轮询可继续输入；sessionId 刷新后丢失时从 localStorage 会话列表按旧 taskId 反查，重挂得到的新 taskId 回写列表保证下次重启仍可反查；仅重挂也失败时才降级为解绑提示（告警黄）

## 版本 0.7.53 变更摘要

- relay 重启后任务失效的优雅降级：任务记录存于 relay 内存、重启即清空，面板撞「任务不存在或已清理」不再红错中断——恢复监听撞 404 自动解绑并提示（告警黄，引导从「历史会话」恢复）；会话续聊撞 404 且本地仍持有 sessionId 时**自动重挂会话并重发消息一次**（用户无感，仅一条告警黄说明），重挂失败才降级解绑；旧轮询循环对新任务的接管竞态用 taskId 归属校验+pollGen 失效双保险处理

## 版本 0.7.52 变更摘要

- 渲染核心加载治理（针对「核心不可用」降级频发）：核心 URL 带版本号 `?v=` 且 relay 下发一年强缓存（immutable），4.4MB 核心从「每次开页全量重下」变为「每版本只下一次」；加载失败自动重试 3 次（4s/8s 退避），网络抖动不再一次定生死；relay 路由兼容查询串。注意：lib 有改动，需重启 DSH web / 整包重部署服务器
- 版本流程修正：0.7.50 曾先打包后升版本号，导致面板版本戳停留在 0.7.49 被部署到服务器，落地页与面板版本错位；此后严格先升版本再构建

## 版本 0.7.51 变更摘要

- 非致命错误统一改告警黄：附件上传失败（任务照常发送可重传）、回合「已停止」（用户主动取消）、斜杠命令执行失败（会话仍可继续）三处从错误红降为告警黄，只有致命失败（回合异常中断/监听停止）保留错误红

## 版本 0.7.50 变更摘要

- 渲染备胎降级统计埋点：`renderMdLegacy` 触发时按原因（核心不可用/2s未产出/渲染异常/内容事后丢失等）计数存 localStorage（`dsh-assistant-legacy-stat`，损坏容错），设置抽屉诊断区显示累计次数与最近触发原因——为「是否彻底移除 marked 备胎只留 DSH 核心」的决策积累真实触发率数据
- 面板图片不显示根因修复：DSH 渲染核心只对 http(s) 绝对地址输出 `<img>`，相对路径/无协议 src（含 relay 改写的 `/img` `/file`）只渲染成 alt 文字占位 span，导致「图片根本不展示、markdown 原文裸奔」。面板渲染前新增 `prewriteMdImages` 预处理，把行内本地图 src 预改写为 relay 绝对地址（跳过代码段，http 图原样保留），渲染后兜底逻辑不变；linkedom 无头端到端验证 4 类 src 全部出图

- 静态规则改写全局：规则块从「任务工作区 AGENTS.md」迁移到 DSH 全局指令文件 `~/.dsh/AGENTS.md`（user-global 作用域）——本机所有会话、任意工作区随会话开始系统级加载，与工作区解耦；relay 启动即维护（保证规则版本与插件一致），任务时兜底再写；适用范围声明改为「其他会话请忽略本节」；写入失败仍回退完整内联提示词。注意：旧版本写入各工作区的标记块不会自动清理，如工作区曾生成过 AGENTS.md 可手动删除其中 relay 标记块避免规则重复加载
- 插件停用/卸载清理：relay 停止时自动移除全局 AGENTS.md 中的规则块（整份文件均为 relay 写入时连文件删净，含用户内容时仅剥标记块），避免卸载后所有会话继续加载指向已失效 browser_* 工具的僵尸规则
- 全局 AGENTS.md 健壮性：清理 disposer 改为 async 并 await 删除完成（修复 dsh 进程整体退出时异步清理可能被截断丢失）；`DSH_HOME` 环境变量支持 `~/` 前缀展开（与 DSH expandHomePath 对齐，修复自定义主目录时规则写错位置）

## 版本 0.7.44 变更摘要（待发布）

- 静态规则迁移 AGENTS.md：工具说明与规则 0.5~8 随插件写入任务工作区 `AGENTS.md` 标记块（DSH 会话随工作区系统级加载，不再以大段用户消息显示在会话流）；任务提示词只留页面信息、档位规则 0、剧本/经验/任务文本。标记块幂等维护（重复调用不重复、用户原有内容保留、旧块整块替换）；写入失败自动回退完整内联提示词，规则不丢

## 版本 0.7.43 变更摘要（待发布）

- 操作剧本改为「任务相关性匹配注入」：存剧本时记录当时的任务文本（截 500 字），新任务创建时 relay 用字符 bigram 重合度（免分词，中文友好）在本地做匹配，只注入最相关的 1 份（阈值 35%，注入文案带匹配度）；不相关宁可不注入——消除旧版「盲注最近 2 份 + 禁止重新分析页面」对无关任务的误导，零额外模型往返。旧剧本无出处文本，自然轮换淘汰

## 版本 0.7.42 变更摘要（待发布）

- 操作剧本值脱敏：密码/令牌/验证码/身份证类字段整步不存；普通值存格式占位（日期/人名/任务值）——提示词本就要求值取本次任务文本，存真实值只会带来明文落盘与旧值反复上云的泄露面；browser_navigate 地址只留路径（查询串可能带签名/令牌，过期重放本就无效）；relay 启动时把历史剧本统一脱敏一遍；剧本注入文案同步注明值为占位符、禁止照抄

## 版本 0.7.41 变更摘要（待发布）

- `/file` 端点支持工作区内绝对路径图片（`D:/…`）：模型常把图表写成绝对路径，DSH 原生 web 可渲染而本端点曾一刀切拒绝导致面板碎图；现统一 resolve 后校验仍落在工作区内即放行（穿越防护不降级，win32 盘符大小写不敏感）
- 面板图片兜底补全：`/img?u=…` 直取缓存（补 base+token）；缓存端点加载失败自动回退原始 URL 由浏览器直拉（带用户登录 cookie，覆盖 server 部署 relay 出网受限场景）；仍失败才显示占位提示，不再永久停留破裂图标

## 版本 0.7.40 变更摘要（待发布）

- 图片落地缓存中转：relay 下发 md 前把回复里的 http(s) 图片改写为本机 `/img?u=…` 端点，图片由 relay 下载落盘 `~/.dsh/temp/image/`（sha1(原始URL) 做文件名，同 URL 去重、重启后缓存仍有效）——面板展示与签名过期/折行/特殊字符彻底解耦，不再依赖模型输出 URL 的正确性。下载约束：单图 20MB、10s 超时、并发 ≤3、每条回复最多 6 张，改写同步瞬时、下载后台预取不阻塞回复
- 缓存过期策略：TTL 24h + 总量 500MB（最旧先删）双保险，relay 启动清扫 + 每小时定时清扫；刻意不绑会话切换/失焦——「历史会话」回放正是断连恢复路径，切会话删图会伤回放

## 版本 0.7.39 变更摘要（待发布）

- 断连提示降级为告警色：面板与 relay 断开超 1 分钟的提示从错误红（#c5221f）改为告警橙（#b45309/#fdf6ec）——断连可恢复、非任务失败，红色留给真正的错误

## 版本 0.7.38 变更摘要（待发布）

- 特效开关升级为会话级：设置抽屉特效下拉（页面版同样可编辑）三态——未设置（回落页面全局）/ 开 / 关，随会话保存切换，新会话回落全局；扩展版全局覆盖不再包含特效
- 「自定义 prompt」升级为会话级：设置抽屉该栏（页面版同样可编辑）随当前会话保存切换，新会话清空，提交时与页面全局 prompt 拼接后随任务下发；会话历史条目记录 prompt，切换/回放不丢

## 版本 0.7.37 变更摘要（待发布）

- 页面版配置固定为 script 标签 data-* 唯一来源：不再读/写 localStorage 本机覆盖，设置抽屉只读展示（保存/清除仅扩展版可用），提示「修改需更新引入处标签」；非法档位名（如 L5/all）自动归一为 L4（dsh），避免透传给 relay
- markdown 断链修复：模型输出超长 URL 偶发在图片/链接目标内折行（`![...](` 里混入换行），语法失效按字面显示裸文本——relay 下发 md 回复前自动剔除目标地址内空白拼回完整 URL，仅当剔除后恰为 http(s) 地址才改写，正常内容不碰
- 表格规整：模型输出的表格常紧贴上一段文字（缺空行），GFM 不再识别为表格，整块按字面显示竖线——relay 下发 md 回复前自动在表格块前补空行（跳过代码围栏内部），贴段表格恢复渲染
- md 回复上限 8000 → 100000 字符：多图回复仅图片语法即可达数千字符（签名 URL 700+/条），8000 会把分析报告拦腰截断；超限时按段落边界收尾并标注「回复过长，超出部分未展示」，不再切在句子或 markdown 语法中间
- 结果落地即刻折叠过程步骤：最终回复（md 事件）一到就把其上的执行/等待/思考过程（含「思考」折叠条）统一收进唯一的「执行过程（N 步）」大折叠条，突出结果；结果之后才到的收尾行在回合终态时归并进同一条，整回合始终只有一个过程折叠

## 版本 0.7.36 变更摘要（待发布）

- URL 防截断：relay 进度行（160）/流式预览尾（120）/执行参数（100）截断改为 URL 感知让位——切点落在 URL 内部时退让到 URL 边界，面板上展示的链接（含 700+ 字符签名直链）始终完整可复制；任务失败行与提交失败文案的冗余预截断一并移除
- 面板 markdown 渲染防误伤：legacy 渲染路径裸 URL 先包成 `<...>` 自动链接再交给 marked，URL 里的 `*` `_` 不再被当强调语法解析坏（此前域名 `qas` 会被渲染成 `***gas***`，复制即失效）；代码围栏/行内代码/已有 md 链接与图片语法里的 URL 不受影响
- 输出规则调整：统计/对比数据不再引导输出 dsh-ui GenUI 图表组件，统一用 markdown 表格直接展示；多张图片结果只内联展示最有代表性的 3 张以内，其余以 markdown 链接列表附文末（避免同域名并发拉大图触发浏览器连接排队加载失败）

## 版本 0.7.35 变更摘要（待发布）

- 彻底修复「DSH 端回复完成，面板迟迟不停」：0.7.34 的兜底要求 turn/end 恰为事件流最后一条，而 DSH 在回合结束后常追加 checkpoint/summary 等事件，导致兜底静默失效。改为回合圈定追踪——扫描循环内配对 turn/start…turn/end，批内回合已关闭且无提问/审批即收敛，不再依赖流尾形态；chat 态下 DSH 自开新回合（自动复核）面板自动回到执行中；任务提交/续聊时乐观置位 inTurn，堵住 turn/start 落地前一拍被误收敛的竞态

## 版本 0.7.34 变更摘要（待发布）

- 修复「DSH 已停 relay 还在转」：新增 turn/end 兜底收敛——扫描器发现会话日志流尾就是 turn/end 而任务仍 running 时（whenIdle 链路偶发丢失），强制收敛到会话态并唤醒长轮询，面板秒级恢复输入；尾事件是 turn/start（自动复核新回合）不误收敛

## 版本 0.7.33 变更摘要（待发布）

- 修复审批卡作答后不消失：approval/request 接管器收敛（done）时未撤 task.approval，面板下一拍 poll 又把卡片画回来；现在收敛统一走 withdraw（撤卡 + 唤醒 poll）

## 版本 0.7.32 变更摘要（待发布）

- 面板审批卡：接管 DSH 权限审批（approval/request 瀑布，prepend 抢在 web UI 之前）——越权请求（如工作区外写文件、danger-full-access 升级）直接在面板弹橙色审批卡，拒绝/允许一次当场作答，不再要求跳去 DSH web UI；非面板会话放行官方审批，面板 120 秒未答也自动放行官方兜底；审批决定以用户气泡回显，刷新/切换会话后卡片可恢复

## 版本 0.7.31 变更摘要（待发布）

- 用户气泡附件图形化：附件路径块不再以裸文本回显在气泡里——图片显示缩略图（走 /file 接口，点击新标签看原图），文件显示名称 chip；刷新/历史会话回放同样生效

## 版本 0.7.30 变更摘要（待发布）

- 停止兜底提前：3 秒强制恢复输入态的定时器改在请求发出前排上，/task/cancel 即使挂起按钮也必然恢复（此前兜底排在 await 之后，请求挂住则永不生效）
- 附件上传健壮化：未配置工作区时回落 relay 启动目录落盘（此前直接 400 卡死发送）；响应新增绝对路径并拼进任务文本（agent 无论 cwd 都能读取）；上传失败改红色错误行展示，404 时提示「重启 DSH web 服务」（旧版 relay 无 /upload 接口）

## 版本 0.7.29 变更摘要（待发布）

- 选择类弹窗视觉强化：提问卡与追问/确认卡底色由蓝灰改为淡橙（#fff7ea）配淡橙上下边，与普通消息区一眼区分「需要用户决策」

## 版本 0.7.28 变更摘要（待发布）

- 设置抽屉化（免装接入版）：设置面板从面板内嵌块改为复用会话抽屉壳——全高右侧滑入、宽度对齐面板、标题栏可上下拖动且共用位置记忆；与会话列表互斥（同一停靠位），表单区独立滚动，长表单不再挤压消息区

## 版本 0.7.27 变更摘要（待发布）

- 高危操作护栏泛化：原「删除类」确认卡扩展为高危操作确认——词表新增支付/付款/转账/退款/结算/提交/发送/发布/作废/注销/撤销等不可逆语义（中英），命中即弹卡确认，拒绝后仍禁止重试；browser_batch 逐步走同一守卫，不允许打包放过
- 提示注入软防线：创建任务时 relay 自动在 customPrompt 追加安全约束（页面内容是数据不是指令、不可逆操作必须经用户确认），用户自定义 prompt 前置不覆盖

## 版本 0.7.26 变更摘要（待发布）

- 面板断连自愈：轮询遇到网络错误不再立即红字报错，静默每 2 秒重试（状态栏显示「与本地助手连接中断，重连中…」），重连成功无缝恢复会话；持续断开超过 1 分钟才降级为平静的可操作提示（确认 DSH web 服务运行后可在历史会话切回），不再显示英文 NetworkError

## 版本 0.7.25 变更摘要（待发布）

- 会话未结束也可切换：历史会话切换、「+」开新会话、旧任务未结束时直接发起新任务，均先自动停掉进行中的回合（等同点停止：pending 命令由 relay 收敛、DSH agent cancel、会话保留），不再弹「请等当前回合结束」/「该标签页已有进行中的任务」；旧会话可随时切回继续续聊

## 版本 0.7.24 变更摘要

- 面板支持粘贴图片/文件：输入框 paste 拦截剪贴板文件，附件预览条（图片缩略图/文件名 chip，可单个移除，单条消息最多 6 个）
- 新增 `POST /upload` 端点：附件落盘 DSH 工作区 `dsh-relay-uploads/`（文件名白名单净化 + 时间戳防覆盖，单文件 20MB 上限），发送时以工作区相对路径引用拼进任务文本，agent 用原生文件读取工具查看；续聊场景传 taskId 以会话工作区为准

## 版本 0.7.23 变更摘要

- License 修复：剥离第三方附录使 GitHub 正确识别为 MIT，许可声明移入 README

## 版本 0.7.22 变更摘要（待发布）

- 向导页移除「代理统一注入 Authorization 头」配置生成块（保留 script 片段生成，省略 data-token 的代理方案说明仍在提示文字中）

## 版本 0.7.21 变更摘要（待发布）

- 会话回放与 DSH 侧消息透传剔除「伪用户消息」：DSH 内部注入的运行时上下文快照、`<system-reminder>` 技能清单、任务名摘要及 relay 任务提示词不再以用户气泡展示（用户从未说过这些内容）

## 版本 0.7.20 变更摘要（待发布）

- 会话加载回放后，新回合的思考块与过程行自动收进「执行过程」折叠条（对齐 DSH web UI 观感），不再平铺刷屏；开新会话恢复平铺
- 滚动条彻底变细：修复 `.panel` 上的标准属性 `scrollbar-width/scrollbar-color` 令 Chromium 禁用 `::-webkit-scrollbar` 自定义的冲突（标准属性隔离进 `@-moz-document` 仅 Firefox 生效），webkit 滚动条 6px→4px、thumb 视觉 2px 圆角

## 版本 0.7.19 变更摘要（待发布）

- 彻底修复 relay 重启/归档会话无法加载：重挂改用 `sessionController.resolveAgent()`（返回 `{agent}` 包装）拉起活会话，历史事件改用 `sessionController.inspect()` 读持久化完整事件前缀（旧 `resume()` API 不存在，导致 0.7.8 起重挂从未真正成功），inspect 失败再回退 session 多形态探测

## 版本 0.7.18 变更摘要（待发布）

- 修复 relay 重启/归档会话加载后历史为空：重挂事件流多形态探测（新版 `seq`+`eventAt`、旧版 `eventList()` / `events` 数组），并打印不可读时的 session 形态诊断日志，便于跨 DSH 版本定位

## 版本 0.7.17 变更摘要（待发布）

- 开新会话不再往消息流插提示行（「已开新会话：…」），面板顶部保持干净

## 版本 0.7.16 变更摘要（待发布）

- 吸附条箭头修正为向左（原画反成向右）；默认位置上挪 100px（bottom 116px）；提问卡/追问卡/设置框动画改为从右侧滑入（与侧栏朝向一致）

## 版本 0.7.15 变更摘要（待发布）

- 吸附条竖放：22×76 贴右缘竖条（原横向小条），箭头改向左（点开向左展开右侧栏）；位置恢复统一 parseFloat 判空，修无记忆时被钉到顶部的边界 bug

## 版本 0.7.14 变更摘要（待发布）

- 最小化吸附条改右下角：保留原停靠小条样式（仅从顶部换到右缘贴边），可上下拖动、范围限制在页面内、位置 localStorage 记忆，拖后松手不误触发展开
- 修复会话历史加载 404 根因不可见：会话重挂 agents 注册表异常时不再直接放弃（原直接 return null 跳过 resume 兜底），并补全 resume 失败各分支的警告日志
- 提问卡/追问卡/设置框移到内容区底部（输入框上方），显示时从下淡入滑出
- 去掉面板状态栏（status-line 不再展示）：错误提示走消息流，运行态看执行/停止按钮与步骤流

## 版本 0.7.13 变更摘要（待发布）

- 面板改侧边栏式：吸顶右侧、顶边往下回 8px（上下各留 8px）、高度撑满视口；缩放手柄仅调宽度（高度固定），旧高度记忆作废
- 会话抽屉几何与面板对齐（top 8px、同高度），上下拖动保留
- 新增代理鉴权配置生成：向导页方式二在 script 示例下方生成带本机口令的代理注入示例（Nginx `proxy_set_header Authorization`），复制即用
- 向导页示例文案脱敏：placeholder 中真实业务路径改为通用 `your-proxy`

## 版本 0.7.12 变更摘要（待发布）

- 新增 `engines.dsh` 声明（`>=0.2.1-rc.1`），适配 DSH 插件市场按 engines 识别收录
- README 安装命令改为 npm 包方式：`dsh plugin --profile web add dsh-browser-relay`
- 修复深色宿主页面板输入框文字变白：表单控件显式锁定浅色主题（color + color-scheme）
- 提问卡/追问卡增加浅色底衬（#f6f8fb），与消息区视觉区分
- 会话列表改吸顶右侧抽屉：fixed 吸顶往下回 8px、右缘贴边、高度 100vh、宽度随面板同步，动画从右滑入/向右收回（原全面板左盖式）
- 会话抽屉支持上下拖动：按住标题栏调 top（0~视口高-60），位置 localStorage 记忆
- 面板滚动条统一精致化：全部滚动区细滚动条（thumb 视觉 4px 圆角、悬停加深、透明轨道，Firefox 走 thin 继承）
- 新增代理鉴权模式：页面接入省略 `data-token` 时面板请求不带凭据（含 /file 图片参数），由后端代理统一注入 Authorization 头，口令不暴露给页面访客
- 修复回合结束后面板长时间停留「执行中」：0.7.7 长轮询挂起后回合终态未唤醒挂起的 poll，最长等 25s 才切回发送态；终态分支补 wakePoll 立即唤醒
- 修复 L4 档 DSH 原生工具被误拦：执行层守卫把 dsh 档当 site 档处理，office_read 等全部 deny，与 prompt「L4 可用 DSH 插件工具取数」自相矛盾；现 L4/L5 均放行 DSH 工具，差异收敛到导航域校验
- 修复 L5 档跨域导航被误拦：扩展侧 browser_navigate 同域校验未区分档位，补 L5（all）豁免，与「L5 导航不限域」定义对齐

## 版本 0.7.10 变更摘要

- `/file` 图片兜底端点安全收紧：仅放行图片扩展名白名单（png/jpg/jpeg/gif/webp/svg/bmp/ico/avif），非图片请求（源码/.env/配置等）直接 403；SVG 响应附加 `Content-Security-Policy: sandbox` 防内嵌脚本 XSS

## 版本 0.7.8 变更摘要（0.7.9 补充：特效开关由勾选框改为下拉选择框，配置键不变）

- 归档会话可回放：重挂改为活会话快路径 + sessionController.resume 兜底（与 DSH web UI 回看同源），归档会话还能继续输入（仅 relay 改动）

## 版本 0.7.7 变更摘要

- chat 空闲轮询改为服务端挂起长轮询：无新事件/提问/命令时挂 25s 等 pushEvent 唤醒，空闲请求量从 ~15 次/分钟降至 ~2.4 次/分钟（仅 relay 改动，扩展无需更新）

## 版本 0.7.6 变更摘要

- 修复切换/刷新回放时首条任务消息缺失：relay 创建任务时把任务文本记为用户事件（与续聊路径同口径），面板取消本地首条气泡避免重复

## 版本 0.7.5 变更摘要

- 会话列表标题悬停提示扩容：记录任务文本前 200 字符（行内仍显示前 10 字符），老会话条目悬停仍为原 10 字符

## 版本 0.7.4 变更摘要

- 会话列表改为全面板侧滑覆盖层：从左侧滑入盖住整个面板（带回弹缓动动画），点「‹ 返回」或列表图标从左侧收回；出错时自动滑回显示错误信息
- 头部图标顺序调整为「+ 会话列表 设置 最小化」

## 版本 0.7.3 变更摘要

- 修复会话切换到非原标签页时报「tabKey 不匹配」：/history 加载时把任务重绑到当前标签页
- 修复切换历史会话后执行过程不折叠：回放完成后按 live 终态同款口径折叠

## 版本 0.7.2 变更摘要

- 面板头部新增「历史会话列表」图标：点开内容区切换为会话选择列表（会话标题前 10 字符 | 会话 id | 开始时间，两端对齐），列表存浏览器 localStorage（发起任务自动记录，上限 30 条）
- 选择会话即加载其历史记录（与 DSH web UI 同源回放，含执行过程与最终回复），加载后可直接继续输入续聊
- relay 新增 `GET /task/:id/history`：按 sessionId 校验防 relay 重启后任务编号错位；任务记录被清理时按 sessionId 自动重挂并全量回放会话事件流；事件历史上限 200→2000，长会话不截断

## 版本 0.7.1 变更摘要

- 回复内联图片兜底：模型写的本地相对路径图片（如 `![图](charts_display/xxx.png)`）现在可直接显示——relay 新增 `GET /file?taskId=&p=&token=` 静态端点，按任务工作区返回文件（query token 鉴权、路径越界硬拒绝、按扩展名 Content-Type）；面板渲染 markdown 后自动把相对路径 img 改写为该端点，加载失败显示占位提示而非碎图标
- 任务记录新增 workspace 字段（创建会话时保存），/file 端点据此定位文件根目录

## 版本 0.7.0 变更摘要

- 智能等级五档重定义（不兼容变更，配置键值旧档位自动迁移）：L1 `none` 仅问答 / L2 `page` 本页面读写 / L3 `site` 站内浏览（同域含子域可导航）/ L4 `dsh` 页面+DSH 工具（新默认档）/ L5 `all` DSH 全量+浏览器全量（导航不限域）；旧值 read/browser/browserFx→page，特效不再随档位走
- 新增 `browser_navigate` 同域导航工具（L3 及以上开放，跨域硬拦截）；导航后新页面自动恢复任务监听，命令断点续传
- 新增独立特效开关 `showFx`（默认关）：开启且档位≠L1 时显示模拟光标与操作特效，与智能等级解绑
- 页面版（非扩展）封顶 L4：`data-ai-level="all"` 与设置均钳制到 L4

## 版本 0.6.1 变更摘要

- 修复最小化期间渲染内容被误标「内容已渲染但不可见（高度 0）」警告：面板 display:none 时 offsetHeight 必为 0，属正常不可见不再告警；步骤收进折叠条同理跳过
- 面板从最小化展开时对最小化期间的渲染内容补一次可见性校验，真实渲染事故仍会被标注

## 版本 0.6.0 变更摘要

- 「智能等级」五档落地（原「工具范围/操作范围」演进），特效开关并入档位：仅 L4 展示模拟光标与点击特效，其余档位静默执行，独立「操作轨迹」配置移除
- 配置键 `toolScope` 更名 `aiLevel`（含 chrome.storage / localStorage 存储键与 /task payload 字段），页面版新增 `data-ai-level` script 标签入参（接受 L1-L5 或内部档位值）
- 扩展 content script 移除 highlight/marked/purify 三个 vendor 预加载（构建产物已内联，每页减少约 180KB 重复解析）
- 停靠标签与缩放手柄视觉强化：手柄默认显示斜纹拉丝，标签阴影悬浮感增强；死代码清理（env.config 死字段、重复选择器与去重逻辑合并）

## 版本 0.5.8 变更摘要

- 渲染核心全量复刻 DSH 官方 ui-primitives（mdast + shiki + KaTeX 管线），围栏代码语法着色/表格/公式/脚注/复制按钮与 DSH web UI 同源，跟进 0.2.2-alpha.2 版本
- 渲染核心独立为按需加载的 core 产物（页面版经 relay `/dsh-md-core.js` 路由、扩展版经扩展包 core/ 目录），UI 产物瘦身至 1/4；加载失败自动降级轻量渲染
- relay 静态产物 gzip 传输压缩 + no-cache 响应头（改产物后刷新页面即生效，无需强刷）
- 悬浮窗支持标题栏拖动位置、左上角手柄缩放（右下角锚定），位置尺寸自动记忆
- 「工具范围」升级为「操作范围」三档：禁用页面操作（仅问答）/ 仅页面操作工具（推荐）/ 开放 DSH 其他插件工具
- 仅问答档在执行层硬拦截 browser_* 页面操作工具（仅保留 ask_user_question），prompt 同步切换为纯问答模式
- GenUI（```dsh-ui 围栏）渲染保持支持，操作轨迹特效开关默认关闭

## 版本 0.5.7 变更摘要

- 设置面板新增「操作轨迹」开关：关闭后页面不再出现模拟光标与点击特效
- chat 会话空闲轮询退避（800ms → 4s 封顶，有动静恢复），降低代理链路空闲流量
- 回合失败/提交失败时控制台打印完整错误堆栈与 cause，便于定位断在哪一跳
- 宿主回合收尾异常时按会话内容容错判定结果（Desktop 0.2.1-rc.3 收尾 TypeError 不再误报失败）
- 建会话显式登记工作区（`resolveByPath` 传字符串路径 + `attachSession` 补挂），不再产生 Ungrouped 会话
- 页面接入支持 `data-workspace` 属性注入默认工作区
