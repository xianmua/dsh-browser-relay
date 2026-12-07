// dsh-browser-relay：DSH 与浏览器之间的通信桥（cordis 插件，零第三方依赖）。
// 扩展任务在 DSH 创建会话由 agent 执行，页面操作经 browser_* 工具桥接回扩展；Bearer token 鉴权。

import http from "node:http";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { CORS_HEADERS, json, jsonBody } from "./apis/http.js";
import { memory, readMemory } from "./apis/memory.js";
import { readJson, writeJson } from "./apis/fs-json.js";
import { landing, extensionZip, assistantJs, coreJs, genuiAsset } from "./apis/wizard.js";
import { fileRoute, uploadRoute } from "./apis/files.js";
import { rewriteMdImages, serveImg, startImgSweeper } from "./apis/imgcache.js";
import {
  createTaskRoute,
  skillsRoute,
  commandRoute,
  messageRoute,
  answerRoute,
  approvalRoute,
  pollRoute,
  taskSnapshot,
  historyRoute,
  byTabRoute,
  resultRoute,
  cancelRoute,
  registryRoute,
} from "./apis/tasks.js";
import { askPollRoute, askAnswerRoute, askApprovalRoute } from "./apis/ask.js";
import { StreamHub } from "./apis/stream.js";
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
    /^你正在通过用户的浏览器扩展|^Current runtime context|^任务名「|^已注入运行时上下文|<system-reminder>|^A skill is a reusable|^You are repeating the exact same tool call|^Time sampled while preparing turn|^Repeated tool call detected:/;
  const tasks = new Map(); // taskId -> task
  const sessionTasks = new Map(); // sessionId -> task（工具按会话路由）
  let taskNonce = 0;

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
    hub?.broadcastTask(task); // SSE 推送（0.9.1）：同一「有变化」信号双通道下发，HTTP 长轮询仅供外部 API 消费者
  }

  // ---------- 孤儿托管池：DSH 自发会话（面板未绑定任务）的提问/审批，面板在线时经 /ask/* 接管作答 ----------
  const askHolds = new Map(); // holdId -> { kind, sessionId, data, resolve, fallback, timer }（Map 有序：poll 各取最旧一条）
  const askSeen = { t: 0 }; // 仅外部 API 调 /ask/poll 时更新；面板在线判定已改走推送 hub（0.9.0）
  let hub = null; // SSE 推送中心（0.9.1；server 启动前创建，见下方赋值；创建前 askOnline 回退心跳判定）
  const ASK_ONLINE_MS = 12_000; // 心跳有效窗（legacy：仅 hub 未建好时兜底）
  const askOnline = () =>
    hub ? hub.online() : Date.now() - askSeen.t < ASK_ONLINE_MS;
  let askSweepTimer = null;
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
  // 托管一个孤儿请求（仅面板在线时调用）：挂起等面板作答；120s 超时/面板离线/中止 → next() 放行官方 UI
  function holdForPanel(kind, sessionId, data, request, next) {
    const holdId = `hold-${++askNonce}`;
    data.callId = holdId; // 面板回传标识统一用 holdId（官方 callId 仅绑定任务路径需要），杜绝跨会话撞号
    return new Promise((resolve) => {
      const entry = { kind, sessionId, data, resolve: null, fallback: null, timer: null };
      const done = (value) => {
        clearTimeout(entry.timer);
        request.signal?.removeEventListener("abort", onAbort);
        if (askHolds.get(holdId) === entry) askHolds.delete(holdId);
        hub?.broadcastAsks(); // 出池撤卡：面板即时收到空快照收卡（原短轮询 ≤3s 收敛，推送后即时）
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
      hub?.broadcastAsks(); // 新孤儿卡入池即时推给面板（连接即重放语义）
      ensureAskSweep(); // 卡在池期间启动心跳扫描：面板离线即放行
      entry.timer = setTimeout(fallback, 120_000);
      request.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  // SSE 推送中心（0.9.1）：快照形状与 pollRoute respond 完全同源（共用 taskSnapshot），
  // 面板所有轮询（ask/poll + task/poll）由此单条连接多路复用下发。鉴权走 HTTP guard 同一条通路（0.9.0 的
  // WS upgrade 头鉴权已随传输层废弃——业务代理链剥 Upgrade 头，SSE 普通 HTTP 流式响应零代理配置兼容）
  // MCP streamable-http 网关（0.9.12）：browser_* 桥对外暴露为标准 MCP server（/mcp 路由）。
  // 默认关闭（mcp.enabled）：DSH 插件模式原生 browser_* 已注册，两套同义工具并存只会浪费上下文与审批项
  const mcpEnabled = config?.mcp?.enabled === true;
  hub = new StreamHub({
    version: RELAY_VERSION,
    mcpEnabled, // ready 帧下发，面板据此决定是否发 tabs/announce 心跳（0.9.14：关闭即零请求）
    getTask: (id) => tasks.get(id),
    buildSnapshot: taskSnapshot,
    buildAsks: () => {
      const oldest = (kind) => {
        for (const h of askHolds.values())
          if (h.kind === kind) return { ...h.data, sessionId: h.sessionId };
        return null;
      };
      return { question: oldest("question"), approval: oldest("approval") };
    },
  });
  const mcpTools = config?.mcp?.tools === "all" ? "all" : "safe"; // safe=6 个页面操作；all 追加 execute_js/batch/navigate
  const mcpGateway = new McpGateway({ version: RELAY_VERSION, tasks, pushEvent, hub });
  // 断链修复：模型输出超长 URL 偶发在图片/链接目标内折行，markdown 语法随之失效按字面显示；
  // 目标地址剔除空白拼回完整 URL。只有剔除后恰好是 http(s) 地址才改写，正常内容一概不碰。
  // 0.8.27：实测还混入 ✦ 等装饰符与零宽/变体字符（如 `](✦\nhttps://…`）——这些符号不会出现在
  // 合法 URL 里（出现即被 percent 编码），随空白一并剔除安全
  const MD_LINK_NOISE =
    /\s|[\u200B\u200C\u200D\uFE0E\uFE0F\u2726\u2727\u2605\u2606\u2728\u273F\u2740\u2749\u274A\u274B\u25CF\u25CB\u25C9\u25CE\u25C6\u25C7\u2022\u27A4\u25BA\u25B6]/g;
  function repairMdLinks(text) {
    return String(text).replace(/(!\[[^\]]*\]|\[[^\]]*\])\(([^)]*)\)/g, (m, head, dest) => {
      const fixed = dest.replace(MD_LINK_NOISE, "");
      return fixed !== dest && /^https?:\/\//.test(fixed) ? `${head}(${fixed})` : m;
    });
  }
  // 表格规整：模型输出的表格常紧贴上一段文字（缺空行），GFM 不再识别为表格，整块按字面
  // 显示竖线——表格块前自动补空行（跳过代码围栏内部，不改动代码内容）
  function normalizeTables(text) {
    const lines = String(text).split("\n");
    let fence = null;
    for (let i = 0; i < lines.length; i++) {
      const m = /^\s*(`{3,}|~{3,})/.exec(lines[i]);
      if (m) {
        fence = fence === m[1] ? null : fence || m[1]; // 首行即围栏也要登记，故从 i=0 起扫
        continue;
      }
      if (i > 0 && !fence && /^\s*\|/.test(lines[i]) && lines[i - 1].trim() && !/^\s*\|/.test(lines[i - 1])) {
        lines.splice(i, 0, "");
        i++;
      }
    }
    return lines.join("\n");
  }
  // md 回复长度上限：多图回复仅图片语法即可达数千字符（签名 URL 700+/条），8000 会把分析
  // 报告拦腰截断；超限时按段落边界收尾并标注，避免切在句子甚至 markdown 语法中间
  const MD_MAX = 100000;
  function cutMd(text) {
    const s = String(text);
    if (s.length <= MD_MAX) return s;
    const p = s.lastIndexOf("\n\n", MD_MAX);
    return s.slice(0, p > MD_MAX * 0.6 ? p : MD_MAX) + "\n\n…（回复过长，超出部分未展示）";
  }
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
  // md 事件文本统一管线：截断 → 图片改写本机缓存端点 → 断链修复 → 表格规整。
  // pushEvent 下发与 pushFinalReply 去重比对必须走同一管线：此前去重拿「原始总结文本」
  // 与「管线加工后的存储文本」做全等比较，模型回复里一含表格/图片/断链 URL（管线会改写文本），
  // 比对必不等 → 同一答案被最终回复通道再推一遍（偶发回答 2 遍的根因，0.8.16 修复）
  function toMdText(text) {
    return cutMd(normalizeTables(rewriteMdImages(repairMdLinks(String(text).trim()))));
  }
  function pushEvent(task, text, md, user) {
    // md 事件（assistant 回复）保留换行交扩展渲染 markdown；普通进度行压平截 160（URL 让位不切）。
    // 图片先改写为本机 /img 缓存端点再截断：改写后 URL 变长，顺序不能反
    const line = md
      ? toMdText(text)
      : user
        ? String(text).trim().slice(0, 2000) // 用户消息保留换行与完整内容（面板靠换行把附件路径块图形化为文件 chip，单行化会让它原样回显成一坨）
        : cutKeepUrl(String(text).replace(/\s+/g, " ").trim(), 160);
    if (!line) return;
    task.events.push(
      md
        ? { seq: ++task.seq, text: line, md: true }
        : user
          ? { seq: ++task.seq, text: line, user: true, at: Date.now() } // at：服务端同文本防双发窗口依据(0.9.14)
          : { seq: ++task.seq, text: line },
    );
    // 上限 2000：会话列表切回要整段回放历史，太短会截断；事件是短文本行，内存可承受
    if (task.events.length > 2000) task.events.splice(0, task.events.length - 2000);
    wakePoll(task);
  }

  // 最终回复去重下发：扫描器已把最后一条 assistant/message push 进事件列表，与总结相同时不再重复
  function pushFinalReply(task, finalText) {
    if (finalText) {
      const lastMd = [...task.events].reverse().find((e) => e.md);
      if (lastMd?.text !== toMdText(finalText)) pushEvent(task, finalText, true);
    } else pushEvent(task, "完成：无总结文本");
  }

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

  // 开放提问应答器：面板会话抢先接管问题卡；非面板会话面板在线时也托管（孤儿卡），不在线放行，120s 未答或中止撤卡放行官方兜底
  ctx.on(
    "user-questions/request",
    (request, next) => {
      const sessionId = String(request?.agent?.session?.id ?? "");
      const task = sessionId ? sessionTasks.get(sessionId) : null;
      if (!task) {
        // 无绑定任务：DSH 自发会话——面板在线则托管给面板作答，不在线立即放行官方 UI
        if (!sessionId || !askOnline()) return next();
        return holdForPanel("question", sessionId, toQuestion("", request.questions), request, next);
      }
      const heldCallId = String(request.wait?.callId ?? `open-${task.id}-${Date.now()}`);
      task.question = toQuestion(heldCallId, request.questions);
      task.statusText = "等待回答";
      pushEvent(task, task.question.questions.map((x) => x.question).join("；"));
      wakePoll(task);
      const withdraw = () => {
        if (task.question?.callId === heldCallId) {
          task.question = null;
          wakePoll(task);
        }
      };
      return new Promise((resolve) => {
        const done = (value) => {
          clearTimeout(timer);
          request.signal?.removeEventListener("abort", onAbort);
          if (task.openResolve === done) task.openResolve = null;
          resolve(value);
        };
        const onAbort = () => {
          withdraw();
          done(undefined);
        };
        const timer = setTimeout(() => {
          if (task.openResolve !== done) return;
          task.openResolve = null;
          withdraw();
          Promise.resolve(next()).then(done, done);
        }, 120_000);
        task.openResolve = done;
        request.signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    { global: true, prepend: true },
  );

  // 权限审批接管：DSH 越权请求（如 workspace-write→danger-full-access）原本只在 DSH web UI 弹卡，
  // 面板会话完全看不到导致 agent 永久挂起。这里抢先托管：面板弹审批卡，用户在面板上允许/拒绝；
  // 非面板会话面板在线时也托管（孤儿卡）；面板不在线放行官方审批 UI；120s 未答自动放行官方兜底（防面板关页后无人应答）
  ctx.on(
    "approval/request",
    (request, next) => {
      const sessionId = String(request?.agent?.session?.id ?? "");
      const task = sessionId ? sessionTasks.get(sessionId) : null;
      if (!task) {
        // 无绑定任务：DSH 自发会话——面板在线则托管给面板审批，不在线立即放行官方审批 UI
        if (!sessionId || !askOnline()) return next();
        return holdForPanel(
          "approval",
          sessionId,
          { toolName: String(request.toolName ?? ""), reason: String(request.reason ?? "") },
          request,
          next,
        );
      }
      task.approval = {
        toolName: String(request.toolName ?? ""),
        reason: String(request.reason ?? ""),
      };
      task.statusText = "等待审批";
      pushEvent(
        task,
        `等待审批：${task.approval.toolName}${task.approval.reason ? `（${task.approval.reason}）` : ""}`,
      );
      wakePoll(task);
      const withdraw = () => {
        if (task.approval) {
          task.approval = null;
          if (task.status === "running") task.statusText = "执行中";
          wakePoll(task);
        }
      };
      return new Promise((resolve) => {
        const done = (value) => {
          clearTimeout(timer);
          request.signal?.removeEventListener("abort", onAbort);
          if (task.approvalResolve === done) task.approvalResolve = null;
          withdraw(); // 审批已收敛：必须撤卡并唤醒 poll，否则面板下一拍又把卡片画回来
          resolve(value);
        };
        const onAbort = () => {
          withdraw();
          done("cancelled");
        };
        const timer = setTimeout(() => {
          if (task.approvalResolve !== done) return;
          task.approvalResolve = null;
          withdraw();
          Promise.resolve(next()).then(done, done);
        }, 120_000);
        task.approvalResolve = done;
        request.signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    { global: true, prepend: true },
  );

  // 智能等级硬拦截（执行层，特效由扩展侧独立开关 showFx 控制，与档位解绑）：
  // L0 dshonly 纯 DSH：禁一切页面工具，全量放行 DSH 能力；L1 none 仅问答：只放行 ask_user_question；
  // L2 page 本页面读写：放行页面操作工具（禁导航）；L3 site / L4 dsh：页面工具 + browser_navigate（同域校验由扩展执行层做）；L5 all 与非面板会话不拦
  const BROWSER_TOOLS = new Set([
    "browser_get_state",
    "browser_click",
    "browser_input",
    "browser_select",
    "browser_fill_by_label",
    "browser_scroll",
    "browser_execute_js",
    "browser_batch",
    "browser_navigate",
  ]);
  const PANEL_TOOLS = new Set([
    "browser_get_state",
    "browser_click",
    "browser_input",
    "browser_select",
    "browser_fill_by_label",
    "browser_scroll",
    "browser_execute_js",
    "browser_batch",
    "ask_user_question",
  ]);
  const SITE_TOOLS = new Set([...PANEL_TOOLS, "browser_navigate"]);
  ctx.on(
    "tools/pre-execute",
    (exec, next) => {
      const task = exec?.agent?.session?.id ? sessionTasks.get(exec.agent.session.id) : null;
      // L4 dsh 与 L5 all 均放行 DSH 原生工具（L4 档定义即「页面+DSH 工具」，prompt 侧已软约束仅限任务取数）；
      // L4 与 L5 的执行层差异在扩展侧 browser_navigate 域校验（L4 同域，L5 不限）
      if (!task || task.aiLevel === "all" || task.aiLevel === "dsh") return next();
      if (task.aiLevel === "dshonly") {
        // L0 纯 DSH：只拦页面工具，其余 DSH 能力全量放行
        if (!BROWSER_TOOLS.has(exec.name)) return next();
        return {
          kind: "deny",
          reason: `智能等级限制：本任务为「L0 纯 DSH」模式，禁止与页面交互（${exec.name} 已被拦截）。请直接使用 DSH 提供的其他工具完成任务，不要读取或操作页面。`,
        };
      }
      const allowed =
        task.aiLevel === "none"
          ? new Set(["ask_user_question"])
          : task.aiLevel === "page"
            ? PANEL_TOOLS
            : SITE_TOOLS;
      if (allowed.has(exec.name)) return next();
      return {
        kind: "deny",
        reason:
          task.aiLevel === "none"
            ? `智能等级限制：本任务为「L1 仅问答」模式，页面操作工具（browser_*）已被禁用，${exec.name} 已被拦截。请直接用文字回答用户问题，需要用户补充信息时用 ask_user_question 提问。`
            : task.aiLevel === "page"
              ? `智能等级限制：本任务为「L2 本页面读写」模式，只允许在当前页面内读写（browser_* 页面操作工具），导航类工具 ${exec.name} 已被拦截。请仅基于当前页面完成任务。`
              : `智能等级限制：本任务为「L3 站内浏览」模式，仅允许页面操作工具（browser_*，含同域内 browser_navigate），${exec.name} 已被拦截。请改用浏览器工具完成页面操作；字段值取任务文本或页面可见内容，缺失就填合理演示值并在总结里说明。`,
      };
    },
    { global: true, prepend: true },
  );

  // 工具执行 = 入队命令等扩展回传；exec.signal 中止时立即收敛
  function dispatchCommand(task, tool, args, exec) {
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
      pushEvent(task, `等待页面执行：${tool}`); // 内部唤醒挂起的轮询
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
      events: [],
      seq: 0,
      commandNonce: 0,
      pending: [],
      pollWaiters: [],
      firstSeq: 0,
      cursor: 0,
      timer: null,
      lastTurnEndKind: "",
      lastToolName: "",
      ownRequestIds: new Set(),
      recheckUsed: false,
      hadWriteTool: false,
      inReview: false,
      streamBuf: "",
      streamKind: "",
      lastStreamPush: 0,
      lastPoll: 0,
      disposeStream: null,
      chat: false,
      question: null,
      usage: null,
      lastContentAt: Date.now(),
      lastContentEvType: "user/message",
      mcp: true,
    };
    tasks.set(task.id, task);
    pushEvent(task, `MCP 浏览器任务已创建：${title || url}`);
    return task;
  }

  // 全局工具对所有 agent 可见：无关联任务时快速报错，避免普通聊天挂起
  const BRIDGE_TOOLS = [
    {
      name: "browser_get_state",
      description:
        "读取当前浏览器页面状态：返回 URL、标题和带索引的可交互元素列表（如 [12]<input placeholder=…>文本）。操作页面前先调用它获取元素索引。",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "browser_click",
      description: "点击页面上指定索引的元素。",
      parameters: {
        type: "object",
        properties: { index: { type: "integer", description: "browser_get_state 返回的元素索引" } },
        required: ["index"],
        additionalProperties: false,
      },
    },
    {
      name: "browser_input",
      description: "向指定索引的输入框输入文本（自动清空原内容）。普通文本输入用这个。",
      parameters: {
        type: "object",
        properties: {
          index: { type: "integer", description: "元素索引" },
          text: { type: "string", description: "要输入的文本" },
        },
        required: ["index", "text"],
        additionalProperties: false,
      },
    },
    {
      name: "browser_select",
      description:
        "为指定索引的下拉框选择选项，一步完成（原生 select 与 el-select/antd 等自定义下拉都支持，内部自动点开面板按文本点选）。禁止先 browser_click 展开面板再找索引点击的多步走法。",
      parameters: {
        type: "object",
        properties: {
          index: { type: "integer", description: "元素索引" },
          text: { type: "string", description: "选项文本（完整匹配优先）" },
        },
        required: ["index", "text"],
        additionalProperties: false,
      },
    },
    {
      name: "browser_scroll",
      description: "滚动页面。direction 为 up/down/left/right，amount 为可选像素数（默认约 500）。",
      parameters: {
        type: "object",
        properties: {
          direction: { type: "string", enum: ["up", "down", "left", "right"] },
          amount: { type: "integer", description: "滚动像素数，可省略" },
        },
        required: ["direction"],
        additionalProperties: false,
      },
    },
    {
      name: "browser_fill_by_label",
      description: "按字段标签文案定位输入框并填写（在 browser_get_state 里找不到对应索引时用）。",
      parameters: {
        type: "object",
        properties: {
          label: { type: "string", description: "字段标签文案" },
          text: { type: "string", description: "要输入的文本" },
        },
        required: ["label", "text"],
        additionalProperties: false,
      },
    },
    {
      name: "browser_execute_js",
      description:
        "在页面里执行一段 JavaScript 并返回结果文本（谨慎使用，仅在前述工具无法完成时）。代码包在 async 函数体中执行，取返回值必须用顶层 return 语句（裸表达式的值不会被捕获）。",
      parameters: {
        type: "object",
        properties: {
          code: {
            type: "string",
            description: "JS 语句（async 函数体），末尾用 return 返回要拿到的值",
          },
        },
        required: ["code"],
        additionalProperties: false,
      },
      timeoutMs: 60000,
    },
    {
      name: "browser_batch",
      description:
        "批量执行一组页面操作：扩展端本地连续执行全部步骤，一次调用即完成，远快于逐步调用。适合表单批量填写等确定性操作序列；依赖中间结果的操作（点击后要看结果再决定下一步）请用单步工具。默认不中断：全跑完后汇总每步成败，模型只需补处理失败项。步骤超过 10 个时拆成多次调用（每次 ≤10 步），前一批执行完立即发下一批，页面会更快开始动。",
      parameters: {
        type: "object",
        properties: {
          steps: {
            type: "array",
            description: "操作步骤列表，按顺序执行",
            items: {
              type: "object",
              properties: {
                tool: {
                  type: "string",
                  enum: [
                    "browser_click",
                    "browser_input",
                    "browser_select",
                    "browser_scroll",
                    "browser_fill_by_label",
                  ],
                  description: "单步工具名",
                },
                args: {
                  type: "object",
                  description:
                    '该工具的参数，如 {"index":12,"text":"张三"} 或 {"label":"试验负责人","text":"张三"}',
                },
              },
              required: ["tool", "args"],
              additionalProperties: false,
            },
          },
          stopOnError: {
            type: "boolean",
            description: "某步失败即停止后续步骤（默认 false，全跑完汇总）",
          },
        },
        required: ["steps"],
        additionalProperties: false,
      },
      timeoutMs: 300000,
    },
    {
      name: "browser_navigate",
      description:
        "导航当前标签页到指定 URL（同域内跳转，含子域）。L2 及以下被硬拦截；导航后新页面自动就绪，继续用 browser_get_state 获取新页面元素。",
      parameters: {
        type: "object",
        properties: { url: { type: "string", description: "目标地址（http/https 绝对 URL）" } },
        required: ["url"],
        additionalProperties: false,
      },
    },
  ];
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
        // chat 态拒绝页面命令；但后台复核轮（inReview）是回合的合法延续，必须放行否则复核读不到页面、沦为空转
        if (task.status !== "running" && !task.inReview)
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
      seq: 0,
      commandNonce: 0,
      pending: [],
      pollWaiters: [],
      firstSeq: agent.session.seq,
      cursor: agent.session.seq,
      timer: null,
      lastTurnEndKind: "", // 最近一次 turn/end 的 reason.kind：面板状态文案与 DSH 对齐（aborted=已停止）
      lastToolName: "", // 最近一次工具调用：终态前判断是否校验过页面
      ownRequestIds: new Set(), // 面板提交的 requestId，扫描器据此跳过（本地已回显）
      recheckUsed: false,
      hadWriteTool: false, // 本回合是否做过页面写操作（input/select/fill_by_label/batch/click/execute_js）：只读任务跳过自动复核
      inReview: false, // 自动复核轮后台执行中：期间面板保持「已完成」，不回切执行中
      streamBuf: "",
      streamKind: "",
      lastStreamPush: 0,
      lastPoll: 0, // 最近一次面板轮询时间（懒清理判定：会话模式 30 分钟无轮询才清）
      disposeStream: null,
      chat: false, // 会话模式：任务回合结束后置 true，此后经 /task/:id/message 续聊
      question: null, // 待答问题 {callId, questions}：DSH ask_user_question 挂起时非空（官方 userQuestions 服务检测）
      usage: { input: 0, output: 0, total: 0 }, // 本回合 token 用量（turn/start 重置，step/end 累加，终态随 poll 下发）
      lastContentAt: Date.now(), // 内容事件计时基准（静默兜底用）：任务创建即视为一次用户发言
      lastContentEvType: "user/message",
    };
    tasks.set(task.id, task);
    sessionTasks.set(task.sessionId, task);
    // 流式帧（思考/正文增量不落会话事件）→ 面板实时可见；2.5s 节流防刷屏
    task.disposeStream = ctx.on(
      "agent/assistant-stream",
      ({ agent: subject, frame }) => {
        if (subject.session.id !== task.sessionId || task.status !== "running") return;
        if (frame.type === "start") {
          pushEvent(task, "模型推理中…");
          task.lastEventAt = task.lastContentAt = Date.now(); // 推理已开始：重置静默计时（防推理间隙被静默兜底误判回合结束）
          return;
        }
        if (frame.type !== "chunk") return;
        const c = frame.chunk;
        if (c.type !== "reasoning-delta" && c.type !== "text-delta") return;
        const kind = c.type === "reasoning-delta" ? "思考" : "回复";
        if (kind !== task.streamKind) {
          task.streamBuf = "";
          task.streamKind = kind;
        }
        task.streamBuf = (task.streamBuf + c.text).slice(-600);
        const now = Date.now();
        task.lastEventAt = task.lastContentAt = now; // 流式增量 = 回合在活动：重置静默计时（任何 delta 都算，先于节流判定）
        if (now - task.lastStreamPush < 2500) return;
        task.lastStreamPush = now;
        const tail = cutKeepUrl(task.streamBuf.replace(/\s+/g, " ").trim(), 120, true);
        if (tail) pushEvent(task, `${kind}：${tail}`);
      },
      { global: true },
    );
    // 会话事件扫描：tool/call 与 assistant 文本 → 面板进度行
    const watchSessionEvents = () => {
      try {
        const s = agent.session;
        for (; task.cursor < s.seq; task.cursor++) {
          const ev = s.eventAt(task.cursor);
          if (!ev) continue;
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
            !task.inReview && // 后台复核轮不算回合复活：保持「已完成」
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
            task.lastToolName = String(ev.data?.name ?? "");
            // 误收敛自愈（0.8.7）：静默兜底在回合圈未闭合时收敛属于猜测，深度搜索等长原生工具
            // 期间无事件穿过 relay；一旦有新内容事件到达，说明回合其实还在跑，立即拉回执行中
            if (task.prematureConverged && task.status === "chat") {
              task.prematureConverged = false;
              task.status = "running";
              task.statusText = "执行中（静默误收敛已自愈）";
              wakePoll(task);
              console.log(`[dsh-browser-relay] 任务 #${task.id} 静默误收敛自愈：新内容事件拉回执行中`);
            }
            // 页面写操作标记：自动复核只对写类任务有意义（防漏填），只读任务复核纯属浪费时间
            // 工具名带 browser_ 前缀（曾误写裸名导致 includes 永不命中、复核分支对所有任务失效）
            if (
              [
                "browser_input",
                "browser_select",
                "browser_fill_by_label",
                "browser_batch",
                "browser_click",
                "browser_execute_js",
              ].includes(task.lastToolName)
            ) {
              task.hadWriteTool = true;
            }
            let a = "";
            try {
              a = JSON.stringify(JSON.parse(ev.data?.arguments ?? "{}"));
            } catch {
              a = String(ev.data?.arguments ?? "");
            }
            pushEvent(
              task,
              `执行：${ev.data?.name ?? "?"}${a && a !== "{}" ? ` ${cutKeepUrl(a, 100)}` : ""}`,
            );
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
              if (t && !INTERNAL_USER_NOISE.test(t)) pushEvent(task, `DSH 侧：${t}`);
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
            if (t && !INTERNAL_USER_NOISE.test(t)) pushEvent(task, t, true); // 防重复告警等内部注入走 assistant 通道，同样剔除（0.8.8）
          } else if (ev.type === "turn/start") {
            task.inTurn = true; // 回合圈定：标记回合开启
            task.usage = { input: 0, output: 0, total: 0 }; // 新回合从零累计
            if (task.status === "chat" && !task.inReview) {
              // 已收敛到 chat 后 DSH 又开新回合（用户追问等）：面板回到执行中。
              // 复核轮例外：转后台复核期间保持「已完成」，不再把面板拖回执行中转圈
              task.status = "running";
              task.statusText = "执行中";
              wakePoll(task);
            }
          } else if (ev.type === "turn/end") {
            task.inTurn = false; // 回合圈定：标记回合关闭
            // 回合结束原因同步（completed/aborted/error/blocked/max-tokens）：DSH web 侧的「停止」
            // 就是 kind=aborted 的 turn/end，relay 据此把状态文案与 DSH 对齐（停止≠失败）
            task.lastTurnEndKind = String(ev.data?.reason?.kind ?? "");
            if (task.lastTurnEndKind === "aborted" && task.status === "running" && !task.inReview) {
              // DSH web 侧触发的停止同步到面板；relay 自己的停止在 cancelRoute 已推过行且先转了 chat，不会进此分支
              task.statusText = "已停止，可继续输入";
              pushEvent(task, "回合已停止（DSH 侧触发），会话保留可继续输入");
              wakePoll(task);
            }
          } else if (ev.type === "step/end") {
            const u = ev.data?.usage ?? {};
            const inp = Number(u.inputTokens ?? 0) || 0;
            const out = Number(u.outputTokens ?? 0) || 0;
            task.usage.input += inp;
            task.usage.output += out;
            task.usage.total += Number(u.totalTokens ?? inp + out) || 0;
          }
        }
      } catch {
        /* 会话读取异常不中断扫描 */
      }
      // DSH 提问检测：投影服务兜底（覆盖超时转待答场景）
      try {
        const q = (ctx.get("sessionProjections")?.stateOf?.(agent.session, "userQuestions")
          ?.questions?.active ?? [])[0];
        if (q && task.answeredCallId !== String(q.callId)) {
          const fresh = task.question?.callId !== q.callId;
          task.question = toQuestion(q.callId, q.questions);
          if (fresh) {
            pushEvent(task, task.question.questions.map((x) => x.question).join("；"));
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
      // 后台复核轮（inReview）与待提问/待审批场景不拉回，避免打破「复核不占状态栏」设计与问答交互态
      try {
        if (
          task.status !== "running" &&
          (turnBusy === true || agentStatus === "running") &&
          !task.inReview &&
          !task.question &&
          !task.approval
        ) {
          task.chat = true; // 仍是会话模式：回合结束后照常可继续输入
          task.status = "running";
          task.statusText = "DSH agent 执行中（DSH 侧发起，已自动跟随）";
          task.lastEventAt = task.lastContentAt = Date.now(); // 重置静默计时基线：从拉回时刻起算，防被兜底立即收敛
          task.prematureConverged = false; // 权威拉回非猜测性收敛，清掉自愈标记
          pushEvent(task, "检测到 DSH 侧发起的新回合，已自动跟随执行");
          wakePoll(task);
          console.log(`[dsh-browser-relay] 任务 #${task.id} 检测到 DSH 侧发起的回合，拉回执行中`);
        }
      } catch {
        /* 拉回异常不中断扫描 */
      }
      // 回合终态兜底：whenIdle 链路偶发丢失时按会话日志自愈。用回合圈定（turn/start…turn/end 配对）
      // 而非流尾判定——turn/end 后常跟 checkpoint/summary 等事件，流尾法会漏判导致「DSH 已停 relay 还在转」；
      // 同批内 turn/end 后又有 turn/start（自动复核已开新回合）则 inTurn 回到 true，不收敛
      try {
        if (
          task.inTurn === false &&
          task.status === "running" &&
          turnBusy !== true &&
          !task.question &&
          !task.approval
        ) {
          if (reviewEligible(task)) {
            // 写类任务：收敛与后台复核交接一并完成，别让 whenIdle 缺席丢掉复核
            startBackgroundReview(task);
          } else {
            task.chat = true;
            task.status = "chat";
            task.statusText =
              task.lastTurnEndKind === "aborted" ? "已停止，可继续输入" : "对话中（可继续输入）";
          }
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
            if (reviewEligible(task)) {
              startBackgroundReview(task);
            } else {
              task.chat = true;
              task.status = "chat";
              task.statusText =
                task.lastTurnEndKind === "aborted" ? "已停止，可继续输入" : "对话中（可继续输入）";
            }
            task.prematureConverged = false; // 权威收敛非猜测性收敛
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
          if (reviewEligible(task)) {
            // 写类任务：收敛与后台复核交接一并完成，别让 whenIdle 缺席丢掉复核
            startBackgroundReview(task);
          } else {
            task.chat = true;
            task.status = "chat";
            task.statusText =
              task.lastTurnEndKind === "aborted" ? "已停止，可继续输入" : "对话中（可继续输入）";
          }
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

  // 是否该转后台复核：做过页面写操作且收尾工具不是「读页面校验」（已校验过就无需复核），每任务最多 1 次
  function reviewEligible(task) {
    return (
      task.hadWriteTool &&
      task.lastToolName &&
      task.lastToolName !== "browser_get_state" &&
      !task.recheckUsed &&
      !task.inReview
    );
  }

  // 自动复核转后台：答案已完整落地即收敛「已完成」，复核回合后台跑（发现遗漏自动补齐并更新总结）。
  // 首回合（armIdleWatch）、续聊（armChatIdle）、圈定/静默兜底四条收尾路径共用——
  // 任一条缺了复核交接，写类任务都会在该路径上退化成「对话中」且漏掉补齐核对
  function startBackgroundReview(task) {
    task.recheckUsed = true;
    task.chat = true;
    task.status = "chat";
    task.statusText = "已完成，可继续输入";
    pushEvent(task, "自动复核转后台：结果已出，正在逐项核对（有遗漏会自动补齐）");
    wakePoll(task); // 面板立即结束执行态，复核轮不再占用状态栏
    task.inReview = true;
    (async () => {
      try {
        await makeSubmit(task.sessionId)(
          "（自动复核）你宣布了完成，但最后一次操作后没有校验页面。请立即 browser_get_state 核对：任务要求的每个字段是否都已填写/选择、是否提交成功；有遗漏用 browser_batch 补齐并重新提交，全部确认后用一句话总结（列出已处理字段清单）。",
        );
      } catch (e) {
        console.log(`[dsh-browser-relay] 复核回合提交失败：${String(e?.message ?? e)}`);
      }
      // 复核轮收尾：flush + 官方总结（此刻 status 已是 chat，不走主 whenIdle 路径）
      task.agent
        .whenIdle()
        .then(async () => {
          task.inReview = false;
          task.watchSessionEvents();
          try {
            await ctx.get("sessions")?.flush?.(task.agent.session);
          } catch {
            /* flush 失败不影响收尾 */
          }
          const { text: finalText, reason } = summarizeSession(task.agent.session, task.firstSeq);
          if (reason?.kind === "completed" && finalText) pushFinalReply(task, finalText);
          wakePoll(task);
        })
        .catch(() => {});
    })();
  }

  // 会话续聊：回合结束回 chat 态（不终态，可继续输入）；写类回合的复核转后台，用户不必为复核等待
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
        if (reviewEligible(task)) {
          startBackgroundReview(task); // 写类回合：收敛与后台复核交接一并完成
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
        pushEvent(task, `回合异常：${String(e?.message ?? e)}`);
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
  const RULE_TAIL = `0.5) 思考必须极简：一两句话决定动作即执行，禁止在思考里推演「索引↔字段」映射、罗列多套方案或反复推翻自己——get_state 结果里每个元素已带相邻标签文案，直接按对应关系执行，填错了看工具结果修正即可；1) 若任务带了本页操作剧本：把剧本当步骤参考（省去 get_state 分析），第一步直接 browser_batch 只执行与本次任务相关的步骤，**值一律取本次任务文本**；任务没给值的字段跳过该步，剧本里的旧值（人名/旧日期等）一律不得照抄进无关字段（填错字段比留空更糟）；某步失败看结果修正；每次 browser_input 的结果都带该处字段的「标签回显」，发现标签与目标字段不符（如把人名填进了订单号/日期/标题）必须立即重填正确索引，填错了宁可跳过也不留错值；人名只能填进人员类字段，订单号/编号/日期/标题类字段缺失时给符合其格式含义的演示值（如单号 SYDG2026xxxx、日期用今天），禁止拿人名或无关文本充数；无剧本时第一步 browser_get_state 了解页面，之后把能确定的所有 input/select/click 步骤放进 browser_batch 提交，完成后一次 get_state 校验；步骤总数超过 10 个时必须按页面区块拆成多个 browser_batch，每批最多 10 步，逐批连续下发（一批执行完立即规划下一批，禁止把所有步骤攒成一个大 batch 慢慢写）；2) browser_get_state 整个任务最多调 2-3 次（首次、批量后校验、失败排查），禁止每步操作后都调；3) 下拉字段直接用 browser_select(索引, "选项文本") 一步完成（自定义下拉会自动展开面板点选；匹配不到会自动选第一个，需要特定值时看返回的说明重新指定）；日期/日期范围字段禁止直接填写：先 browser_click 点击字段打开日历面板，面板出现后 browser_get_state 查看日期格子的索引，再逐个点击格子（范围日期先点开始日期格子再点结束日期格子，跨月用面板上的翻页箭头）；4) browser_execute_js 的分工：允许注入 HTML/CSS/JS 修改页面展示（插入元素、改样式、隐藏/高亮模块等），注入代码里附带必要的读取（querySelector 定位、getBoundingClientRect 查位置、读现有样式等）属于注入的前置步骤，完全允许；但禁止把它当 browser_get_state 的替代品去批量抓取页面内容/结构来回答问题（读页面一律用 browser_get_state），也禁止从页面里 fetch 后端接口调研数据；5) 禁止点击「返回/后退/取消」类导航按钮离开当前编辑页；6) 同一操作连续失败 2 次必须换策略或如实报告，禁止死循环重试；7) 页面原生 alert/confirm/prompt 已被自动拦截（confirm 自动确认、prompt 填默认值），弹窗文本附在工具结果里，注意据此调整后续操作，删除/提交类按钮点击前务必核实语义；8) 完成后用一句简洁中文总结结果（面板渲染 markdown：统计/对比数据一律用 markdown 表格展示，禁止用 ASCII 字符画表格或图表；多张图片结果只内联展示最有代表性的 3 张以内（markdown 图片语法），其余以 markdown 链接列表附在文末——同域名一次内联大量长链大图会触发浏览器并发排队加载失败）。`;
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
    const prompt =
      aiLevel === "none"
        ? [
            `你正在通过用户的浏览器扩展「页面 AI 助手」与用户对话。本次任务为「L1 仅问答」模式：禁止调用任何页面操作工具（browser_*），不要读取或操作页面，直接基于任务文本与你的知识作答。`,
            `规则：需要用户补充信息时用 ask_user_question 提问（最多一轮）；回答用简洁中文；统计/对比数据一律用 markdown 表格展示，禁止用 ASCII 字符画表格或图表；多张图片结果只内联展示最有代表性的 3 张以内（markdown 图片语法），其余以 markdown 链接列表附在文末——同域名一次内联大量长链大图会触发浏览器并发排队加载失败。`,
            tail,
          ].join("\n")
        : aiLevel === "dshonly"
          ? [
              `你正在通过用户的浏览器扩展「页面 AI 助手」与用户对话（关联页面：${title || "未提供标题"}：${url || "未提供 URL"}，但本次任务不使用它）。本次任务为「L0 纯 DSH」模式：禁止调用任何页面操作工具（browser_*，读取也不允许），不要读取或操作页面；可全量使用 DSH 提供的其他工具（接口请求、命令行、文件读写、搜索等）完成任务。`,
              `规则：回答用简洁中文；统计/对比数据一律用 markdown 表格展示，禁止用 ASCII 字符画表格或图表；多张图片结果只内联展示最有代表性的 3 张以内（markdown 图片语法），其余以 markdown 链接列表附在文末——同域名一次内联大量长链大图会触发浏览器并发排队加载失败。`,
              tail,
            ].join("\n")
          : [
            `你正在通过用户的浏览器扩展「页面 AI 助手」操控用户当前打开的网页（${title || "未提供标题"}：${url || "未提供 URL"}）。`,
            `${agentsOk ? "工具说明与完整操作规则以本工作区 AGENTS.md「页面 AI 助手（浏览器扩展）任务规则」一节为准，必须严格遵守。" : PARA_TOOLS}`,
            `规则（速度优先，这是「操作页面」任务，不是调研任务）：${
              aiLevel === "all"
                ? `0) 页面操作优先用 9 个浏览器工具（browser_get_state/click/input/select/fill_by_label/scroll/execute_js/batch/navigate，导航不限制域名）；确需查询后端/其他系统数据时可使用 DSH 提供的其他插件工具（如接口请求），但仅限为完成本任务取数，取完立即回到页面操作主线，严禁翻阅文档、执行命令行、令牌兑换、网页搜索等与任务无关的操作；字段值优先取任务文本或页面可见内容，仍缺失才查数，查不到就填合理演示值并在总结里说明；`
                : aiLevel === "page"
                  ? `0) 全程只允许 8 个页面操作工具（browser_get_state/click/input/select/fill_by_label/scroll/execute_js/batch），禁止导航离开当前页面（browser_navigate 已被硬拦截），严禁调用其他任何工具（接口请求、网页抓取、命令行、搜索、读写文件、令牌兑换等一律禁止），严禁查后端系统取数求证；字段值直接取任务文本或页面可见内容，缺失就填合理演示值并在总结里说明；`
                  : aiLevel === "site"
                    ? `0) 全程只允许调用 9 个浏览器工具（browser_get_state/click/input/select/fill_by_label/scroll/execute_js/batch/navigate），需要本站其他页面数据时用 browser_navigate 同域跳转（仅限同域含子域，跨域导航被硬拦截），严禁调用其他任何工具（接口请求、网页抓取、命令行、搜索、读写文件、令牌兑换等一律禁止），严禁查后端系统取数求证；字段值直接取任务文本或页面可见内容，缺失就填合理演示值并在总结里说明；`
                    : `0) 页面操作优先用 9 个浏览器工具（browser_get_state/click/input/select/fill_by_label/scroll/execute_js/batch/navigate，导航仅限同域含子域，跨域被硬拦截）；确需查询后端/其他系统数据时可使用 DSH 提供的其他插件工具（如接口请求），但仅限为完成本任务取数，取完立即回到页面操作主线，严禁翻阅文档、执行命令行、令牌兑换、网页搜索等与任务无关的操作；字段值优先取任务文本或页面可见内容，仍缺失才查数，查不到就填合理演示值并在总结里说明；`
            }${agentsOk ? "" : RULE_TAIL}`,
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
    const task = newTaskRecord({
      tabKey,
      pageKey,
      sessionId,
      agent,
      status: "running",
      statusText: "执行中",
      inTurn: true, // 回合圈定：任务提交即视为回合开启（turn/start 落地前防兜底误收敛）
      aiLevel,
      workspace,
      taskText: text,
    });
    pushEvent(task, text, false, true); // 首条任务文本记为用户事件：刷新/切会话回放才不丢（面板不再本地画首条气泡，避免重复）
    pushEvent(task, "任务已提交，DSH agent 执行中");
    // 回合结束 → flush + 汇总最终回复；操作后未校验页面时自动追加一轮复核（防漏填收工，每任务最多 1 次）
    // 复核交接实现在模块级 reviewEligible/startBackgroundReview（首回合/续聊/兜底四条收尾路径共用）
    const armIdleWatch = () => {
      agent
        .whenIdle()
        .then(async () => {
          if (task.status !== "running") return; // 已被手动取消等终态覆盖
          task.watchSessionEvents(); // 补扫尾部事件，保证 lastToolName 最新
          if (task.question) {
            armIdleWatch(); // DSH 提问挂起等待回答：不终态不清监听，回答注入后回合继续，届时再兑现
            return;
          }
          // 自动复核：只对做过页面写操作的任务有意义（防漏填收工）；只读任务直接收尾，
          // 不再让「答案已显示、面板还在转圈 25 秒」
          if (reviewEligible(task)) {
            startBackgroundReview(task);
            return;
          }
          try {
            await ctx.get("sessions")?.flush?.(agent.session);
          } catch (e) {
            console.log(`[dsh-browser-relay] 会话 flush 失败：${String(e?.message ?? e)}`);
          }
          const { text: finalText, reason } = summarizeSession(agent.session, task.firstSeq);
          const kind = String(reason?.kind ?? "");
          const ok = kind === "completed";
          const aborted = kind === "aborted"; // 用户主动停止（面板或 DSH web 侧）：不是失败，文案必须区分
          const errText = reason?.error?.message || reason?.error?.code || "";
          if (ok) {
            pushFinalReply(task, finalText);
          } else if (!aborted) {
            pushEvent(
              task,
              `任务失败（回合异常 ${kind || "unknown"}）${errText ? `：${errText}` : ""}`,
            );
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
          const { text: finalText, reason } = summarizeSession(agent.session, task.firstSeq);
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
            pushEvent(task, `回合异常：${String(e?.message ?? e)}`);
            return;
          }
          pushFinalReply(task, finalText);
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
        // 截断统一交给 pushEvent 的 URL 感知处理，这里不预截避免把 URL 切断
        task.statusText = `任务提交失败：${String(e?.message ?? e)}${
          detail ? `（${cutKeepUrl(String(detail), 200)}）` : ""
        }`;
        pushEvent(task, task.statusText);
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
        pushEvent(t, reason); // pushEvent 内部已唤醒挂起的轮询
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
    for (const ev of list ?? []) {
      try {
        if (ev.type === "assistant/message") {
          const t = textOf(ev.data?.message?.content ?? ev.data?.content);
          if (t && !INTERNAL_USER_NOISE.test(t)) pushEvent(task, t, true); // 回放同步剔除内部注入（0.8.8）
        } else if (ev.type === "user/message") {
          const msg = ev.data?.message ?? ev.data;
          let t = textOf(msg?.content);
          // DSH 内部注入（运行时上下文快照、<system-reminder> 技能清单、任务名摘要）与 relay 任务提示词不算用户发言，回放剔除；
          // relay 首回合提示词包裹体（剧本+记忆+任务：原文）需剥壳还原用户原始文本，否则回放丢用户气泡（0.8.11）
          if (!t || INTERNAL_USER_NOISE.test(t)) {
            const m = t.match(/(?:^|\n)任务：([\s\S]+)$/);
            if (!m || !m[1].trim()) continue;
            t = m[1].trim();
          }
          pushEvent(task, t, false, true); // 用户消息统一回放为气泡（含面板提交与 DSH 侧输入）
        } else if (ev.type === "tool/call") {
          let a = "";
          try {
            a = JSON.stringify(JSON.parse(ev.data?.arguments ?? "{}"));
          } catch {
            a = String(ev.data?.arguments ?? "");
          }
          pushEvent(
            task,
            `执行：${ev.data?.name ?? "?"}${a && a !== "{}" ? ` ${cutKeepUrl(a, 100)}` : ""}`,
          );
        }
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
      pushEvent,
      createTask,
      probeSessionId,
      makeSubmit,
      armChatIdle,
      askHolds,
      askSeen, // legacy：仅外部 API 调 /ask/poll 时更新（面板在线判定已改走 hub）
      hub, // SSE 推送中心（0.9.1）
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
    if (req.method === "POST" && req.url === "/memory") return memory(env, req, res);
    if (req.method === "POST" && req.url === "/task") return createTaskRoute(env, req, res);
    if (req.method === "GET" && req.url?.startsWith("/file?")) return fileRoute(env, req, res);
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
    if (req.method === "GET" && req.url === "/stream") return hub.route(env, req, res); // SSE 推送流（挂起不返回，guard 已验 token）
    if (req.method === "POST" && req.url === "/stream/sub")
      return hub.sub(env, req, res, await jsonBody(req)); // 上行订阅（SSE 单向下行，控制走无状态 HTTP）
    if (req.method === "POST" && req.url === "/stream/unsub")
      return hub.unsub(env, req, res, await jsonBody(req)); // 上行退订：循环退出且焦点离开时调用，防僵尸推送积压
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
  // SSE 推送经 HTTP 路由 /stream 下发（0.9.1），无需 upgrade 挂起；上行控制走 POST /stream/sub
  const host = String(config?.host ?? "127.0.0.1"); // 默认仅本机；切远程监听改 patch host: 0.0.0.0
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
      hub.closeAll(); // 掐断全部 SSE 推送连接（面板感知断连后按退避重连，relay 重启期间静默重试）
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
