// dsh-browser-relay：DSH 与浏览器之间的通信桥（cordis 插件，零第三方依赖）。
// 扩展任务在 DSH 创建会话由 agent 执行，页面操作经 browser_* 工具桥接回扩展；Bearer token 鉴权。

import http from "node:http";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { CORS_HEADERS, json, jsonBody } from "./apis/http.js";
import { gateTool, AI_LEVELS } from "./ai-levels.js";
import { BRIDGE_TOOLS } from "./bridge-tools.js";
import {
  STREAM_PHASES,
  makeStreamEvent,
  makeStreamId,
  makeFinalStreamMeta,
  normalizeBlockType,
} from "./stream-protocol.js";
import { memory, readMemory } from "./apis/memory.js";
import { readJson, writeJson } from "./apis/fs-json.js";
import { landing, extensionZip, assistantJs, coreJs, genuiAsset, pluginAsset } from "./apis/wizard.js";
import { attachmentRoute, fileRoute, uploadRoute } from "./apis/files.js";
import { rewriteMdImages, serveImg, startImgSweeper } from "./apis/imgcache.js";
import {
  createTaskRoute,
  skillsRoute,
  commandRoute,
  messageRoute,
  answerRoute,
  approvalRoute,
  pollRoute,
  streamRoute,
  historyRoute,
  byTabRoute,
  resultRoute,
  cancelRoute,
  registryRoute,
  sessionsStatusRoute,
} from "./apis/tasks.js";
import { askPollRoute, askAnswerRoute, askApprovalRoute, wakeAskPolls } from "./apis/ask.js";
import { McpGateway } from "./apis/mcp.js";

const name = "browser-relay";
// tools：注册 browser_* 页面操作工具；其余服务任务时惰性获取
const inject = ["tools"];
// 版本号直接读 package.json，避免硬编码后忘记跟版本迭代走（此前落地页一直显示 0.7.35 即此因）
const RELAY_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  } catch {
    return "unknown";
  }
})();

