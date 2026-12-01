// 单任务逐 tick 观测：每 700ms 打印原始 (status,statusText)，同时跑 90s
const BASE = "http://127.0.0.1:9916";
const TOKEN = "a65123b4685cc6c2143142a3a3b018338216efae415614a9";
const H = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const ts = () => new Date().toISOString().slice(11, 19);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const TAB = "obs-" + Date.now();
  const t = await (
    await fetch(BASE + "/task", {
      headers: H,
      method: "POST",
      body: JSON.stringify({
        text: "请直接只回复一句话：观测乙完成。不要操作页面，不要调用任何工具。",
        url: "http://127.0.0.1:9918/",
        title: "obs",
        pageKey: "obs",
        tabKey: TAB,
      }),
    })
  ).json();
  console.log(ts(), "taskId=" + t.taskId);
  let after = 0;
  const t0 = Date.now();
  while (Date.now() - t0 < 90000) {
    const r = await fetch(`${BASE}/task/${t.taskId}/poll?after=${after}&tab=${encodeURIComponent(TAB)}`, { headers: H });
    const d = r.ok ? await r.json().catch(() => ({})) : { http: r.status };
    for (const ev of d.events ?? []) {
      after = Math.max(after, ev.seq);
      console.log(ts(), `ev#${ev.seq}`, ev.md ? "[md]" : "", String(ev.text).slice(0, 40));
    }
    if (d.status) console.log(ts(), `POLL status=${d.status} chat=${d.chat} statusText="${d.statusText}"`);
    if (d.chat) break;
    await sleep(700);
  }
  console.log(ts(), "END");
})().catch((e) => {
  console.error("ERR", e.message);
  process.exit(1);
});
