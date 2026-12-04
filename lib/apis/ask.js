// 孤儿托管域端点：DSH 自发会话（未绑定面板任务）的提问/审批，面板在线时经面板作答
// 托管池与心跳（askHolds、askSeen）经 env 注入

import { guard, json, jsonBody } from "./http.js";

// GET /ask/poll：面板在线心跳 + 孤儿卡快照。0.8.19 起改短轮询：立即返回当前快照、不挂起连接。
// 此前是 25s 长轮询，常驻挂死浏览器一条同域连接（HTTP/1.1 每域仅 6 条），面板脚本与业务页
// 同域部署（业务后端代理转发）时会挤占业务请求的连接配额，表现为进页面要等长轮询超时才轮到
export async function askPollRoute(env, req, res) {
  if (!guard(req, res, env.token)) return;
  env.askSeen.t = Date.now(); // 心跳：短轮询在线判定依据（超过 ASK_ONLINE_MS 无心跳即面板离线）
  const oldest = (kind) => {
    for (const h of env.askHolds.values())
      if (h.kind === kind) return { ...h.data, sessionId: h.sessionId };
    return null;
  };
  json(res, 200, { question: oldest("question"), approval: oldest("approval") });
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