async function apply(ctx, config) {
  const port = Number(config?.port) > 0 ? Number(config.port) : 9916;
  const dshDir = path.join(os.homedir(), ".dsh");
  // 读小文件并去空白，失败返回空串
  async function readTrim(f) {
    try {
      return (await fs.promises.readFile(f, "utf8")).trim();
    } catch {
      return "";
    }
  }
  // 口令：patch 配置优先，否则读/生成 ~/.dsh/browser-relay-token（每机一把，防 drive-by）
  let tokenSource = "patch 配置";
  let token = String(config?.token ?? "");
  if (!token) {
    const tokenFile = path.join(dshDir, "browser-relay-token");
    tokenSource = tokenFile;
    token = await readTrim(tokenFile);
    if (!token) {
      token = crypto.randomBytes(24).toString("hex");
      await fs.promises.mkdir(dshDir, { recursive: true });
      await fs.promises.writeFile(tokenFile, token + "\n");
    }
  }
  if (!token) {
    throw new Error(`browser-relay: 鉴权口令为空（${tokenSource}）`);
  }

  // 操作剧本：同页成功执行过的 batch 步骤序列，下次同页面任务注入 prompt 免重新分析。
  // 值脱敏：密码/令牌类字段整步不存；普通值存格式占位（日期/人名/任务值）——提示词本就要求
  // 值一律取本次任务文本，存真实值只会带来明文落盘与旧值反复上云的泄露面
  const playbookFile = path.join(dshDir, "browser-relay-playbook.json");
  const PLAYBOOK_PAGE_CAP = 3; // 每页保留剧本数
  const SENSITIVE_LABEL = /(密码|口令|密钥|秘钥|令牌|验证码|身份证|passwd|password|pwd|secret|token)/i;
  function sanitizeSteps(steps) {
    return (Array.isArray(steps) ? steps : [])
      .map((s) => {
        const args = { ...(s?.args ?? {}) };
        if (SENSITIVE_LABEL.test(String(args.label ?? ""))) return null; // 密码类整步不存
        for (const k of ["text", "value"]) {
          if (typeof args[k] === "string" && args[k])
            args[k] = /日期|时间/.test(String(args.label ?? ""))
              ? "日期"
              : /姓名|人名|负责人|联系人|填报人/.test(String(args.label ?? ""))
                ? "人名"
                : "任务值";
        }
        // 导航地址只留路径：查询串可能带签名/令牌，且过期后重放本就无效
        if (typeof args.url === "string" && args.url) {
          try {
            const u = new URL(args.url);
            args.url = u.origin + u.pathname;
          } catch {}
        }
        return { tool: s?.tool, args };
      })
      .filter(Boolean);
  }
  async function savePlaybook(pageKey, steps, origin) {
    try {
      const pb = await readJson(playbookFile);
      const list = (pb[pageKey] ?? []).filter(Boolean);
      // origin＝当时任务文本（截 500 字）：下次任务按它做相关性匹配，只注入真正相似的剧本
      list.push({ steps: sanitizeSteps(steps), origin: String(origin ?? "").slice(0, 500), ts: Date.now() });
      pb[pageKey] = list.slice(-PLAYBOOK_PAGE_CAP);
      await writeJson(playbookFile, pb);
    } catch {
      /* 剧本存取失败不影响任务 */
    }
  }
  const readPlaybook = async (pageKey) => (await readJson(playbookFile))[pageKey] ?? [];
  // 任务相关性匹配：字符 bigram 重合度（免分词，中文友好），重合度按剧本出处文本计
  // （containment：出处里的 bigram 有多少出现在新任务里），只注入最相关的一份
  const PLAYBOOK_MATCH_MIN = 0.35; // 阈值：低于视为不相关，宁可不注入也不误导
  function taskSimi(newText, originText) {
    const grams = (s) => {
      const t = String(s ?? "").toLowerCase();
      const set = new Set();
      for (let i = 0; i < t.length - 1; i++) {
        const g = t.slice(i, i + 2);
        if (/[\u4e00-\u9fa5a-z0-9]{2}/.test(g)) set.add(g);
      }
      return set;
    };
    const B = grams(originText);
    if (!B.size) return 0;
    const A = grams(newText);
    let hit = 0;
    for (const g of B) if (A.has(g)) hit++;
    return hit / B.size;
  }
  // 启动时把历史剧本统一脱敏一遍（旧版本存过明文值）：失败不影响服务
  (async () => {
    try {
      const pb = await readJson(playbookFile);
      let dirty = false;
      for (const k of Object.keys(pb)) {
        const list = (pb[k] ?? [])
          .filter(Boolean)
          .map((p) => ({ ...p, steps: sanitizeSteps(p.steps) }))
          .slice(-PLAYBOOK_PAGE_CAP);
        if (JSON.stringify(list) !== JSON.stringify(pb[k])) dirty = true;
        pb[k] = list;
      }
      if (dirty) await writeJson(playbookFile, pb);
    } catch {}
  })();

  // ---------- 浏览器任务桥：DSH 会话 ↔ 扩展命令执行 ----------
  const WATCH_INTERVAL_MS = 300; // 会话事件扫描间隔（DSH 停止后 relay 兜底感知延迟的上限，越低终态收敛越快）
  // 历史回放/live 透传剔除的「伪用户消息」：DSH 内部注入与 relay 任务提示词（用户从未输入这些内容）
  const INTERNAL_USER_NOISE =
    /^你正在通过用户的浏览器扩展|^Current runtime context|^Current DeepSeek Harness|^任务名「|^已注入运行时上下文|<system-reminder>|^A skill is a reusable|^You are repeating the exact same tool call|^Time sampled while preparing turn|^Repeated tool call detected:/;
  const tasks = new Map(); // taskId -> task
  const sessionTasks = new Map(); // sessionId -> task（工具按会话路由）
  let taskNonce = 0;

  // ---------- 标签页前台会话（多会话并行）----------
  // 一个标签页的面板同一时刻只显示一个会话；其余会话可在后台继续执行，但不允许操作页面：
  // 页面只有一个，两个会话先后操作会互相干扰（A 读完页面、B 把页面点走、A 点错元素）。
  // 面板每拍 poll / 切换会话 / 发消息都会把自己正在显示的会话登记为该标签页的前台会话
  const tabActive = new Map(); // tabKey -> 前台 sessionId
  const BG_PAGE_DENIED = {
    ok: false,
    message:
      "该会话正在后台运行（用户已切换到其他会话），不允许操作页面。请不要再调用 browser_* 工具：改用不依赖页面内容的方式完成回答；确实需要操作页面的部分，请向用户说明需切回本会话后再发。",
  };
  // 未登记过前台会话的标签页（外部 API 消费者、relay 刚重启）不拦，保持旧行为
  const isBackgroundTask = (task) =>
    !!task?.sessionId && !!task.tabKey && tabActive.has(task.tabKey) && tabActive.get(task.tabKey) !== task.sessionId;
  function markActive(task) {
    if (!task?.tabKey || !task.sessionId) return;
    if (tabActive.get(task.tabKey) === task.sessionId) return;
    tabActive.set(task.tabKey, task.sessionId);
    // 刚切走的会话排队中（尚未下发执行）的页面命令立即作废，不等 120s 工具超时
    for (const t of tasks.values()) {
      if (t === task || !t.sessionId || t.tabKey !== task.tabKey) continue;
      for (const c of t.pending.splice(0)) c.settle(BG_PAGE_DENIED);
      for (const w of t.pollWaiters.splice(0)) w();
      for (const w of t.sseWaiters?.splice(0) ?? []) w();
    }
  }

  // 取回合内最后一条非空 assistant 文本 + 回合结束原因
  function summarizeSession(session, firstSeq) {
    let text = "";
    let reason;
    for (let seq = firstSeq; seq < session.seq; seq++) {
      const ev = session.eventAt(seq);
      if (!ev) continue;
      if (ev.type === "assistant/message") {
        const joined = (ev.data?.message?.content ?? [])
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join("");
        if (joined) text = joined;
      } else if (ev.type === "turn/end") {
        reason = ev.data?.reason;
      }
    }
    return { text, reason };
  }

  function wakePoll(task) {
    for (const w of task.pollWaiters.splice(0)) w();
    for (const w of task.sseWaiters?.splice(0) ?? []) w(); // 原生 SSE 逐事件流（poll 保留兼容）
  }

  // ---------- 孤儿托管池：DSH 自发会话（面板未绑定任务）的提问/审批，面板在线时经 /ask/* 接管作答 ----------
  const askHolds = new Map(); // holdId -> { kind, sessionId, data, resolve, fallback, timer }（Map 有序：poll 各取最旧一条）
  const askSeen = { t: 0 }; // 仅 /ask/poll 访问时更新（面板在线判定靠它）
  const ASK_ONLINE_MS = 30_000; // 心跳有效窗。0.9.22 起 ≥ ask 长轮询挂起上限（25s）+余量：
  // /ask/poll 无卡时挂 25s，挂起期间 relay 每秒自行续 askSeen（面板无需另发心跳）；窗口必须盖过挂起时长，
  // 否则挂起后半程被判离线、孤儿卡被 2s 离线扫描误放走官方 UI
  // 「面板在线」判定全靠 /ask/poll 心跳刷新 askSeen（SSE 推送连接判定已随 0.10.13 删通道移除），
  // 避免提问卡/审批卡被离线扫描（2s）误判放行官方 UI
  const askOnline = () => Date.now() - askSeen.t < ASK_ONLINE_MS;
  let askSweepTimer = null; // 0.9.31 起孤儿托管停用恒空转：扫描器不再启动（保留声明防 env 导出悬空）
  let askNonce = 0; // 孤儿卡 holdId 自增序号
  // 离线放行扫描：孤儿卡在池期间每 2s 查一次心跳，面板超过一个心跳窗无轮询（关页/断网）则放行全部孤儿卡
  //（走官方 UI，不拖慢 DSH 原生体验）；0.8.18 前靠长轮询连接断开 + 5s 宽限实现，短轮询下改为心跳超时判定
  function ensureAskSweep() {
    if (askSweepTimer) return;
    askSweepTimer = setInterval(() => {
      if (!askHolds.size) {
        clearInterval(askSweepTimer);
        askSweepTimer = null;
        return;
      }
      if (!askOnline())
        for (const h of [...askHolds.values()]) h.fallback(); // 放行官方兜底，结果回灌收敛挂起
    }, 2000);
  }
  // 托管一个孤儿请求（0.9.31 起停用：两个调用点已改为直接 next() 放行官方 UI——面板只服务自己发起的
  // 会话，孤儿卡随砍）。函数与 askHolds 池、/ask/* 端点保留仅为 API 兼容，正常流量下永远不再进池
  function holdForPanel(kind, sessionId, data, request, next) {
    const holdId = `hold-${++askNonce}`;
    data.callId = holdId; // 面板回传标识统一用 holdId（官方 callId 仅绑定任务路径需要），杜绝跨会话撞号
    return new Promise((resolve) => {
      const entry = { kind, sessionId, data, resolve: null, fallback: null, timer: null };
      const done = (value) => {
        clearTimeout(entry.timer);
        request.signal?.removeEventListener("abort", onAbort);
        if (askHolds.get(holdId) === entry) askHolds.delete(holdId);
        wakeAskPolls(); // 唤醒挂起中的 /ask/poll（0.9.22）：答/撤/超时/中止产生的空快照毫秒级送达，不等 25s 超时
        resolve(value);
      };
      const onAbort = () => done(kind === "approval" ? "cancelled" : undefined);
      const fallback = () => {
        if (askHolds.get(holdId) !== entry) return;
        askHolds.delete(holdId);
        Promise.resolve(next()).then(done, done); // 放行官方兜底，结果回灌收敛挂起
      };
      entry.resolve = done;
      entry.fallback = fallback;
      askHolds.set(holdId, entry);
      wakeAskPolls(); // 唤醒挂起中的 /ask/poll（0.9.22）：新卡毫秒级送达，替代原 3s 短轮询的发现延迟
      ensureAskSweep(); // 卡在池期间启动心跳扫描：面板离线即放行
      entry.timer = setTimeout(fallback, 120_000);
      request.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  // MCP streamable-http 网关（0.9.12）：browser_* 桥对外暴露为标准 MCP server（/mcp 路由）。
  // 默认关闭（mcp.enabled）：DSH 插件模式原生 browser_* 已注册，两套同义工具并存只会浪费上下文与审批项
  const mcpEnabled = config?.mcp?.enabled === true;
  const mcpTools = config?.mcp?.tools === "all" ? "all" : "safe"; // safe=6 个页面操作；all 追加 execute_js/batch/navigate
  // McpGateway 的 pushSys 注入必须等合成便捷函数声明后（0.10.0 曾提前构造触发 TDZ ReferenceError，插件激活失败）
  // URL 感知截断：切点落在 URL 内部时让位到 URL 边界（头切退到 URL 前，尾切进到 URL 后）。
  // 签名 URL 可达 700+ 字符，硬截会产生「复制即失效」的断链，面板上展示的链接必须始终完整
  function cutKeepUrl(s, cap, tail = false) {
    s = String(s);
    if (s.length <= cap) return s;
    let cut = tail ? s.length - cap : cap;
    for (const m of s.matchAll(/https?:\/\/\S+/g)) {
      const a = m.index;
      if (a >= cut) break;
      const b = a + m[0].length;
      if (cut < b) cut = tail ? a : b;
    }
    return tail ? s.slice(cut) : s.slice(0, cut);
  }
  // ---------- 事件单轨（0.10.0 重构）：DSH SSE 同构信封即唯一事件流 ----------
  // task.events 直接存 DSH wire 同构信封 {type,seq,time,data,...}——journal 透传与 relay 合成共用一个数组，
  // 不再有 legacy 文本行、task.native 双轨与 j:1 去重标记。
  // relay 合成事件一律借用 DSH 真实类型（poll 里的 type 与 DSH SSE 100% 一致）：
  //   通知行→system/message、命令进度→tool/call+tool/result、用户回显→user/message。
  // data 原样引用不做有损压缩（arguments 原始 JSON 串、content 块数组、工具 meta 展示卡全保留）。
  // seq 单一自增空间：poll 的 after 游标语义不变（单调不回退）。
  // 传输层：纯长轮询唯一通道（0.10.13 起 SSE 推送中心已整体删除，用户已明确禁 SSE 自动探测/回退）
  const NATIVE_TYPES = new Set([
    "user/message",
    "assistant/message",
    "system/message", // relay 合成通知行（DSH journal 同名类型的同构借用）
    "tool/call",
    "tool/result",
    "deliverables/presented",
    "turn/start",
    "turn/end",
    "step/start",
    "step/end",
    // 面板还原（P1）：todo 清单/命令横幅/重试提示/压缩折叠
    "todo/write", // 清单快照 latest-wins
    "plan/mode", // 计划模式开关
    "session/title", // 会话标题（元数据，面板不渲染）
    "approval/asked", // 审批三件套：面板审批卡走快照通道，native 仅留档防未来双卡
    "approval/decided",
    "approval/policy",
    "command/run", // 命令横幅卡
    "command/done",
    "llm/retry", // 灰色提示行
    "llm/retry-started",
    "image/offload", // 图片卸载改写标记（元数据，面板不渲染）
  ]);
  function pushEnvelope(task, ev, dataOverride) {
    if (!ev || !NATIVE_TYPES.has(ev.type)) return;
    let data = dataOverride ?? ev.data ?? {};
    // 在线 md 图改写（0.10.51）：`![alt](http…)` → `![alt](/img?u=…)`，relay fire-and-forget 预取
    // 落盘缓存（~/.dsh/temp/image/）。此前 rewriteMdImages 已导出但从未接线，面板只能拿到易过期/
    // 折行损伤的原始外链。不触碰 DSH 原始事件对象：命中才克隆 content 路径
    if (
      ev.type === "assistant/message" &&
      Array.isArray(data?.message?.content) &&
      data.message.content.some(
        (b) => b?.type === "text" && /!\[[^\]]*\]\(https?:\/\//.test(String(b.text ?? "")),
      )
    ) {
      data = {
        ...data,
        message: {
          ...data.message,
          content: data.message.content.map((b) =>
            b?.type === "text" && /!\[[^\]]*\]\(https?:\/\//.test(String(b.text ?? ""))
              ? { ...b, text: rewriteMdImages(b.text) }
              : b,
          ),
        },
      };
    }
    const item = {
      seq: ++task.seq,
      type: ev.type,
      time: ev.time ?? Date.now(),
      data,
    };
    // 信封扩展字段原样透传：surfaceOp（压缩 replace 折叠的关键）与 sourceEventSeqs。
    // compaction 摘要落在紧随其后的 user/message 的 surfaceOp:{op:'replace',startSeq,endSeq} 上。
    // js = DSH journal seq（采集点回填）：surfaceOp/sourceEventSeqs 引用的是 journal seq 空间，
    // 与 relay 本地 task.seq 不是同一空间，面板折叠映射必须用 js
    if (typeof ev.js === "number") item.js = ev.js;
    if (ev.surfaceOp !== undefined) item.surfaceOp = ev.surfaceOp;
    if (ev.sourceEventSeqs !== undefined) item.sourceEventSeqs = ev.sourceEventSeqs;
    // 统一标准流协议（0.11.25）：流式 delta/final/abort 元数据原样随信封下发
    if (ev.stream !== undefined) item.stream = ev.stream;
    task.events.push(item);
    // 上限 1000：信封载荷偏大（content 块/meta 卡），整段回放历史靠 history 端点（全量重挂），
    // 内存内保最近 1000 条足够 poll 增量与热回放
    if (task.events.length > 1000) task.events.splice(0, task.events.length - 1000);
    wakePoll(task);
  }
  // relay 合成便捷函数：信封形状与 journal 事件完全一致，面板零新增分支
  const pushSys = (task, text) =>
    text &&
    pushEnvelope(task, {
      type: "system/message",
      time: Date.now(),
      data: {
        message: { role: "system", source: { kind: "relay" }, content: [{ type: "text", text: String(text).slice(0, 2000) }] },
      },
    });
  // 用户消息回显（面板提交/提问回答/审批决定）：信封入流 + 防双发窗口旁路（0.9.14 语义迁到显式字段）
  // extraSource：附加来源结构（如提问卡回复的 questions/answers，对齐 DSH user-question-reply 形状），面板按选项气泡渲染
  const pushUserMsg = (task, text, kind, extraSource) => {
    if (!text) return;
    task.lastUserEcho = { text: String(text), at: Date.now() }; // 同文本防双发窗口依据；cancelRoute 置 at=0 解除窗口
    pushEnvelope(task, {
      type: "user/message",
      time: Date.now(),
      data: {
        message: {
          role: "user",
          source: { kind, ...(extraSource && typeof extraSource === "object" ? extraSource : {}) },
          content: [{ type: "text", text: String(text).slice(0, 2000) }],
        },
      },
    });
  };
  // MCP 任务命令进度（无 DSH 会话无 journal，面板执行行全靠合成信封）
  const pushToolCall = (task, callId, name, args) =>
    pushEnvelope(task, {
      type: "tool/call",
      time: Date.now(),
      data: { callId: String(callId), name: String(name), arguments: JSON.stringify(args ?? {}) },
    });
  const pushToolResult = (task, message, error) =>
    pushEnvelope(task, {
      type: "tool/result",
      time: Date.now(),
      data: {
        message: String(message ?? "").slice(0, 2000),
        ...(error ? { error: { name: "Error", message: String(error).slice(0, 200) } } : {}),
      },
    });
  const mcpGateway = new McpGateway({ version: RELAY_VERSION, tasks, pushSys });

  // 提问统一形状（两路检测共用）
  const toQuestion = (callId, questions) => ({
    callId: String(callId),
    questions: (questions ?? []).map((x) => ({
      id: String(x.id ?? ""),
      question: String(x.question ?? ""),
      header: x.header ? String(x.header) : "",
      options: (x.options ?? []).map((o) => String(o.label ?? "")),
      multiSelect: !!x.multiSelect,
    })),
  });

  // 开放提问应答器：面板会话抢先接管问题卡；非面板会话面板在线时也托管（孤儿卡），不在线放行；
  // 绑定任务卡面板在线期间一直持卡等回答，离线（关页/断连）才撤卡放行官方兜底；孤儿卡仍 120s 未答放行
  ctx.on(
    "user-questions/request",
    (request, next) => {
      const sessionId = String(request?.agent?.session?.id ?? "");
      const task = sessionId ? sessionTasks.get(sessionId) : null;
      if (!task) {
        // 无绑定任务：DSH 自发会话——0.9.31 起不再托管孤儿卡（面板只服务自己发起的会话），
        // 一律放行官方 UI。/ask/* 端点与托管池保留但恒为空（API 兼容，外部消费者拿到的快照恒 {null, null}）
        // 排查留痕（0.10.25）：「DSH 弹卡面板无卡」必经此分支——远程复现时看 relay 控制台这行即可定案
        console.warn(
          `[dsh-browser-relay] 提问放行 DSH 官方 UI（无绑定任务：sessionId=${sessionId || "<空>"}，题目=${String(request?.questions?.[0]?.question ?? "").slice(0, 60)}）`,
        );
        return next();
      }
      const heldCallId = String(request.wait?.callId ?? `open-${task.id}-${Date.now()}`);
      console.log(`[dsh-browser-relay] 提问卡接管（任务 #${task.id}，callId=${heldCallId}）`); // 排查留痕（0.10.25）
      task.question = toQuestion(heldCallId, request.questions);
      task.statusText = "等待回答";
      wakePoll(task);
      const withdraw = () => {
        if (task.question?.callId === heldCallId) {
          task.question = null;
          wakePoll(task);
        }
      };
      return new Promise((resolve) => {
        const done = (value) => {
          clearInterval(timer);
          request.signal?.removeEventListener("abort", onAbort);
          if (task.openResolve === done) task.openResolve = null;
          resolve(value);
        };
        const onAbort = () => {
          withdraw();
          done(undefined);
        };
        // 不设 120s 固定超时：超时撤卡后 agent 阻塞在提问上、事件流静止，投影兜底扫描不再触发，
        // 面板永久丢卡（「提问卡有时出有时不出」根因）。改为面板在线一直持卡等回答，
        // 离线（关页/断连 2s 内）才撤卡放行官方兜底，对齐孤儿卡 ensureAskSweep 语义
        const timer = setInterval(() => {
          if (task.openResolve !== done) return; // 已回答/已收敛/已中止
          if (!askOnline()) {
            clearInterval(timer);
            task.openResolve = null;
            withdraw();
            Promise.resolve(next()).then(done, done);
          }
        }, 2000);
        task.openResolve = done;
        request.signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    { global: true, prepend: true },
  );

  // 权限审批接管：DSH 越权请求（如 workspace-write→danger-full-access）原本只在 DSH web UI 弹卡，
  // 面板会话完全看不到导致 agent 永久挂起。这里抢先托管：面板弹审批卡，用户在面板上允许/拒绝；
  // 非面板会话面板在线时也托管（孤儿卡）；面板不在线放行官方审批 UI；绑定任务卡面板在线期间一直
  // 持卡等审批，离线（关页/断连）才放行官方兜底（孤儿卡仍 120s 未答放行）
  ctx.on(
    "approval/request",
    (request, next) => {
      const sessionId = String(request?.agent?.session?.id ?? "");
      const task = sessionId ? sessionTasks.get(sessionId) : null;
      if (!task) {
        // 无绑定任务：DSH 自发会话——0.9.31 起不再托管孤儿审批卡，一律放行官方审批 UI（同提问分支）
        // 排查留痕（0.10.25）：远程「DSH 弹审批卡面板无卡」复现时看这行定案
        console.warn(
          `[dsh-browser-relay] 审批放行 DSH 官方 UI（无绑定任务：sessionId=${sessionId || "<空>"}，工具=${String(request?.toolName ?? "")}）`,
        );
        return next();
      }
      console.log(`[dsh-browser-relay] 审批卡接管（任务 #${task.id}，工具=${String(request?.toolName ?? "")}）`); // 排查留痕（0.10.25）
      task.approval = {
        id: String(request.wait?.callId ?? `appr-${task.id}-${Date.now()}`), // 稳定游标：面板 seenA 比对用（0.9.24）
        toolName: String(request.toolName ?? ""),
        reason: String(request.reason ?? ""),
      };
      task.statusText = "等待审批";
      wakePoll(task); // 审批卡走快照通道（task.approval），不再推文本行（0.10.0 单轨）
      const withdraw = () => {
        if (task.approval) {
          task.approval = null;
          if (task.status === "running") task.statusText = "执行中";
          wakePoll(task);
        }
      };
      return new Promise((resolve) => {
        const done = (value) => {
          clearInterval(timer);
          request.signal?.removeEventListener("abort", onAbort);
          if (task.approvalResolve === done) task.approvalResolve = null;
          withdraw(); // 审批已收敛：必须撤卡并唤醒 poll，否则面板下一拍又把卡片画回来
          resolve(value);
        };
        const onAbort = () => {
          withdraw();
          done("cancelled");
        };
        // 同提问卡：面板在线一直持卡等审批（不设 120s 上限，防超时撤卡后 agent 阻塞、面板永久丢卡），
        // 离线才撤卡放行官方兜底
        const timer = setInterval(() => {
          if (task.approvalResolve !== done) return; // 已审批/已收敛/已中止
          if (!askOnline()) {
            clearInterval(timer);
            task.approvalResolve = null;
            withdraw();
            Promise.resolve(next()).then(done, done);
          }
        }, 2000);
        task.approvalResolve = done;
        request.signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    { global: true, prepend: true },
  );

  // 智能等级硬拦截（执行层，特效由扩展侧独立开关 showFx 控制，与档位解绑）：
  // 档位定义（白名单/deny 文案）统一收敛到 lib/ai-levels.js 单一事实源（0.10.39），此处只做接线；
  // L4 dsh / L5 all / 非面板会话不拦（L4 与 L5 的执行层差异在扩展侧 browser_navigate 域校验：L4 同域，L5 不限）
  ctx.on(
    "tools/pre-execute",
    (exec, next) => {
      const task = exec?.agent?.session?.id ? sessionTasks.get(exec.agent.session.id) : null;
      if (!task) return next();
      const verdict = gateTool(task.aiLevel, exec.name);
      return verdict ?? next();
    },
    { global: true, prepend: true },
  );

  // 工具执行 = 入队命令等扩展回传；exec.signal 中止时立即收敛
  function dispatchCommand(task, tool, args, exec) {
    // 执行器心跳闸（0.10.28）：面板/客户端正常时至少 ~26s 一拍（服务端挂起上限 25s）。
    // 承载面板的标签页被切后台遭浏览器冻结/RDP 最小化/网关掐连后，轮询停摆，命令下发无人应答，
    // 只会白等满 120s 工具超时（远程 RDP 实测：一次 browser_click 起连续 4 次 browser_* 各 120s 超时，
    // 面板页回前台后自愈）。心跳陈旧（>45s）时快速失败并给模型可读原因，模型可立即改道或提醒用户
    if (task.lastPoll > 0 && Date.now() - task.lastPoll > 45_000)
      return Promise.resolve({
        ok: false,
        message:
          "页面执行器离线：承载本任务的面板标签页已 45 秒以上无轮询（大概率被浏览器后台冻结、RDP 窗口最小化或连接中断），命令下发无人执行。请停止调用 browser_* 工具，直接向用户说明：把面板所在页面切回前台后，再让其继续或重发指令。",
      });
    // 同签名重复调用闸（0.10.37）：模型在同一字段/按钮上原地打转（同写类工具+同参数连续重发）是最常见的
    // 资源浪费死循环，提示词只是软约束，这里在下发口硬拒——第 3 次起直接返回可读失败，不进页面空转。
    // 只闸写类工具；browser_get_state（只读核实）/browser_scroll（连续滚动合法）豁免；中间穿插其他调用即重计
    if (/^browser_(click|input|select|fill_by_label|batch|execute_js|navigate)$/.test(String(tool))) {
      const sig = `${tool}|${JSON.stringify(args ?? {})}`;
      if (task.repSig === sig) task.repCount += 1;
      else {
        task.repSig = sig;
        task.repCount = 1;
      }
      if (task.repCount >= 3)
        return Promise.resolve({
          ok: false,
          message: `同一操作已连续执行 ${task.repCount} 次（${tool}，同参数重复），判定为原地打转，本次已被拒绝执行。禁止继续原样重发：请先 browser_get_state 核实该元素当前状态，确认值已生效就继续后续步骤；未生效则换策略（改索引/改参数/改操作路径），仍卡住就跳过该字段并如实向用户说明。`,
        });
    }
    return new Promise((resolve) => {
      const command = {
        commandId: `t${task.id}-c${++task.commandNonce}`,
        tool,
        args,
        settled: false,
        settle(value) {
          if (command.settled) return;
          command.settled = true;
          const i = task.pending.indexOf(command);
          if (i >= 0) task.pending.splice(i, 1);
          if (command.onAbort) exec.signal?.removeEventListener("abort", command.onAbort);
          resolve({
            ok: !!value?.ok,
            message: String(value?.message ?? ""),
            ...(Array.isArray(value?.succeededSteps)
              ? { succeededSteps: value.succeededSteps }
              : {}),
          });
        },
      };
      if (exec?.signal) {
        command.onAbort = () => command.settle({ ok: false, message: "命令已取消" });
        if (exec.signal.aborted) return command.onAbort();
        exec.signal.addEventListener("abort", command.onAbort, { once: true });
      }
      task.pending.push(command);
      // MCP 任务无 DSH 会话无 journal：命令进度全靠合成信封（tool/call → 回传后 tool/result 配对）
      if (task.mcp) pushToolCall(task, command.commandId, tool, args);
      wakePoll(task); // 呼醒挂起的轮询：DSH 任务由 journal tool/call 原件承载进度行，这里只管唤醒
    });
  }

  // MCP 轻量任务工厂（0.9.12）：无 DSH 会话/回合，纯命令执行载体——MCP 客户端经 browser_attach 绑定标签页后，
  // browser_* 调用路由到该任务。复用 poll/snapshot/result 全链路与面板执行器（进度行、确认栏天然生效）。
  // 不注册 sessionTasks（无会话可路由）；懒清理只看 lastPoll，MCP 会话回收时主动摘除
  function createMcpTask({ tabKey, url, title }) {
    const task = {
      id: ++taskNonce,
      sessionId: "", // 无 DSH 会话：MCP 直驱页面操作
      taskText: `MCP 页面操作：${title || url}`,
      workspace: "",
      agent: null,
      tabKey: String(tabKey),
      pageKey: "",
      status: "running",
      statusText: "MCP 执行中",
      aiLevel: "all", // MCP 侧自行限权（mcp.tools safe/all 开关），不套面板 L 档
      events: [], // DSH SSE 同构信封单轨（0.10.0）：journal 透传 + relay 合成共用（taskSnapshot/history 同一数组）
      seq: 0,
      commandNonce: 0,
      pending: [],
      pollWaiters: [],
      sseWaiters: [],
      firstSeq: 0,
      cursor: 0,
      timer: null,
      lastTurnEndKind: "",
      ownRequestIds: new Set(),
      lastPoll: 0,
      disposeStream: null,
      chat: false,
      question: null,
      usage: null,
      lastContentAt: Date.now(),
      lastContentEvType: "user/message",
      mcp: true,
      lastUserEcho: null,
    };
    tasks.set(task.id, task);
    pushSys(task, `MCP 浏览器任务已创建：${title || url}`);
    return task;
  }

  // 全局工具对所有 agent 可见：无关联任务时快速报错，避免普通聊天挂起
  for (const def of BRIDGE_TOOLS) {
    ctx.tools.register({
      name: def.name,
      description: def.description,
      parameters: def.parameters,
      output: {
        schema: {
          type: "object",
          properties: { ok: { type: "boolean" }, message: { type: "string" } },
          required: ["ok", "message"],
          additionalProperties: false,
        },
        render: (args, value) => [
          {
            type: "text",
            text: value?.ok
              ? String(value.message ?? "")
              : `Error: ${value?.message ?? "未知错误"}`,
          },
        ],
      },
      timeoutMs: def.timeoutMs ?? 120000,
      async execute(args, exec) {
        const sessionId = String(exec?.agent?.session?.id ?? "");
        const task = sessionId ? sessionTasks.get(sessionId) : null;
        if (!task)
          return {
            ok: false,
            message:
              "当前会话没有关联的浏览器页面任务：请在浏览器扩展「页面 AI 助手」面板发起任务后，再使用 browser_* 工具。",
          };
        if (isBackgroundTask(task)) return BG_PAGE_DENIED; // 后台会话不碰页面（多会话并行）
        // chat 态拒绝页面命令（回合结束即收兵，重新发起或续聊后再操作）
        if (task.status !== "running")
          return { ok: false, message: `页面任务已结束（${task.status}），无法继续操作页面。` };
        const result = await dispatchCommand(task, def.name, args ?? {}, exec);
        // batch 结束 → 成功步记入剧本（局部失败也存，剔除失败步），下次同页面任务直接复用
        const savedSteps = result?.succeededSteps;
        if (
          def.name === "browser_batch" &&
          task.pageKey &&
          Array.isArray(savedSteps) &&
          savedSteps.length
        )
          savePlaybook(task.pageKey, savedSteps, task.taskText).catch?.(() => {});
        // output schema 只声明 ok/message（additionalProperties:false），succeededSteps 仅本地存剧本用，
        // 塞进返回值会被 DSH 校验拒收（invalid output），每步失败详情也跟着丢失
        return { ok: !!result?.ok, message: String(result?.message ?? "") };
      },
    });
  }

  // 提交回合；reasoningEffort 压思考档位，模型未声明该档位时降级重试
  function makeSubmit(sessionId) {
    const sc = ctx.get("sessionController"); // 惰性获取（任务时才可用）
    const submitPrompt = (text, effort) => {
      const requestId = crypto.randomUUID();
      // 扫描器据此跳过面板自己的提交（本地已回显）
      sessionTasks.get(sessionId)?.ownRequestIds?.add(requestId);
      // signal 与 requestId 必传（缺失时会话事件快照拒绝）
      return sc.prompt(
        {
          sessionId,
          requestId,
          content: [{ type: "text", text }],
          ...(effort ? { reasoningEffort: String(effort) } : {}),
        },
        new AbortController().signal,
      );
    };
    const effort = config?.reasoningEffort ? String(config.reasoningEffort) : "low";
    return async (text) => {
      try {
        await submitPrompt(text, effort);
      } catch (e) {
        if (
          !/UNSUPPORTED_REASONING_EFFORT|does not support reasoning effort/i.test(
            String(e?.message ?? e),
          )
        )
          throw e;
        await submitPrompt(text, undefined);
      }
    };
  }

  // 任务记录工厂：构造记录 + 注册路由 + 流式订阅 + 会话事件扫描（任务与 chat 会话共用）
  function newTaskRecord({ tabKey, pageKey, sessionId, agent, status, statusText, aiLevel, workspace, taskText }) {
    const task = {
      id: ++taskNonce,
      sessionId: String(sessionId),
      taskText: String(taskText ?? ""), // 原始任务文本：剧本按它做相关性匹配、存剧本记出处
      workspace: String(workspace ?? ""), // agent 工作区（/file 静态兜底按它解析回复里的相对路径图片）
      agent,
      tabKey: String(tabKey),
      pageKey: String(pageKey ?? ""),
      status,
      statusText,
      // 智能等级 L0 纯DSH / L1 仅问答 / L2 本页面读写 / L3 站内 / L4 DSH / L5 全量；旧档位名迁移：read/browser/browserFx→page，未知→dsh；硬拦截见 tools/pre-execute 守卫
      aiLevel: { read: "page", browser: "page", browserFx: "page" }[aiLevel] ??
        (["all", "none", "page", "site", "dsh", "dshonly"].includes(aiLevel) ? aiLevel : "dsh"),
      events: [],
      seq: 0, // 单一自增空间（同构信封共用）：poll after 游标语义不变
      commandNonce: 0,
      pending: [],
      pollWaiters: [],
      sseWaiters: [],
      firstSeq: agent.session.seq,
      cursor: agent.session.seq,
      timer: null,
      lastTurnEndKind: "", // 最近一次 turn/end 的 reason.kind：面板状态文案与 DSH 对齐（aborted=已停止）
      ownRequestIds: new Set(), // 面板提交的 requestId，扫描器据此跳过（本地已回显）
      lastPoll: 0, // 最近一次面板轮询时间（懒清理判定：会话模式 30 分钟无轮询才清）
      disposeStream: null,
      chat: false, // 会话模式：任务回合结束后置 true，此后经 /task/:id/message 续聊
      question: null, // 待答问题 {callId, questions}：DSH ask_user_question 挂起时非空（官方 userQuestions 服务检测）
      usage: { input: 0, output: 0, total: 0 }, // 本回合 token 用量（turn/start 重置，step/end 累加，终态随 poll 下发）
      lastContentAt: Date.now(), // 内容事件计时基准（静默兜底用）：任务创建即视为一次用户发言
      lastContentEvType: "user/message",
      // 统一标准流协议（0.11.25）：DSH assistant-stream 增量归一为标准流事件的运行时状态
      streamAttempts: new Map(), // attemptId → { attemptId, turn, step, blocks: Map(index → block) }
      streamFinals: new Map(), // journal seq → { attemptId, turn, step, blocks }
      streamTimers: new Set(),
    };
    tasks.set(task.id, task);
    sessionTasks.set(task.sessionId, task);
    const STREAM_FLUSH_MS = 120; // 增量节流：约 120ms 一帧，避免逐 token 刷事件
    const pushStreamDelta = (block, force = false) => {
      if (!block || (task.status !== "running" && task.status !== "chat")) return;
      const now = Date.now();
      const elapsed = now - (block.lastPushAt || 0);
      if (!force && elapsed < STREAM_FLUSH_MS) {
        if (!block.timer) {
          const timer = setTimeout(() => {
            task.streamTimers.delete(timer);
            block.timer = null;
            pushStreamDelta(block, true);
          }, Math.max(10, STREAM_FLUSH_MS - elapsed));
          block.timer = timer;
          task.streamTimers.add(timer);
        }
        return;
      }
      if (block.timer) {
        clearTimeout(block.timer);
        task.streamTimers.delete(block.timer);
        block.timer = null;
      }
      if (!block.text || block.text === block.lastPushed) return;
      block.lastPushed = block.text;
      block.lastPushAt = now;
      // 同一 stream.id 仅保留最新 delta 服务端记录（面板原位覆盖），避免 events 逐帧膨胀；
      // 每次推送仍分配新 seq，SSE/poll 游标语义不变
      if (block.eventSeq) {
        const idx = task.events.findIndex((e) => e.seq === block.eventSeq);
        if (idx >= 0) task.events.splice(idx, 1);
      }
      pushEnvelope(
        task,
        makeStreamEvent({
          id: block.id,
          blockType: block.blockType,
          phase: STREAM_PHASES.DELTA,
          text: block.text,
        }),
      );
      block.eventSeq = task.seq;
      task.lastEventAt = task.lastContentAt = Date.now();
      task.lastContentEvType = "assistant/message";
    };
    const abortStreamAttempt = (att) => {
      if (!att) return;
      for (const block of att.blocks.values()) {
        if (block.timer) {
          clearTimeout(block.timer);
          task.streamTimers.delete(block.timer);
          block.timer = null;
        }
        if (!block.eventSeq && !block.lastPushed) continue; // 从未推送过预览，无需清理
        pushEnvelope(
          task,
          makeStreamEvent({
            id: block.id,
            blockType: block.blockType,
            phase: STREAM_PHASES.ABORT,
            text: "",
          }),
        );
      }
      task.streamAttempts.delete(att.attemptId);
    };
    const clearStreamTimers = () => {
      for (const timer of task.streamTimers) clearTimeout(timer);
      task.streamTimers.clear();
      for (const att of task.streamAttempts.values())
        for (const block of att.blocks.values()) block.timer = null;
    };
    // DSH 流式帧 → 统一标准流事件（assistant/message + stream:{id,blockType,phase}）
    const disposeAssistantStream = ctx.on(
      "agent/assistant-stream",
      ({ agent: subject, frame }) => {
        if (!frame || subject.session.id !== task.sessionId) return;
        // chat 态也接收：外部（DSH web 侧）发起的新回合流帧先于 turn/start journal 扫描到达时不能丢
        if (task.status !== "running" && task.status !== "chat") return;
        const attemptId = String(frame.attemptId ?? "");
        if (frame.type === "start") {
          task.lastEventAt = task.lastContentAt = Date.now(); // 推理已开始：重置静默计时（防推理间隙被静默兜底误判回合结束）
          task.streamAttempts.set(attemptId, {
            attemptId,
            turn: frame.turn,
            step: frame.step,
            revision: frame.revision,
            blocks: new Map(),
          });
          return;
        }
        if (frame.type === "chunk") {
          task.lastEventAt = task.lastContentAt = Date.now();
          const att = task.streamAttempts.get(attemptId);
          if (!att) return; // 未收到 start（晚接入）：等 journal assistant/message 权威兜底
          const c = frame.chunk ?? {};
          if (!c || typeof c !== "object") return;
          const index = Number(c.index ?? frame.index ?? 0);
          if (c.type === "block-start") {
            const bt = normalizeBlockType(c.blockType);
            if (bt === "reasoning" || bt === "text") {
              att.blocks.set(index, {
                id: makeStreamId(attemptId, att.turn, att.step, index),
                blockType: bt,
                text: "",
                lastPushed: "",
                lastPushAt: 0,
                timer: null,
                eventSeq: 0,
              });
            }
            return;
          }
          if (c.type === "reasoning-delta" || c.type === "text-delta") {
            const bt = c.type === "reasoning-delta" ? "reasoning" : "text";
            let block = att.blocks.get(index);
            if (!block) {
              block = {
                id: makeStreamId(attemptId, att.turn, att.step, index),
                blockType: bt,
                text: "",
                lastPushed: "",
                lastPushAt: 0,
                timer: null,
                eventSeq: 0,
              };
              att.blocks.set(index, block);
            }
            block.text += String(c.text ?? c.delta ?? "");
            pushStreamDelta(block, false);
            return;
          }
          if (c.type === "block-end") {
            const block = att.blocks.get(index);
            if (block) pushStreamDelta(block, true);
            return;
          }
          return; // tool-call-delta 等不单独推流：工具调用由 journal tool/call 权威渲染
        }
        if (frame.type === "end") {
          const att = task.streamAttempts.get(attemptId);
          if (!att) return;
          for (const block of att.blocks.values()) pushStreamDelta(block, true); // 收尾前强制刷最后一帧
          const outcome = frame.outcome ?? {};
          if (outcome.kind === "committed" && outcome.eventType === "assistant/message") {
            const blocks = [...att.blocks.entries()]
              .filter(([, b]) => b.blockType === "reasoning" || b.blockType === "text")
              .sort((a, b) => a[0] - b[0])
              .map(([index, b]) => ({ index, blockType: b.blockType, id: b.id }));
            const seq = Number(outcome.seq);
            if (Number.isFinite(seq)) {
              task.streamFinals.set(seq, { attemptId, turn: att.turn, step: att.step, blocks });
            }
            task.streamAttempts.delete(attemptId);
          } else {
            // abandoned 或只落 assistant/attempt（无 surface 消息）：清理预览
            abortStreamAttempt(att);
          }
          return;
        }
      },
      { global: true },
    );
    task.disposeStream = () => {
      clearStreamTimers();
      disposeAssistantStream?.();
    };
    // 会话事件扫描：tool/call 与 assistant 文本 → 面板进度行
    const watchSessionEvents = () => {
      try {
        const s = agent.session;
        for (; task.cursor < s.seq; task.cursor++) {
          const raw = s.eventAt(task.cursor);
          if (!raw) continue;
          // 浅拷贝回填 js：DSH journal 事件可能只读，原地写入会让每轮扫描在首个事件上抛 TypeError
          //（被下方 catch 静默吞掉 → 游标卡死、journal 事件/usage 全丢，真实环境实测踩坑 0.10.0）
          const ev = { ...raw, js: task.cursor };
          task.lastEventAt = Date.now(); // 静默超时兜底的计时基准：最后一条会话事件落地时刻
          task.lastEvType = ev.type;
          if (ev.type === "tool/call" || ev.type === "assistant/message" || ev.type === "user/message") {
            // 内容事件单独计时：回合结束后 DSH 会继续追加标题生成/摘要/checkpoint 等非内容事件，
            // 它们会不断刷新 lastEventAt 并顶掉最后事件类型，把 3s 静默兜底饿死（实测首轮收敛被拖到 25s+）
            task.lastContentAt = Date.now();
            task.lastContentEvType = ev.type;
          }
          if (
            task.status === "chat" &&
            task.inTurn !== false &&
            (ev.type === "tool/call" || ev.type === "assistant/message" || ev.type === "user/message")
          ) {
            // 静默兜底误收敛自愈：回合未关（无 turn/end）而内容事件又在推进 → 拉回执行中。
            // 消除「面板已切发送箭头/对话中，agent 实际仍在执行」的状态错位
            task.status = "running";
            task.statusText = "执行中";
            wakePoll(task);
          }
          if (ev.type === "tool/call") {
            // 误收敛自愈（0.8.7）：静默兜底在回合圈未闭合时收敛属于猜测，深度搜索等长原生工具
            // 期间无事件穿过 relay；一旦有新内容事件到达，说明回合其实还在跑，立即拉回执行中
            if (task.prematureConverged && task.status === "chat") {
              task.prematureConverged = false;
              task.status = "running";
              task.statusText = "执行中（静默误收敛已自愈）";
              wakePoll(task);
              console.log(`[dsh-browser-relay] 任务 #${task.id} 静默误收敛自愈：新内容事件拉回执行中`);
            }
            pushEnvelope(task, ev); // journal tool/call 原件即进度行（0.10.0 单轨），不再推 legacy 执行行
          } else if (ev.type === "user/message") {
            // DSH 侧消息透出（web UI 追问/输入）：面板自己的提交与回答注入已本地回显，跳过
            const msg = ev.data?.message ?? ev.data;
            const src = msg?.source;
            if (
              src?.kind !== "user-question-reply" &&
              !(src?.rpcId && task.ownRequestIds?.has(src.rpcId))
            ) {
              const t = (msg?.content ?? [])
                .filter((b) => b.type === "text")
                .map((b) => b.text)
                .join("")
                .trim();
              if (t && !INTERNAL_USER_NOISE.test(t)) {
                pushEnvelope(task, ev); // 结构化附件（attachment ref）只有原件里有，透传后面板才能还原 DSH 的附件 chip
              }
            }
          } else if (ev.type === "assistant/message") {
            // 误收敛自愈（0.8.7）：与 tool/call 分支同理，覆盖深度搜索直接落地为回复的场景
            if (task.prematureConverged && task.status === "chat") {
              task.prematureConverged = false;
              task.status = "running";
              task.statusText = "执行中（静默误收敛已自愈）";
              wakePoll(task);
              console.log(`[dsh-browser-relay] 任务 #${task.id} 静默误收敛自愈：新回复拉回执行中`);
            }
            const t = (ev.data?.message?.content ?? [])
              .filter((b) => b.type === "text")
              .map((b) => b.text)
              .join("")
              .trim();
            let outEv = ev;
            const finalMeta = task.streamFinals?.get(task.cursor);
            if (finalMeta) {
              // 权威消息收尾：标记本次消息各内容块的预览流 id（面板复用/替换预览，不重复渲染）
              const used = new Set();
              const blocks = [];
              const content = Array.isArray(ev.data?.message?.content) ? ev.data.message.content : [];
              content.forEach((b, i) => {
                const bt = normalizeBlockType(b?.type);
                if (bt !== "reasoning" && bt !== "text") return;
                const known =
                  finalMeta.blocks.find((x) => x.index === i && x.blockType === bt && !used.has(x.id)) ||
                  finalMeta.blocks.find((x) => x.blockType === bt && !used.has(x.id));
                if (known) used.add(known.id);
                blocks.push({
                  index: i,
                  blockType: bt,
                  id: known?.id || makeStreamId(finalMeta.attemptId, finalMeta.turn, finalMeta.step, i),
                });
              });
              outEv = { ...ev, stream: makeFinalStreamMeta(blocks) };
              task.streamFinals.delete(task.cursor);
            } else if (task.streamAttempts?.size) {
              // 竞态兜底：journal 先于 end 帧被扫描到时，按 turn/step 清理未收尾预览再落权威消息
              for (const [aid, att] of [...task.streamAttempts]) {
                if (att.turn === ev.data?.turn && att.step === ev.data?.step) abortStreamAttempt(att);
                void aid;
              }
            }
            if (!t || !INTERNAL_USER_NOISE.test(t)) pushEnvelope(task, outEv); // 内部注入剔除；纯 reasoning 消息 text 为空也透传（面板渲染思考块）
          } else if (ev.type === "turn/start") {
            pushEnvelope(task, ev);
            task.inTurn = true; // 回合圈定：标记回合开启
            task.turnStartAt = Date.now(); // 回合计时起点
            task.usage = { input: 0, output: 0, total: 0 }; // 新回合从零累计
            if (task.status === "chat") {
              // 已收敛到 chat 后 DSH 又开新回合（用户追问等）：面板回到执行中
              task.status = "running";
              task.statusText = "执行中";
              wakePoll(task);
            }
          } else if (ev.type === "turn/end") {
            // 回合关闭：清理仍未收尾的流式预览（失败/中止/竞态残留）
            clearStreamTimers();
            for (const att of [...(task.streamAttempts?.values() ?? [])]) abortStreamAttempt(att);
            task.streamFinals?.clear();
            pushEnvelope(task, ev);
            task.inTurn = false; // 回合圈定：标记回合关闭
            if (task.turnStartAt) {
              task.lastTurnMs = Date.now() - task.turnStartAt; // 回合耗时定格
              task.turnStartAt = null;
            }
            // 回合结束原因同步（completed/aborted/error/blocked/max-tokens）：DSH web 侧的「停止」
            // 就是 kind=aborted 的 turn/end，relay 据此把状态文案与 DSH 对齐（停止≠失败）
            task.lastTurnEndKind = String(ev.data?.reason?.kind ?? "");
            if (task.lastTurnEndKind === "aborted" && task.status === "running") {
              // DSH web 侧触发的停止同步到面板；relay 自己的停止在 cancelRoute 已推过行且先转了 chat，不会进此分支
              task.statusText = "已停止，可继续输入";
              pushSys(task, "回合已停止（DSH 侧触发），会话保留可继续输入");
              wakePoll(task);
            }
          } else if (ev.type === "step/end") {
            pushEnvelope(task, ev);
            const u = ev.data?.usage ?? {};
            const inp = Number(u.inputTokens ?? 0) || 0;
            const out = Number(u.outputTokens ?? 0) || 0;
            task.usage.input += inp;
            task.usage.output += out;
            task.usage.total += Number(u.totalTokens ?? inp + out) || 0;
          } else pushEnvelope(task, ev); // tool/result / deliverables/presented / step/start 等白名单余项（pushEnvelope 内部过滤白名单外类型）
        }
      } catch (e) {
        // 会话读取异常不中断扫描，但必须留痕（每任务一次）：静默吞掉会让「事件全丢」无从排查
        if (!task.scanErrLogged) {
          task.scanErrLogged = true;
          console.error(`[dsh-browser-relay] 任务 #${task.id} 会话扫描异常（后续同类静默）：`, e?.stack || String(e?.message ?? e));
        }
      }
      // DSH 提问检测：投影服务兜底（覆盖超时转待答场景）
      try {
        const q = (ctx.get("sessionProjections")?.stateOf?.(agent.session, "userQuestions")
          ?.questions?.active ?? [])[0];
        if (q && task.answeredCallId !== String(q.callId)) {
          const fresh = task.question?.callId !== q.callId;
          task.question = toQuestion(q.callId, q.questions);
          if (fresh) {
            task.statusText = "等待回答";
            wakePoll(task);
          }
        } else if (task.question && !task.openResolve) {
          // 投影已无该问题且 answerer 未持有 → 撤卡；answerer 直写的问题还在等作答时保留
          task.question = null;
          if (task.status === "running") task.statusText = "执行中";
          wakePoll(task);
        }
      } catch {
        /* 提问服务不可用不中断扫描 */
      }
      // 权威忙碌态（0.8.9 根治）：读 DSH agent-loop 注册的 turnBoundary 投影——
      // openTurnStartSeq 非空 = 回合未闭合；lastStepBoundary.kind==="start" = 有工具/步骤正在执行
      // （深度搜索等长原生工具执行期间 kind 恒为 start，事件流静默不代表回合结束）。
      // 投影不可用时退回 null，兜底逻辑保持旧行为
      let turnBusy = null;
      try {
        const tb = ctx.get("sessionProjections")?.stateOf?.(agent.session, "turnBoundary");
        turnBusy = tb ? tb.openTurnStartSeq != null || tb.lastStepBoundary?.kind === "start" : null;
      } catch {
        turnBusy = null;
      }
      // agent.status 权威态（0.8.25）：DSH 自家 workspace/session-stop 判定「能否停止」的同款字段——
      // live agent 对象直接暴露 "idle"/"running"（回合等待审批/提问也算 running）。比 turnBoundary
      // 几何推导更第一手，投影缺失的 DSH 版本也能覆盖；读不到为 null，全部路径保持既有链路
      let agentStatus = null;
      try {
        agentStatus = typeof agent?.status === "string" ? agent.status : null;
      } catch {
        agentStatus = null;
      }
      // 外部发起回合拉回（0.8.23）：用户在 DSH web 侧直接发消息时，relay 任务此前停留 chat 态无感知——
      // 面板熄火、内容虽经会话事件流跟到但执行标识不同步，新消息被守卫 409 拦截。
      // 以 turnBoundary 权威投影或 agent.status 为准（0.8.25 双信号）：在跑即拉回执行中，面板经 poll 的
      // wasRunning 双向跟随自动点亮停止按钮。信号不明确（null/false）不动，保持既有口径；
      // 待提问/待审批场景不拉回，避免打破问答交互态
      try {
        if (
          task.status !== "running" &&
          (turnBusy === true || agentStatus === "running") &&
          !task.question &&
          !task.approval
        ) {
          task.chat = true; // 仍是会话模式：回合结束后照常可继续输入
          task.status = "running";
          task.statusText = "DSH agent 执行中（DSH 侧发起，已自动跟随）";
          task.lastEventAt = task.lastContentAt = Date.now(); // 重置静默计时基线：从拉回时刻起算，防被兜底立即收敛
          task.prematureConverged = false; // 权威拉回非猜测性收敛，清掉自愈标记
          pushSys(task, "检测到 DSH 侧发起的新回合，已自动跟随执行");
          wakePoll(task);
          console.log(`[dsh-browser-relay] 任务 #${task.id} 检测到 DSH 侧发起的回合，拉回执行中`);
        }
      } catch {
        /* 拉回异常不中断扫描 */
      }
      // 回合终态兜底：whenIdle 链路偶发丢失时按会话日志自愈。用回合圈定（turn/start…turn/end 配对）
      // 而非流尾判定——turn/end 后常跟 checkpoint/summary 等事件，流尾法会漏判导致「DSH 已停 relay 还在转」；
      // 同批内 turn/end 后又有 turn/start（新回合已开）则 inTurn 回到 true，不收敛
      try {
        if (
          task.inTurn === false &&
          task.status === "running" &&
          turnBusy !== true &&
          !task.question &&
          !task.approval
        ) {
          task.chat = true;
          task.status = "chat";
          task.statusText =
            task.lastTurnEndKind === "aborted" ? "已停止，可继续输入" : "对话中（可继续输入）";
          wakePoll(task);
          console.log(`[dsh-browser-relay] 任务 #${task.id} 回合圈定兜底收敛（whenIdle 未兑现）`);
        }
      } catch {
        /* 会话读取异常不中断扫描 */
      }
      // 静默超时兜底：按「内容事件」计时（tool/call、assistant/message、user/message），双档收敛——
      // ①回复落地档：最后内容事件是 assistant/message 且 3s 无任何内容事件 → 回合实质结束；
      // ②全静默档：15s 无任何会话事件（含非内容尾事件）且无在飞页面命令 → 覆盖 abort/工具收尾等无回复场景。
      // 为什么按内容事件而不是全部事件计时：回合结束后 DSH 会继续追加标题生成/摘要/checkpoint 等
      // 非内容事件，只看全部事件会把静默计时不断刷新、事件类型也被顶掉，实测首轮收敛被拖到 25s+
      // （whenIdle 才兑现）。「执行中却无命令在飞」的误判由上方内容事件自愈分支兜住（新事件来了拉回执行中）
      try {
        const now = Date.now();
        const contentQuiet = now - (task.lastContentAt ?? task.lastEventAt ?? now);
        const anyQuiet = now - (task.lastEventAt ?? now);
        const replyLanded = task.lastContentEvType === "assistant/message" && contentQuiet > 3000;
        // 外部回合权威收敛（0.8.25）：外部发起的回合 relay 未提交（inTurn 恒 undefined），回合终态兜底
        // （要求 inTurn===false）够不着，此前只能等 90s 全静默档。live agent 已回 idle 且投影不 busy
        // 即权威结束；anyQuiet>15s 只防「提交→agent 起跑」窗口竞态，正常外部回合结束最迟 15s 收敛
        try {
          if (
            agentStatus === "idle" &&
            task.status === "running" &&
            task.inTurn !== true &&
            turnBusy !== true &&
            !task.question &&
            !task.approval &&
            anyQuiet > 15000
          ) {
            task.prematureConverged = false; // 权威收敛非猜测性收敛
            task.chat = true;
            task.status = "chat";
            task.statusText =
              task.lastTurnEndKind === "aborted" ? "已停止，可继续输入" : "对话中（可继续输入）";
            wakePoll(task);
            console.log(`[dsh-browser-relay] 任务 #${task.id} agent.status=idle 权威收敛（外部回合）`);
          }
        } catch {
          /* 权威收敛异常不中断扫描 */
        }
        // 全静默阈值 15s→90s（0.8.7）：深度搜索等 DSH 原生长工具执行期间 relay 侧无任何事件，
        // 15s 会把「回合还在跑」误判成「回合实质结束」（服务器实测深度搜索 81s 期间面板提前熄火）。
        // 正常收尾走 whenIdle/turn/end 不经过本档；真挂死的回合最迟 90s 兜底收敛，且圈未闭合时
        // 后续内容事件会自愈拉回执行中（见 prematureConverged）。
        // 0.8.9：turnBoundary 权威忙碌态优先——busy 时不收敛；仅 busy 超过 10 分钟（疑似 agent 死亡、
        // step 永不闭合）才走超长兜底
        const allSilent =
          (turnBusy !== true && anyQuiet > 90000) ||
          (turnBusy === true && anyQuiet > 600000 && !(Array.isArray(task.pending) && task.pending.length));
        if (
          task.inTurn !== false &&
          task.status === "running" &&
          !task.question &&
          !task.approval &&
          (allSilent || (turnBusy !== true && replyLanded))
        ) {
          task.chat = true;
          task.status = "chat";
          task.statusText =
            task.lastTurnEndKind === "aborted" ? "已停止，可继续输入" : "对话中（可继续输入）";
          // 回合圈未闭合（turn/end 从未出现）时本次收敛属于猜测：标记之，下一个内容事件到达即自愈拉回执行中（0.8.7）
          if (task.inTurn !== false) task.prematureConverged = true;
          wakePoll(task);
          console.log(
            `[dsh-browser-relay] 任务 #${task.id} 静默超时收敛（${replyLanded ? `回复落地后静默 ${Math.round(contentQuiet)}ms` : `全静默 ${Math.round(anyQuiet)}ms`}，whenIdle/turn/end 均未兑现${task.prematureConverged ? "，回合圈未闭合已标记自愈" : ""}）`,
          );
        }
      } catch {
        /* 静默兜底异常不中断扫描 */
      }
    };
    task.timer = setInterval(watchSessionEvents, WATCH_INTERVAL_MS);
    task.watchSessionEvents = watchSessionEvents;
    return task;
  }

  // 会话续聊：回合结束回 chat 态（不终态，可继续输入）
  function armChatIdle(task) {
    task.agent
      .whenIdle()
      .then(() => {
        task.watchSessionEvents();
        if (task.status !== "running") return; // 已被手动停止
        if (task.question) {
          armChatIdle(task); // DSH 提问挂起等待回答：保持 running 态，回答注入后回合继续
          return;
        }
        task.status = "chat";
        task.statusText =
          task.lastTurnEndKind === "aborted" ? "已停止，可继续输入" : "对话中（可继续输入）";
        // 回合结束不再推事件行：面板操作条（复制/用量/时间）已是结束信号；
        // 但必须唤醒挂起中的长轮询（最长 25s），否则面板「停止」切回「发送」要等超时兜底
        wakePoll(task);
      })
      .catch((e) => {
        if (task.status !== "running") return;
        // 控制台打印完整错误与堆栈（cause 是 fetch 链路的底层失败：DNS/连接/TLS/超时），便于定位是哪一跳挂的
        console.error(
          `[dsh-browser-relay] 任务 #${task.id} 回合异常（chat 模式）：`,
          e?.stack || String(e?.message ?? e),
          e?.cause ? `\n  cause: ${e.cause?.stack || e.cause?.message || e.cause}` : "",
        );
        task.status = "chat";
        task.statusText = "对话中（上一回合异常）";
        pushSys(task, `回合异常：${String(e?.message ?? e)}`);
      });
  }

  // 按工作区路径创建会话：先解析/登记 workspace（DSH 侧栏按工作区分组会话），
  // 服务缺失或路径不可注册时退回 { cwd } 直建（Ungrouped 会话，cwd 仍指向该目录）
  async function createSessionInWorkspace(workspacePath) {
    const sc = ctx.get("sessionController");
    const ws = String(workspacePath || "").trim();
    if (!ws) return sc.create({});
    try {
      const reg = ctx.get("workspaceRegistry");
      // resolveByPath 收字符串路径；传 { path } 对象在当前 DSH 版本会抛错 → 吞错后退 Ungrouped 会话（不进工作区分组）
      let w = reg?.resolveByPath ? await reg.resolveByPath(ws) : null;
      if (!w?.id)
        w = (await ctx.get("workspaceController")?.create?.({ path: ws })) ?? null;
      if (w?.id) {
        const r = await sc.create({ workspaceId: w.id });
        // 保险：宿主 sc.create({ workspaceId }) 若未等价 GUI 的挂载路径，显式补挂一次
        try {
          await w.attachSession?.(r.sessionId);
        } catch {
          /* 已挂载或接口缺失不影响会话 */
        }
        return r;
      }
    } catch {
      /* 工作区解析/登记失败，退 cwd 直建 */
    }
    return sc.create({ cwd: ws });
  }

  // 无任务技能查询的探测会话：面板新会话/空面板还没有 taskId 时，GET /skills 用它查技能目录
  // （惰性创建一个常驻轻会话，每次使用前校验、失效自动重建；对齐 DSH web「新会话即可见技能目录」的行为）
  let probeSid = "";
  async function probeSessionId() {
    const catalog = ctx.get("sessionSkillCatalog");
    if (!catalog) throw new Error("DSH 无技能服务");
    if (probeSid) {
      try {
        await catalog.list({ sessionId: probeSid });
        return probeSid;
      } catch {
        probeSid = ""; // 探测会话已失效（被清理/过期），走下方重建
      }
    }
    const r = await createSessionInWorkspace("");
    probeSid = r.sessionId;
    return probeSid;
  }

  // —— 静态操作规则：随插件写入 DSH 全局指令文件 ~/.dsh/AGENTS.md（user-global 作用域，
  // 本机所有 DSH 会话随会话开始系统级加载，与工作区无关，不占任务提示词、不出现在会话流）；
  // 标记块幂等维护（旧块整块替换、用户内容保留）；写入失败时任务提示词回退内联完整规则，规则不丢
  function globalAgentsMdPath() {
    let home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
    if (home === "~" || home.startsWith("~/")) home = path.join(os.homedir(), home.slice(1)); // 与 DSH expandHomePath 对齐
    return path.join(home, "AGENTS.md");
  }
  const AGENTS_MARK_BEGIN = "<!-- dsh-browser-relay:rules begin -->";
  const AGENTS_MARK_END = "<!-- dsh-browser-relay:rules end -->";
  const PARA_TOOLS = `可用工具：browser_get_state 读取带索引的页面元素；browser_click/browser_input/browser_select 按索引操作；browser_fill_by_label 按标签文案填写；browser_scroll 滚动；browser_execute_js 执行 JS（谨慎，部分页面被 CSP 拦截，失败一次即改用 DOM 工具，禁止重试）；browser_batch 批量执行多步确定性操作（如整表单填写，一次调用完成全部步骤，务必优先用它替代逐字段调用）；browser_navigate 导航到指定 URL（仅 L3 及以上按档位开放）。get_state 里带 data-dsh-state="error" 的元素是红框校验失败/必填未填字段（页面上显示为红框），带 data-dsh-state="required" 的是必填字段：表单任务必须优先处理 error 字段，全部填完才算完成。`;
  const RULE_TAIL = `0.5) 思考必须极简：一两句话决定动作即执行，禁止在思考里推演「索引↔字段」映射、罗列多套方案或反复推翻自己——get_state 结果里每个元素已带相邻标签文案，直接按对应关系执行，填错了看工具结果修正即可；1) 若任务带了本页操作剧本：把剧本当步骤参考（省去 get_state 分析），第一步直接 browser_batch 只执行与本次任务相关的步骤，**值一律取本次任务文本**；任务没给值的字段跳过该步，剧本里的旧值（人名/旧日期等）一律不得照抄进无关字段（填错字段比留空更糟）；某步失败看结果修正；每次 browser_input 的结果都带该处字段的「标签回显」，发现标签与目标字段不符（如把人名填进了订单号/日期/标题）必须立即重填正确索引，填错了宁可跳过也不留错值；人名只能填进人员类字段，订单号/编号/日期/标题类必填字段缺失时用提问卡直接向用户问值（一次问齐所有缺失必填项，等答复后继续），非必填字段缺失直接跳过；禁止编造演示值（如 SYDG2026xxxx）或拿人名/无关文本充数；无剧本时第一步 browser_get_state 了解页面，之后把能确定的所有 input/select/click 步骤放进 browser_batch 提交，完成后一次 get_state 校验；步骤总数超过 10 个时必须按页面区块拆成多个 browser_batch，每批最多 10 步，逐批连续下发（一批执行完立即规划下一批，禁止把所有步骤攒成一个大 batch 慢慢写）；2) browser_get_state 整个任务最多调 2-3 次（首次、批量后校验、失败排查），禁止每步操作后都调；3) 下拉字段直接用 browser_select(索引, "选项文本") 一步完成（自定义下拉会自动展开面板点选；匹配不到会自动选第一个，需要特定值时看返回的说明重新指定）；日期/日期范围字段禁止直接填写：先 browser_click 点击字段打开日历面板，面板出现后 browser_get_state 查看日期格子的索引，再逐个点击格子（范围日期先点开始日期格子再点结束日期格子，跨月用面板上的翻页箭头）；4) browser_execute_js 的分工：允许注入 HTML/CSS/JS 修改页面展示（插入元素、改样式、隐藏/高亮模块等），注入代码里附带必要的读取（querySelector 定位、getBoundingClientRect 查位置、读现有样式等）属于注入的前置步骤，完全允许；但禁止把它当 browser_get_state 的替代品去批量抓取页面内容/结构来回答问题（读页面一律用 browser_get_state），也禁止从页面里 fetch 后端接口调研数据；5) 禁止点击「返回/后退/取消」类导航按钮离开当前编辑页；6) 同一操作连续失败 2 次必须换策略或如实报告，禁止死循环重试；同参数重复调用同一写类工具第 3 次会被 relay 硬闸直接拒绝，被拒后先 browser_get_state 核实现状再换策略，禁止原样重发；7) 页面原生 alert/confirm/prompt 已被自动拦截（confirm 自动确认、prompt 填默认值），弹窗文本附在工具结果里，注意据此调整后续操作，删除/提交类按钮点击前务必核实语义；8) 完成后用一句简洁中文总结结果（面板渲染 markdown：统计/对比数据一律用 markdown 表格展示，禁止用 ASCII 字符画表格或图表；多张图片结果只内联展示最有代表性的 3 张以内（markdown 图片语法），其余以 markdown 链接列表附在文末——同域名一次内联大量长链大图会触发浏览器并发排队加载失败。本机生成的图片一律用本地文件绝对路径引用（如「![描述](<绝对路径>)」），面板会经 relay 直接读取文件展示；禁止为展示图片启动任何 HTTP/本地预览服务（如 python -m http.server），禁止输出 127.0.0.1/localhost 形式的图片地址）。`;
  const AGENTS_RULES_BLOCK = `${AGENTS_MARK_BEGIN}
## 页面 AI 助手（浏览器扩展）任务规则

适用范围：仅适用于浏览器扩展「页面 AI 助手」发起的任务。若当前会话不存在 browser_* 工具、或本任务并非由页面 AI 助手发起，请完全忽略本节全部内容。

${PARA_TOOLS}

操作规则（速度优先，这是「操作页面」任务，不是调研任务）：
${RULE_TAIL}
${AGENTS_MARK_END}`;
  async function ensureAgentsMd() {
    const file = globalAgentsMdPath();
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    let cur = "";
    try {
      cur = await fs.promises.readFile(file, "utf8");
    } catch {}
    const b = cur.indexOf(AGENTS_MARK_BEGIN);
    const next =
      b >= 0
        ? cur.slice(0, b) +
          AGENTS_RULES_BLOCK +
          cur.slice(cur.indexOf(AGENTS_MARK_END, b) + AGENTS_MARK_END.length).replace(/^\n/, "")
        : (cur ? cur.replace(/\n*$/, "\n\n") : "") + AGENTS_RULES_BLOCK + "\n";
    if (next !== cur) await fs.promises.writeFile(file, next);
  }
  // 停用/卸载时移除全局规则块：标记内整段剥掉；若整份文件都是 relay 写的（无用户内容）则连文件一起删，不留僵尸规则
  async function removeAgentsMdBlock() {
    const file = globalAgentsMdPath();
    let cur = "";
    try {
      cur = await fs.promises.readFile(file, "utf8");
    } catch {
      return; // 文件不存在，无需清理
    }
    const b = cur.indexOf(AGENTS_MARK_BEGIN);
    const end = b >= 0 ? cur.indexOf(AGENTS_MARK_END, b) : -1;
    if (end < 0) return;
    const next = (cur.slice(0, b).replace(/\s*$/, "\n") + cur.slice(end + AGENTS_MARK_END.length)).replace(/^\n+/, "");
    if (next.trim()) {
      if (next !== cur) await fs.promises.writeFile(file, next);
    } else {
      await fs.promises.rm(file, { force: true });
    }
  }

  async function createTask({ text, url, title, pageKey, customPrompt, aiLevel, workspace, tabKey }) {
    await ctx
      .get("loader")
      ?.await?.()
      .catch?.(() => {}); // 确保 preset/模型等已挂载
    const sc = ctx.get("sessionController");
    const agents = ctx.get("agents");
    if (!sc || !agents)
      throw new Error("DSH 会话服务不可用（browser-relay 需在 dsh web 环境内运行）");
    let memText = "";
    try {
      const items = ((await readMemory())[pageKey] ?? []).slice(-5);
      if (items.length)
        memText = `本页历史经验（必须遵守）：\n${items.map((s) => `- ${s}`).join("\n")}\n`;
    } catch {
      /* 记忆缺失不影响任务 */
    }
    // 本页历史成功步骤：按任务相关性匹配，只注入最相关的 1 份（不相关宁可不注，防误导）
    let playbookText = "";
    try {
      let best = null;
      let bestScore = 0;
      for (const p of await readPlaybook(pageKey)) {
        const score = taskSimi(String(text ?? ""), p?.origin);
        if (score > bestScore) {
          best = p;
          bestScore = score;
        }
      }
      if (best && bestScore >= PLAYBOOK_MATCH_MIN)
        playbookText = `本页上次执行过的相似任务操作步骤（匹配度 ${Math.round(bestScore * 100)}%；值为脱敏占位符——「日期」「人名」「任务值」，一律用本次任务的真实值替换，禁止照抄；索引可能与当前页面略有偏移；结构未变时直接照此执行，禁止重新逐项分析页面）：\n剧本：${(best.steps ?? [])
          .map((s) => `${s?.tool}(${JSON.stringify(s?.args ?? {})})`)
          .join("；")
          .slice(0, 1500)}\n`;
    } catch {
      /* 剧本缺失不影响任务 */
    }
    // 智能等级：none 档纯问答不触碰页面；page/site 限页面工具（site 可同域导航）；dsh 开放 DSH 取数；all 全量
    // 静态规则写入 DSH 全局指令文件 ~/.dsh/AGENTS.md（user-global，任何工作区的会话都随会话开始加载）；
    // 失败回退完整内联提示词
    let agentsOk = true;
    try {
      await ensureAgentsMd();
    } catch (e) {
      agentsOk = false;
      console.log(`[dsh-browser-relay] AGENTS.md 写入失败，本任务回退完整提示词：${String(e?.message ?? e).slice(0, 120)}`);
    }
    const tail = [playbookText, memText, customPrompt ? `用户附加要求：${customPrompt}\n` : "", `任务：${text}`]
      .filter(Boolean)
      .join("\n");
    // 提示词按档位拼装（0.10.39 收口到 ai-levels.js）：L0/L1 用独立 lead+rules；
    // L2-L5 共用「操控页面」骨架，0) 规则段取 AI_LEVELS[aiLevel].promptRules()（文案单一来源）
    const lvl = AI_LEVELS[aiLevel];
    const prompt =
      aiLevel === "none" || aiLevel === "dshonly"
        ? [lvl.promptLead({ title, url }), lvl.promptRules(), tail].join("\n")
        : [
            `你正在通过用户的浏览器扩展「页面 AI 助手」操控用户当前打开的网页（${title || "未提供标题"}：${url || "未提供 URL"}）。`,
            `${agentsOk ? "工具说明与完整操作规则以本工作区 AGENTS.md「页面 AI 助手（浏览器扩展）任务规则」一节为准，必须严格遵守。" : PARA_TOOLS}`,
            `规则（速度优先，这是「操作页面」任务，不是调研任务）：${lvl.promptRules()}${agentsOk ? "" : RULE_TAIL}`,
            tail,
          ].join("\n");
    const { sessionId } = await createSessionInWorkspace(workspace);
    try {
      await sc.rename({ sessionId, title: String(text).slice(0, 80) });
    } catch {
      /* 标题服务缺失不影响任务 */
    }
    const agent = agents.get(sessionId);
    if (!agent) throw new Error(`会话 ${sessionId} 已创建但拿不到 Agent 句柄`);
    // 僵尸任务清理（对齐 DSH 观感：DSH 侧一个会话，relay 侧也只留一个任务）：本页非 running 的旧任务，
    // 若其会话已被 DSH 清理（agents 注册表无句柄且 sessionController 不可恢复），建新任务时顺手摘除——
    // 远程实测：旧会话被 DSH 清理后旧任务仍可 poll（冻结的事件流），面板/外部消费者拿到两个任务互相对不上。
    // 仅清理可判定死亡的（session 彻底不在）；可恢复归档会话不动（重挂历史还要用）
    for (const [zid, zt] of tasks) {
      if (zt.pageKey !== pageKey || !zt.sessionId || zt.status === "running") continue;
      // 注册表形态随 DSH 版本而异：远端 0.2.x 实测只有 get 没有 has（has 抛 TypeError → 建任务 500），按能力探测
      if (typeof agents.has === "function" ? agents.has(zt.sessionId) : agents.get?.(zt.sessionId)) continue;
      let dead = true;
      try {
        // resolveAgent（0.2.x 正确 API，resume 不存在）：返回 {agent}|{error} 包装，
        // 拉不起即会话文件已被 DSH 清理——与 /task/:id/history 报「会话不存在或已被清理」同源
        const r = await sc.resolveAgent?.(zt.sessionId);
        dead = !r?.agent;
      } catch {
        dead = true;
      }
      if (!dead) continue; // 能 resolve 说明会话还在磁盘，保留任务记录
      tasks.delete(zid);
      sessionTasks.delete(zt.sessionId);
      for (const w of zt.pollWaiters.splice(0)) w(); // 唤醒挂着的 poll 让其立刻看到 404/下一拍
      for (const w of zt.sseWaiters?.splice(0) ?? []) w();
    }
    const task = newTaskRecord({
      tabKey,
      pageKey,
      sessionId,
      agent,
      status: "running",
      statusText: "执行中",
      inTurn: true, // 回合圈定：任务提交即视为回合开启（turn/start 落地前防兜底误收敛）
      turnStartAt: Date.now(), // 回合计时起点（turn/start 事件落地时会重置为事件时刻）
      aiLevel,
      workspace,
      taskText: text,
    });
    // 首条任务文本记为用户信封：刷新/切会话回放才不丢（面板不再本地画首条气泡，避免重复）
    pushUserMsg(task, text, "panel-task");
    pushSys(task, "任务已提交，DSH agent 执行中");
    // 回合结束 → flush + 汇总最终回复
    const armIdleWatch = () => {
      agent
        .whenIdle()
        .then(async () => {
          task.watchSessionEvents(); // 先排空 journal 再收敛（0.10.41）：whenIdle 兑现时答案/turn/end 帧已在
          // journal 里（summarizeSession 就是证明），不装帧就唤醒 poll 会送出「chat + 空事件」快照——
          // 面板显示「已完成」却没有答案，要等 300ms 扫描器下一拍 + chat 态退避才补上（远端 0.10.39 实测复现）
          if (task.status !== "running") return; // 已被手动取消等终态覆盖
          if (task.question) {
            armIdleWatch(); // DSH 提问挂起等待回答：不终态不清监听，回答注入后回合继续，届时再兑现
            return;
          }
          try {
            await ctx.get("sessions")?.flush?.(agent.session);
          } catch (e) {
            console.log(`[dsh-browser-relay] 会话 flush 失败：${String(e?.message ?? e)}`);
          }
          const { reason } = summarizeSession(agent.session, task.firstSeq);
          const kind = String(reason?.kind ?? "");
          const ok = kind === "completed";
          const aborted = kind === "aborted"; // 用户主动停止（面板或 DSH web 侧）：不是失败，文案必须区分
          const errText = reason?.error?.message || reason?.error?.code || "";
          if (ok) {
            // 最终回复不再单独下发（0.10.0）：journal 末条 assistant/message 原件已在事件流中，
            // 扫描器透传即回答；「完成：无总结文本」行取消（statusText 已表达）
          } else if (!aborted) {
            pushSys(task, `任务失败（回合异常 ${kind || "unknown"}）${errText ? `：${errText}` : ""}`);
          }
          // 不销毁任务：转「会话模式」保留上下文，后续输入经 /task/:id/message 续聊
          task.chat = true;
          task.status = "chat";
          task.statusText = ok
            ? "已完成，可继续输入"
            : aborted
              ? "已停止，可继续输入"
              : "已失败，可重试或换说法";
          wakePoll(task); // 唤醒挂起中的长轮询，面板立即结束执行态（不推事件行，只能显式唤醒）
          console.log(
            `[dsh-browser-relay] 任务 #${task.id} 回合结束：${ok ? "完成" : "失败"}，转入会话模式`,
          );
        })
        .catch((e) => {
          if (task.status !== "running") return;
          // 宿主回合收尾环节自身异常时（如 Desktop 0.2.1-rc.3 的 session.eventList TypeError），
          // 事件流可能已完整（工具与总结都完成）：先按会话内容判定，别急着判失败
          task.watchSessionEvents();
          const { reason } = summarizeSession(agent.session, task.firstSeq);
          const rescued = reason?.kind === "completed";
          if (!rescued) {
            console.error(
              `[dsh-browser-relay] 任务 #${task.id} 回合失败：`,
              e?.stack || String(e?.message ?? e),
              e?.cause ? `\n  cause: ${e.cause?.stack || e.cause?.message || e.cause}` : "",
            );
            task.chat = true;
            task.status = "chat";
            task.statusText = "已失败，可重试或换说法";
            pushSys(task, `回合异常：${String(e?.message ?? e)}`);
            return;
          }
          task.chat = true;
          task.status = "chat";
          task.statusText = "已完成，可继续输入";
          wakePoll(task); // 同上：唤醒挂起中的长轮询
          console.log(
            `[dsh-browser-relay] 任务 #${task.id} 回合实际已完成（宿主收尾异常被容错：${String(e?.message ?? e).slice(0, 120)}）`,
          );
        });
    };
    // 回合提交放后台：POST /task 立即返回 taskId（面板随即开始轮询）。sc.prompt 在回合被模型侧接受前会挂起，
    // 若 await 它，模型网关卡死时创建接口会跟着无限 pending（.104 实测）；提交失败置 error 态，经 poll 下发面板
    const submitWithEffort = makeSubmit(sessionId);
    submitWithEffort(prompt)
      .then(() => armIdleWatch())
      .catch((e) => {
        console.error(
          `[dsh-browser-relay] 任务 #${task.id} 回合提交失败：`,
          e?.stack || String(e?.message ?? e),
          e?.cause ? `\n  cause: ${e.cause?.stack || e.cause?.message || e.cause}` : "",
        );
        task.status = "error";
        const detail = [e?.details?.reason, e?.cause?.message].filter(Boolean).join("；");
        // 通知行由 pushSys 统一截断，这里不预截避免把 URL 切断
        task.statusText = `任务提交失败：${String(e?.message ?? e)}${
          detail ? `（${cutKeepUrl(String(detail), 200)}）` : ""
        }`;
        pushSys(task, task.statusText);
      });
    // 懒清理（>50 时删最早）：非运行任务中，30 分钟无轮询的才清（面板早已关闭；活跃会话保留）
    if (tasks.size > 50) {
      for (const [id, t] of tasks) {
        if (tasks.size <= 50) break;
        if (
          t.status !== "running" &&
          (!t.chat || !t.lastPoll || Date.now() - t.lastPoll > 30 * 60 * 1000)
        ) {
          clearInterval(t.timer);
          t.disposeStream?.();
          tasks.delete(id);
          sessionTasks.delete(t.sessionId);
        }
      }
    }
    return task;
  }

  function settleAllTasks(reason) {
    for (const t of tasks.values()) {
      clearInterval(t.timer);
      t.disposeStream?.();
      for (const c of t.pending.splice(0)) c.settle({ ok: false, message: reason });
      if (t.status === "running") {
        t.status = "error";
        t.statusText = `任务失败（${reason}）`;
        pushSys(t, reason); // pushSys 内部已唤醒挂起的轮询
      }
    }
  }

  // 按 sessionId 重挂历史会话：任务记录已被清理（relay 重启/懒清理）时用，
  // agent 注册表拿得到会话就重建任务记录并全量回放事件流（与 DSH web UI 同源）
  async function reattachSession(sessionId, tabKey) {
    // 活会话快路径（agents 内存注册表）；归档/重启后走 sessionController.resume（与 DSH web UI 回看同源，磁盘观察 + 拉起 agent）
    let agent = null;
    try {
      agent = ctx.get("agents")?.get?.(sessionId) ?? null;
    } catch (e) {
      console.warn(`[dsh-browser-relay] agents 注册表不可用（${String(e?.message ?? e)}），转 resume 兜底`);
      agent = null;
    }
    if (!agent) {
      try {
        // 0.2.x 正确 API：resolveAgent（resume 不存在，历史版本误写导致重挂从未成功过）；返回 {agent}|{error} 包装
        const r = await ctx.get("sessionController")?.resolveAgent?.(sessionId);
        agent = r?.agent ?? null;
        if (!agent)
          console.warn(`[dsh-browser-relay] resolveAgent 未拉起会话 ${sessionId}（${r?.error?.message ?? "返回空"}）：会话文件可能已被清理或 sessionId 无效`);
      } catch (e) {
        console.warn(`[dsh-browser-relay] resolveAgent 拉起会话 ${sessionId} 失败：${String(e?.stack ?? e?.message ?? e)}`);
        agent = null;
      }
    }
    if (!agent?.session) {
      console.warn(
        `[dsh-browser-relay] 会话 ${sessionId} 重挂失败：活跃注册表与 resolveAgent 均未成功，历史回放返回 404`,
      );
      return null;
    }
    const task = newTaskRecord({
      tabKey: String(tabKey ?? ""),
      sessionId,
      agent,
      status: "chat",
      statusText: "对话中（可继续输入）",
      aiLevel: "dsh",
    });
    task.chat = true;
    // 事件源优先 inspect（持久化完整事件前缀，不依赖 agent 内部 API 形态）；失败再探测 session 多形态。
    // 回放循环整体容错(0.9.14)：历史事件形态不可控（老会话 content 可能非数组等），
    // 单个坏事件只跳过不让整个 history 500——面板对 500 只会报错，对 404 才能清绑定自愈
    const textOf = (c) =>
      Array.isArray(c)
        ? c
            .filter((b) => b?.type === "text")
            .map((b) => (typeof b.text === "string" ? b.text : ""))
            .join("")
            .trim()
        : typeof c === "string"
          ? c.trim()
          : "";
    const s = agent.session;
    let list = null;
    try {
      list = (await ctx.get("sessionController")?.inspect?.(sessionId))?.events ?? null;
      if (list?.length) list = [...list];
    } catch {
      list = null;
    }
    if (!list?.length) {
      if (typeof s.seq === "number" && typeof s.eventAt === "function") {
        list = [];
        for (let i = 0; i < s.seq; i++) {
          const ev = s.eventAt(i);
          if (ev) list.push(ev);
        }
      } else if (typeof s.eventList === "function") {
        try {
          list = s.eventList();
        } catch {
          list = null;
        }
      } else if (Array.isArray(s.events)) {
        list = s.events;
      }
    }
    if (!list?.length) {
      console.warn(
        `[dsh-browser-relay] 会话 ${sessionId} 已重挂但历史事件不可读：` +
          `inspect 失败且 session 形态 seq=${typeof s.seq} eventAt=${typeof s.eventAt} eventList=${typeof s.eventList} events=${Array.isArray(s.events)} keys=[${Object.keys(s).slice(0, 20).join(",")}]`,
      );
    }
    for (let i = 0; i < (list ?? []).length; i++) {
      try {
        // 浅拷贝回填 js：journal 事件自带 seq（DSH journal seq 空间）时优先用——与 live 透传、
        // surfaceOp/sourceEventSeqs 折叠区间同一空间（此前用数组下标导致回放事件标识与 DSH 对不上）；
        // 无 seq 的合成事件回落数组下标。journal 事件可能只读，原地写入会炸掉整段回放
        const raw = list[i];
        const ev = { ...raw, js: typeof raw?.seq === "number" && raw.seq > 0 ? raw.seq : i };
        if (ev.type === "assistant/message") {
          const t = textOf(ev.data?.message?.content ?? ev.data?.content);
          if (!t || !INTERNAL_USER_NOISE.test(t)) pushEnvelope(task, ev); // 内部注入剔除；纯 reasoning 也透传
        } else if (ev.type === "user/message") {
          const msg = ev.data?.message ?? ev.data;
          let t = textOf(msg?.content);
          // DSH 内部注入（运行时上下文快照、<system-reminder> 技能清单、任务名摘要）与 relay 任务提示词不算用户发言，回放剔除；
          // relay 首回合提示词包裹体（剧本+记忆+任务：原文）需剥壳还原用户原始文本。剥壳兼容任意包裹形态：
          // 取最后一个「任务：/任务:」标记后的文本；剥不动一律丢弃——0.10.42 曾把剥壳失败原文透传，
          // 结果 DSH 内部注入（DeepSeek Harness checkout / Time sampled 快照）被当用户气泡显示，已回退
          let dataOverride = null;
          if (!t || INTERNAL_USER_NOISE.test(t)) {
            t = String(t ?? "").replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
            const iTask = Math.max(t.lastIndexOf("任务："), t.lastIndexOf("任务:"));
            const peeled = iTask >= 0 ? t.slice(iTask + 3).trim() : "";
            if (!peeled) continue; // 剥不动即内部注入：宁可回放少一条也不放噪音进会话流
            t = peeled;
            dataOverride = {
              ...ev.data,
              message: { ...(msg ?? {}), content: [{ type: "text", text: t }] },
            };
          }
          task.lastUserEcho = { text: t, at: Date.now() }; // 回放的用户消息同样进入防双发窗口（与 live 提交同语义）
          pushEnvelope(task, ev, dataOverride);
        } else pushEnvelope(task, ev); // tool/call 原件即执行行 / tool/result / deliverables / turn|step 边界等白名单余项
      } catch (e) {
        // 单个坏事件跳过：历史回放宁可缺一条也不让整个 history 接口 500
        console.warn(`[dsh-browser-relay] 跳过无法回放的历史事件（${String(e?.message ?? e)}）`);
      }
    }
    // live agent 权威态优先（0.8.25）：DSH agents 注册表暴露的 status 是自家 workspace/session-stop
    // 判定「能否停止」的同款字段——running 即真在跑，直接跟随，无需 turn 事件几何推断；
    // 非 live（磁盘恢复的全新 agent 对象）恒 idle，落到下方既有分析
    try {
      if (agent?.status === "running") {
        task.status = "running";
        task.statusText = "DSH agent 执行中（重挂跟随）";
        console.log(`[dsh-browser-relay] 会话 ${sessionId} 重挂：agent.status=running 权威跟随`);
        return task;
      }
    } catch {
      /* 权威态读取失败落到既有分析 */
    }
    // 回合进行中探测：最后一条 turn/start 晚于最后一条 turn/end → 存在未闭合回合。
    // 但断头（start 晚于 end）≠ 一定还在执行：relay 断连期间回合可能已实际终止，只是 turn/end 丢失。
    // 读 turnBoundary 投影分辨：lastStepBoundary.kind === "start" = 有步骤正在飞（真在跑，照旧跟随，0.8.5）；
    // 无步骤在飞 = 断头僵尸回合——若照旧标 running，重挂任务缺静默计时基线（lastEventAt 等未初始化）无收敛路径，
    // 用户切回会话后每条消息都被 messageRoute 的 running 守卫 409 拦截，表现为「切回后发消息迟迟没反应」。
    // 投影不可用（null，旧版 DSH）保持旧行为：宁可误跟也不误停
    let turnStartAt = -1;
    let turnEndAt = -1;
    (list ?? []).forEach((ev, i) => {
      if (ev.type === "turn/start") turnStartAt = i;
      else if (ev.type === "turn/end") turnEndAt = i;
    });
    if (turnStartAt > turnEndAt) {
      let stepInFlight = null;
      try {
        const tb = ctx.get("sessionProjections")?.stateOf?.(agent.session, "turnBoundary");
        stepInFlight = tb ? tb.lastStepBoundary?.kind === "start" : null;
      } catch {
        stepInFlight = null;
      }
      if (stepInFlight === false) {
        task.status = "chat";
        task.statusText = "对话中（可继续输入）";
      } else {
        task.status = "running";
        task.statusText = "DSH agent 执行中（relay 重启已自动重挂跟随）";
      }
    }
    task.lastEventAt = task.lastContentAt = Date.now(); // 静默兜底计时基线：重挂时刻起算（缺失会致 anyQuiet 恒 0、兜底永不生效）
    return task;
  }

  // ---------- 扩展分发：向导页 + zip 下载（lib/apis/wizard.js）----------

  // HTTP 路由：端点实现按能力域拆在 lib/apis/（http 工具 / memory / wizard 分发 / tasks 任务域）
  async function handleHttp(req, res) {
    const env = {
      ctx,
      port,
      token,
      version: RELAY_VERSION,
      tasks,
      sessionTasks,
      reattachSession,
      markActive, // 标签页前台会话登记（多会话并行：后台会话的页面命令被拒）
      pushEnvelope, // journal 透传（白名单门）
      pushSys, // relay 合成通知 → system/message
      pushUserMsg, // relay 合成用户回显 → user/message（含防双发窗口旁路）
      pushToolCall, // MCP 合成命令进度 → tool/call
      pushToolResult, // MCP 合成命令回传 → tool/result
      createTask,
      probeSessionId,
      makeSubmit,
      armChatIdle,
      askHolds,
      askSeen, // 面板在线判定心跳（/ask/poll 访问时刷新）
      mcpGateway, // MCP streamable-http 网关（0.9.12）
      mcpEnabled,
      mcpTools,
      bridgeTools: BRIDGE_TOOLS,
      dispatchCommand,
      createMcpTask,
      askOnline,
      ensureAskSweep,
    };
    if (req.method === "GET" && req.url === "/") return landing(env, req, res);
    if (req.method === "GET" && req.url === "/dsh-assistant.min.js")
      return assistantJs(env, req, res);
    if (req.method === "GET" && req.url?.split("?")[0] === "/dsh-md-core.js")
      return coreJs(env, req, res); // 页面版渲染核心独立产物（loader 按需 module 加载；?v=版本号做缓存换 key）
    if (req.method === "GET" && req.url?.startsWith("/plugins/@changfenhuang/dsh-genui/assets/"))
      return genuiAsset(env, req, res); // GenUI 独立运行时（dsh-ui 围栏 iframe 用）
    if (
      req.method === "GET" &&
      (req.url?.split("?")[0] === "/plugins/manifest.json" ||
        /^\/plugins\/[a-z0-9_-]+\/[a-z0-9_-]+\.js(\?.*)?$/.test(req.url ?? ""))
    )
      return pluginAsset(env, req, res); // 适配器插件通用静态路由（新增适配器无需改 relay）
    if (req.method === "POST" && req.url === "/memory") return memory(env, req, res);
    if (req.method === "POST" && req.url === "/task") return createTaskRoute(env, req, res);
    if (req.method === "GET" && req.url?.startsWith("/sessions-status"))
      return sessionsStatusRoute(env, req, res); // 后台会话状态批量查询（多会话并行，面板会话列表标记用）
    if (req.method === "GET" && req.url?.startsWith("/file?")) return fileRoute(env, req, res);
    if (req.method === "GET" && req.url?.startsWith("/attachment?")) return attachmentRoute(env, req, res);
    if (req.method === "GET" && req.url?.startsWith("/img?")) return serveImg(env, req, res);
    if (req.method === "POST" && req.url?.startsWith("/upload?")) return uploadRoute(env, req, res);
    if (req.method === "GET" && req.url?.startsWith("/skills")) return skillsRoute(env, req, res);
    if (req.method === "GET" && req.url?.startsWith("/task/by-tab")) return byTabRoute(env, req, res);
    if (req.method === "POST" && /^\/task\/\d+\/command$/.test(req.url ?? ""))
      return commandRoute(env, req, res);
    if (req.method === "POST" && /^\/task\/\d+\/message$/.test(req.url ?? ""))
      return messageRoute(env, req, res);
    if (req.method === "POST" && /^\/task\/\d+\/answer$/.test(req.url ?? ""))
      return answerRoute(env, req, res);
    if (req.method === "POST" && /^\/task\/\d+\/approval$/.test(req.url ?? ""))
      return approvalRoute(env, req, res);
    if (req.method === "GET" && /^\/task\/\d+\/poll/.test(req.url ?? ""))
      return pollRoute(env, req, res);
    if (req.method === "GET" && /^\/task\/\d+\/stream(\?.*)?$/.test(req.url ?? ""))
      return streamRoute(env, req, res);
    if (req.method === "GET" && /^\/task\/\d+\/history/.test(req.url ?? ""))
      return historyRoute(env, req, res);
    if (req.method === "POST" && req.url === "/task/result") return resultRoute(env, req, res);
    if (req.method === "POST" && req.url === "/task/cancel") return cancelRoute(env, req, res);
    if (
      (req.method === "GET" || req.method === "POST") &&
      req.url?.split("?")[0] === "/sessions-registry"
    )
      return registryRoute(env, req, res); // 0.9.12 修复：剥 query 再匹配——0.9.7 加 ?ws= 过滤时精确相等匹配会把带参请求落到 404
    if (req.method === "GET" && /^\/ask\/poll/.test(req.url ?? "")) return askPollRoute(env, req, res);
    if (req.method === "POST" && req.url === "/ask/answer") return askAnswerRoute(env, req, res);
    if (req.method === "POST" && req.url === "/ask/approval") return askApprovalRoute(env, req, res);
    if (req.method === "GET" && req.url === "/extension.zip") return extensionZip(env, req, res);
    if (req.method === "POST" && req.url === "/tabs/announce")
      return mcpGateway.announce(env, req, res, await jsonBody(req)); // 面板标签页心跳注册（MCP list_tabs 数据源）
    if (
      (req.method === "POST" || req.method === "GET" || req.method === "DELETE") &&
      req.url === "/mcp"
    )
      return mcpGateway.route(env, req, res); // MCP streamable-http 端点（0.9.12，mcp.enabled 开启时）
    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }
    json(res, 404, { error: { message: "not found" } });
  }

  const server = http.createServer((req, res) => {
    // CORS 按请求收口（0.9.20）：方式二接入存在页面与代理不同域且改不了的部署，`ACAO: *` 的问题——
    // ① 不能随凭证（credentials:include 的请求被浏览器直接拒绝，网关若要求业务 cookie 随行即死）；
    // ② 部分严格网关/WAF 的预检校验不认 `*`。这里统一按 Origin 回显并允许凭证；无 Origin
    //（curl/外部 API 消费者/同源请求）回退 `*`。relay 鉴权是 Bearer token（方式二由代理注入），
    // 不依赖 cookie/ambient 凭证，回显任意 Origin 无越权面。vary: origin 提示缓存层按 Origin 区分缓存，
    // 防代理缓存把 A 源的回显头吐给 B 源。路由层 CORS_HEADERS 已不含 allow-origin，setHeader 与其合并生效
    const origin = String(req.headers.origin ?? "");
    res.setHeader("access-control-allow-origin", origin || "*");
    res.setHeader("vary", "origin");
    if (origin) res.setHeader("access-control-allow-credentials", "true");
    handleHttp(req, res).catch((e) => {
      console.error(`[dsh-browser-relay] HTTP 异常 ${String(e?.message ?? e)}`);
      try {
        if (!res.headersSent) json(res, 500, { error: { message: String(e?.message ?? e) } });
        else res.destroy();
      } catch {
        /* 忽略 */
      }
    });
  });
  server.on("error", (e) =>
    console.error(`[dsh-browser-relay] 服务端错误 ${String(e?.message ?? e)}`),
  );
  const host = String(config?.host ?? "0.0.0.0"); // 默认监听所有网卡；仅本机可改 patch host: 127.0.0.1
  server.listen(port, host, () => {
    console.log(
      `[dsh-browser-relay] 通信桥已启动 v${RELAY_VERSION} http://${host}:${port}（任务经 DSH 创建会话执行；口令来源 ${tokenSource}）`,
    );
  });

  startImgSweeper(ctx); // 图片缓存清扫：启动即扫 + 每小时一轮（TTL + 容量双上限）
  ensureAgentsMd().catch((e) =>
    console.log(`[dsh-browser-relay] 启动写入全局 AGENTS.md 失败（任务时将重试并回退内联规则）：${String(e?.message ?? e).slice(0, 120)}`),
  ); // 启动即维护全局规则块，保证规则版本与插件一致
  ctx.effect(
    () => async () => {
      settleAllTasks("relay 已停止");
      try {
        await removeAgentsMdBlock(); // 停用/卸载时移除全局规则块；await 确保 DSH 进程退出前写完
      } catch {
        /* 清理失败不阻塞停止 */
      }
      try {
        server.close();
      } catch {
        /* 忽略 */
      }
    },
    "browser-relay.server",
  );
}

export { apply, inject, name };
