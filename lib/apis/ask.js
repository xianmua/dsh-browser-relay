// 孤儿托管域端点：DSH 自发会话（未绑定面板任务）的提问/审批，面板在线时经面板作答
// 托管池与心跳（askHolds、askSeen）经 env 注入

import { guard, json, jsonBody } from "./http.js";

// GET /ask/poll：面板在线心跳 + 孤儿卡快照。0.9.22 起恢复挂起式（仿 /task/:id/poll 的 waiter/唤醒模式）：
// 有可展示的孤儿卡立即返回；没有则挂起等唤醒（新卡入池/出池撤卡/审批回灌均唤醒），最长 25s 空手返回。
// 为什么挂起：网关缓冲 SSE 部署下面板走长轮询兜底，0.9.21 的 3s 短轮询每分钟约 20 条请求刷爆网络面板；
// 挂起后稳态仅 1 条 pending，有卡毫秒级返回。0.8.19 曾因「同域部署常驻挂死一条连接挤占 HTTP/1.1 每域
// 6 条配额」改短轮询——现任务快照兜底（/task/:id/poll）已同样挂起，边际只多这一条，且该模式属兜底/显式
// 钉死（data-transport="poll"）知情启用，权衡可接受
const ASK_POLL_WAIT_MS = 25_000; // 挂起上限：与任务快照长轮询 POLL_WAIT_MS 一致
const askPollWaiters = []; // 挂起中的 /ask/poll 完成回调；ask 状态任何变化即全部唤醒重取快照

// 唤醒所有挂起中的 ask 轮询：孤儿卡入池/出池（index.js holdForPanel 的两处 broadcastAsks）时调用
export function wakeAskPolls() {
  for (const w of askPollWaiters.splice(0)) w();
}

export async function askPollRoute(env, req, res) {
  if (!guard(req, res, env.token)) return;
  env.askSeen.t = Date.now(); // 心跳：面板在线判定依据（超过 ASK_ONLINE_MS 无心跳即面板离线）
  const oldest = (kind) => {
    for (const h of env.askHolds.values())
      if (h.kind === kind) return { ...h.data, sessionId: h.sessionId };
    return null;
  };
  const respond = () => {
    json(res, 200, { question: oldest("question"), approval: oldest("approval") });
  };
  // 有可展示的孤儿卡（提问或审批）：立即返回，不挂起
  if (oldest("question") || oldest("approval")) {
    respond();
    return;
  }
  // 无卡：挂起等唤醒。挂起期间 askSeen.t 必须保活——index.js 的离线扫描（ensureAskSweep 每 2s）靠它判定
  // 面板在线，若挂起期间心跳停走，挂满 ASK_ONLINE_MS 后提问卡/审批卡会被误判离线放走官方 UI；
  // 面板侧挂起循环成功即重发、无需另发心跳，故由 relay 每秒 tick 自行续命
  let done = false;
  const seen = setInterval(() => {
    env.askSeen.t = Date.now();
  }, 1000);
  const finish = () => {
    if (done) return;
    done = true;
    clearInterval(seen);
    const i = askPollWaiters.indexOf(finish);
    if (i >= 0) askPollWaiters.splice(i, 1);
    env.askSeen.t = Date.now(); // 唤醒/超时瞬间续一拍，覆盖下一发请求建立前的空窗
    try {
      respond(); // 超时空手返回 {question:null, approval:null}，形状与有卡时一致（兼容 0.9.21 短轮询消费方）
    } catch {
      /* 客户端已断开 */
    }
  };
  askPollWaiters.push(finish);
  const timer = setTimeout(finish, ASK_POLL_WAIT_MS);
}

// POST /ask/answer：回答孤儿提问；收敛语义与 tasks.answerRoute 的 openResolve 分支一致（{answers} 递回挂起中的应答器）
export async function askAnswerRoute(env, req, res) {
  if (!guard(req, res, env.token)) return;
  const p = await jsonBody(req);
  const callId = String(p?.callId ?? "");
  const answers = Array.isArray(p?.answers) ? p.answers : [];
  if (!callId || !answers.length)
    return json(res, 400, { error: { message: "callId 与 answers 均不能为空" } });
  const h = env.askHolds.get(callId);
  if (!h || h.kind !== "question")
    return json(res, 409, { error: { message: "没有待答问题或 callId 已过期" } });
  h.resolve({ answers }); // resolve 内部负责出池；面板下一拍取到空快照即收卡
  json(res, 200, { ok: true });
}

// POST /ask/approval：审批孤儿越权请求；outcome 取值与 tasks.approvalRoute 一致
export async function askApprovalRoute(env, req, res) {
  if (!guard(req, res, env.token)) return;
  const p = await jsonBody(req);
  const outcome = String(p?.outcome ?? "");
  if (outcome !== "allowed-once" && outcome !== "rejected")
    return json(res, 400, { error: { message: "outcome 必须是 allowed-once 或 rejected" } });
  const h = env.askHolds.get(String(p?.callId ?? ""));
  if (!h || h.kind !== "approval")
    return json(res, 409, { error: { message: "没有待审批请求（可能已超时或被中止）" } });
  h.resolve(outcome); // 收敛托管瀑布（holdForPanel 的 done 负责出池撤卡唤醒）
  json(res, 200, { ok: true });
}
