// 会话登记簿路由单测：直接驱动 registryRoute（不依赖运行中的 relay）
import http from "node:http";
import { registryRoute } from "../lib/apis/tasks.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REG = path.join(os.homedir(), ".dsh", "browser-relay", "session-registry.json");
try { fs.unlinkSync(REG); } catch {}

const env = { token: "testtok" };
const server = http.createServer((req, res) => registryRoute(env, req, res));
await new Promise((r) => server.listen(9919, "127.0.0.1", r));

const lines = [];
const ok = (name, cond) => lines.push(`${cond ? "PASS" : "FAIL"} ${name}`);
const H = { authorization: "Bearer testtok", "content-type": "application/json" };
const j = (body) =>
  fetch("http://127.0.0.1:9919/sessions-registry", {
    method: "POST",
    headers: H,
    body: JSON.stringify(body),
  }).then((r) => r.json());
const get = () =>
  fetch("http://127.0.0.1:9919/sessions-registry", { headers: { authorization: "Bearer testtok" } }).then((r) => r.json());

// 1. 空表
let d = await get();
ok("初始为空", d.ok && d.sessions.length === 0);

// 2. 写入两条
d = await j({ sessions: [{ sessionId: "a", title: "会话A", ts: 100 }, { sessionId: "b", title: "会话B", ts: 200 }], dels: [] });
ok("写入两条", d.sessions.length === 2);

// 3. 旧时间戳不覆盖 + 新增 + 删除
d = await j({ sessions: [{ sessionId: "a", title: "旧覆盖尝试", ts: 50 }, { sessionId: "c", title: "会话C", ts: 300 }], dels: ["b"] });
ok("旧 ts 不覆盖(a 仍为会话A)", d.sessions.find((s) => s.sessionId === "a")?.title === "会话A");
ok("新增 c", !!d.sessions.find((s) => s.sessionId === "c"));
ok("dels 删除 b", !d.sessions.find((s) => s.sessionId === "b"));

// 4. 新时间戳覆盖
d = await j({ sessions: [{ sessionId: "a", title: "会话A新", ts: 500 }], dels: [] });
ok("新 ts 覆盖", d.sessions.find((s) => s.sessionId === "a")?.title === "会话A新");

// 5. 持久化：重启模拟（重新读文件）
const disk = JSON.parse(fs.readFileSync(REG, "utf8"));
ok("落盘与接口一致", disk.length === d.sessions.length && disk.length === 2);

// 6. 鉴权：错误 Bearer 拒绝
const bad = await fetch("http://127.0.0.1:9919/sessions-registry", { headers: { authorization: "Bearer wrong" } });
ok("错误 token 被拒 401", bad.status === 401);

// 7. 鉴权：无 Bearer 拒绝
const noTok = await fetch("http://127.0.0.1:9919/sessions-registry");
ok("无 token 被拒 401", noTok.status === 401);

server.close();
console.log(lines.join("\n"));
