// 孤儿托管域端点：DSH 自发会话（未绑定面板任务）的提问/审批，面板在线时经面板作答
// 托管池与在线标记（askHolds、askPollers、wakeAskPoll、armAskOffline、cancelAskOffline）经 env 注入

import { guard, json, jsonBody } from "./http.js";

const POLL_WAIT_MS = 25000; // 长轮询挂起上限（与任务 poll 同拍）

// GET /ask/poll：面板在线心跳 + 孤儿卡长轮询。sq/sa = 面板已显示（认领）的孤儿提问/审批卡 callId：
// 池内快照与认领一致则挂起等唤醒（≤25s），有变化（新卡落地/旧卡收敛）才立即返回，防常驻面板热轮询
export async function askPollRoute(env, req, res) {
  if (!guard(req, res, env.token)) return;
  const u = new URL(req.url, "http://localhost");
  const sq = String(u.searchParams.get("sq") ?? "");
  const sa = String(u.searchParams.get("sa") ?? "");
  const oldest = (kind) => {
    for (const h of env.askHolds.values())
      if (h.kind === kind) return { ...h.data, sessionId: h.sessionId };
    return null;
  };
  const respond = () => json(res, 200, { question: oldest("question"), approval: oldest("approval") });
  if ((oldest("question")?.callId ?? "") !== sq || (oldest("approval")?.callId ?? "") !== sa) {
    respond();
    return;
  }
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    env.askPollers.delete(wake);
    if (!env.askPollers.size) env.armAskOffline(); // 最后一个连接离开：宽限期后仍无重连则放行孤儿卡
    try {
      respond(); // 唤醒/超时兜底返回当前快照
    } catch {
      /* 客户端已断开 */
    }
  };
  const wake = finish; // 新卡落地/收敛经 wakeAskPoll 唤醒全部挂起连接
  env.askPollers.add(wake);
  env.cancelAskOffline(); // 连接建立 = 面板在线，撤销离线放行
  const timer = setTimeout(finish, POLL_WAIT_MS);
  res.on("close", () => finish()); // 客户端断开即时下线（finish 幂等，正常应答后的 close 是空操作）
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
  h.resolve({ answers }); // resolve 内部负责出池 + 唤醒 poll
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
