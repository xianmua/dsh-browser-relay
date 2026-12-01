// 真实 relay 收敛时延实测：不开浏览器，直接走 API
// 阶段1 新任务 → 阶段2 同会话续聊 → 阶段3 history 重挂；每阶段测「最后 md 落地 → 状态翻对话中」的间隙
const BASE = "http://127.0.0.1:9916";
const TOKEN = "a65123b4685cc6c2143142a3a3b018338216efae415614a9";
const H = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function api(path, opts = {}) {
  const r = await fetch(BASE + path, { headers: H, ...opts });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${r.status} ${JSON.stringify(d).slice(0, 200)}`);
  return d;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function measureTurn(label, taskId, prevSeq) {
  const t0 = Date.now();
  let after = prevSeq;
  let lastMdAt = 0;
  let doneAt = 0;
  let lastEv = "";
  while (Date.now() - t0 < 150000) {
    const d = await api(`/task/${taskId}/poll?after=${after}&tab=e2e-probe`);
    for (const ev of d.events ?? []) {
      after = Math.max(after, ev.seq);
      lastEv = ev.md ? `[md] ${String(ev.text).slice(0, 40)}` : String(ev.text).slice(0, 60);
      log(`${label} ev#${ev.seq} ${lastEv}`);
      if (ev.md) lastMdAt = Date.now();
    }
    const idle = /对话中/.test(d.statusText ?? "");
    if (idle && !doneAt) {
      doneAt = Date.now();
      const gap = lastMdAt ? doneAt - lastMdAt : -1;
      log(`${label} ★ 收敛：status="${d.statusText}" 回复落地→收敛间隙=${gap}ms 全程=${doneAt - t0}ms`);
      return { gap, total: doneAt - t0, seq: after, status: d.statusText };
    }
    await sleep(500);
  }
  log(`${label} ✗ 150s 未收敛，最后事件：${lastEv}`);
  return { gap: -1, total: -1, seq: after, timeout: true };
}

(async () => {
  const R = {};
  // 阶段1：新任务
  const t = await api("/task", {
    method: "POST",
    body: JSON.stringify({
      text: "请直接只回复一句话：验证甲完成。不要操作页面，不要调用任何工具。",
      url: "http://127.0.0.1:9918/",
      title: "e2e-probe",
      pageKey: "e2e-probe",
      tabKey: "e2e-probe",
    }),
  });
  log("任务已创建 taskId=" + t.taskId + " session=" + t.sessionId);
  R.t1 = await measureTurn("T1", t.taskId, 0);
  // 阶段2：同会话续聊
  await api(`/task/${t.taskId}/message`, {
    method: "POST",
    body: JSON.stringify({ text: "请直接只回复一句话：验证乙完成。不要操作页面，不要调用任何工具。", tabKey: "e2e-probe" }),
  });
  log("续聊已提交");
  R.t2 = await measureTurn("T2", t.taskId, R.t1.seq);
  // 阶段3：history 重挂（模拟历史会话切回）
  const h = await api(`/task/${t.taskId}/history?sessionId=${encodeURIComponent(t.sessionId)}&tab=e2e-probe`);
  log(`history: taskId=${h.taskId} status=${h.status} 事件数=${h.events?.length}`);
  R.hist = { taskId: h.taskId, status: h.status, events: h.events?.length, chat: h.chat };
  // 阶段4：重挂后的会话再续聊（历史会话重新说话）
  await api(`/task/${h.taskId}/message`, {
    method: "POST",
    body: JSON.stringify({ text: "请直接只回复一句话：验证丙完成。不要操作页面，不要调用任何工具。", tabKey: "e2e-probe" }),
  });
  log("重挂后续聊已提交");
  R.t3 = await measureTurn("T3", h.taskId, h.seq ?? R.t2.seq);
  R.verdict = [R.t1, R.t2, R.t3].every((x) => !x.timeout && x.gap >= 0 && x.gap < 8000) ? "PASS" : "FAIL";
  console.log("VERDICT=" + R.verdict + " " + JSON.stringify({ t1: R.t1.gap, t2: R.t2.gap, t3: R.t3.gap, hist: R.hist }));
})().catch((e) => {
  console.error("PROBE-ERR", e.message);
  process.exit(1);
});
