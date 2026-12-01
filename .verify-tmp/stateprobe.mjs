// 细粒度状态机观测：新建任务首轮，每 tick 记录 (status, chat, statusText) 变化与事件
const BASE = "http://127.0.0.1:9916";
const TOKEN = "a65123b4685cc6c2143142a3a3b018338216efae415614a9";
const H = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const ts = () => new Date().toISOString().slice(11, 19);
const log = (...a) => console.log(ts(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TAB = "state-probe-" + Date.now();

(async () => {
  const t = await (
    await fetch(BASE + "/task", {
      headers: H,
      method: "POST",
      body: JSON.stringify({
        text: "请直接只回复一句话：观测完成。不要操作页面，不要调用任何工具。",
        url: "http://127.0.0.1:9918/",
        title: "state-probe",
        pageKey: "state-probe",
        tabKey: TAB,
      }),
    })
  ).json();
  log("taskId=" + t.taskId);
  let after = 0;
  let prev = "";
  const t0 = Date.now();
  let mdAt = 0;
  let convergedAt = 0;
  while (Date.now() - t0 < 90000) {
    const r = await fetch(`${BASE}/task/${t.taskId}/poll?after=${after}&tab=${encodeURIComponent(TAB)}`, { headers: H });
    if (!r.ok) {
      log("poll HTTP", r.status);
      await sleep(1000);
      continue;
    }
    const d = await r.json();
    for (const ev of d.events ?? []) {
      after = Math.max(after, ev.seq);
      log(`ev#${ev.seq} ${ev.md ? "[md] " : ""}${String(ev.text).slice(0, 50)}`);
      if (ev.md && !mdAt) mdAt = Date.now();
    }
    const cur = `${d.status}|${d.chat}|${d.statusText}`;
    if (cur !== prev) {
      prev = cur;
      log(`STATE → ${cur}${mdAt ? ` (md后 ${(Date.now() - mdAt)}ms)` : ""}`);
      if (/对话中/.test(d.statusText ?? "") && !convergedAt) convergedAt = Date.now();
    }
    if (convergedAt) {
      // 收敛后再观察 12s：是否有东西把它拉回执行中（DSH 自动后续动作）
      if (Date.now() - convergedAt > 12000) break;
    }
    await sleep(400);
  }
  log(`结果：md→收敛=${convergedAt && mdAt ? convergedAt - mdAt + "ms" : "未收敛"}`);
})().catch((e) => {
  console.error("ERR", e.message);
  process.exit(1);
});
