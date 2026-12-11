// 零依赖 SSE 推送中心（0.9.1）：面板全部轮询改为单条 SSE 连接多路复用下发。
// 0.9.0 曾用 WebSocket，但业务代理链（方式二）普遍剥 Upgrade 头致握手 404；SSE 是普通 HTTP 流式响应，
// 与现有 API 走完全相同的代理路径，零代理配置兼容（relay 发 X-Accel-Buffering: no 防 nginx 缓冲）。
// 下行：GET /stream（SSE 帧）。上行控制（订阅）：POST /stream/sub（无状态 HTTP，凭 ready 下发的 clientId 关联到本连接）。
// 消息语义与 0.9.0 WS 版完全一致（ready/snapshot/asks），断点续传、连接即重放不变。

import { randomUUID } from "node:crypto";
import { CORS_HEADERS, guard, json } from "./http.js";

const MAX_CLIENTS = 16; // 同 token 并发推送连接上限（多标签页各一条，防滥用）
const HEARTBEAT_MS = 15_000; // SSE 注释行心跳：既是保活也是死链探测（写失败即清理）

// 单连接封装：一个 SSE 响应流
class SseConn {
  constructor(res, hub) {
    this.id = randomUUID();
    this.hub = hub;
    this.res = res;
    this.closed = false;
    this.subs = new Map(); // taskId -> lastSentSeq（断点：广播只补发增量）
    res.writeHead(200, {
      ...CORS_HEADERS, // CORS 通用头（allow-origin 由 server 入口按请求回显，跨源页面的面板靠此读流；0.9.1 曾漏带致 ERR_FAILED 200）
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no", // nginx 见此头即关代理缓冲，SSE 实时透传，代理层零配置
    });
    res.on("close", () => this.kill()); // 浏览器/代理任一侧断开都会触发
    this.heartbeat = setInterval(() => {
      if (this.closed) return;
      try {
        res.write(": ping\n\n"); // SSE 注释行：客户端自动忽略，仅保活 + 探测死链
      } catch {
        this.kill();
      }
    }, HEARTBEAT_MS);
    this.send({ type: "ready", clientId: this.id, version: hub.version, mcpEnabled: hub.mcpEnabled === true });
    this.send(hub.asksSnapshot()); // 连接即重放：未决孤儿卡立即下发（对齐 DSH pendingRemoteEvents 语义）
  }
  send(obj) {
    if (this.closed) return;
    try {
      this.res.write(`event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`);
    } catch {
      this.kill();
    }
  }
  // 订阅：立即补发 after 之后全量快照（断点续传），随后广播只发增量
  subscribe(task) {
    const after = Number(this.pendingAfter) || 0;
    this.subs.set(task.id, task.seq); // 断点直接推进到当前 seq：响应已补发全量，后续广播只发增量（重发重叠会致面板重复渲染）
    this.send(this.hub.taskSnapshotMsg(task, after));
    this.send(this.hub.asksSnapshot());
  }
  kill() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat);
    this.hub.remove(this);
    try {
      this.res.end();
    } catch {
      /* 忽略 */
    }
  }
}

export class StreamHub {
  constructor({ version, mcpEnabled, getTask, buildSnapshot, buildAsks }) {
    this.version = version;
    this.mcpEnabled = mcpEnabled === true; // 面板凭此决定是否发 tabs/announce 心跳（MCP 关闭时归零请求）
    this.getTask = getTask; // (taskId) => task | null
    this.buildSnapshot = buildSnapshot; // (task, after) => 快照体（与 pollRoute respond 同形状）
    this.buildAsks = buildAsks; // () => { question, approval }（与 askPollRoute 同形状）
    this.conns = new Map(); // clientId -> SseConn
    this.lastClientLostAt = 0; // 最近一次从「有连接」变「零连接」的时刻（在线判定宽限）
  }
  // GET /stream：鉴权与其他路由同一条 guard 通路（token 头；代理模式凭据由代理注入），这里只管建流
  route(env, req, res) {
    if (!guard(req, res, env.token)) return;
    if (this.conns.size >= MAX_CLIENTS) {
      json(res, 429, { error: { message: "推送连接数已达上限（16）" } });
      return;
    }
    const conn = new SseConn(res, this);
    this.conns.set(conn.id, conn);
  }
  // POST /stream/sub：{clientId, taskId, after} —— 上行订阅（SSE 单向下行，控制走无状态 HTTP）
  sub(env, req, res, body) {
    if (!guard(req, res, env.token)) return;
    const conn = this.conns.get(String(body?.clientId ?? ""));
    if (!conn || conn.closed) {
      json(res, 404, {
        error: { message: "推送连接不存在（可能已断开，等待重连后自动续订）" },
      });
      return;
    }
    conn.pendingAfter = Number(body?.after) || 0;
    const task = this.getTask(Number(body?.taskId));
    if (task) {
      conn.subscribe(task); // 快照经该连接的 SSE 流下发（非本次 POST 响应）
    } else {
      conn.send(conn.hub.asksSnapshot()); // 幽灵任务：仍回一拍孤儿卡快照，保语义一致
    }
    json(res, 200, { ok: true });
  }
  // POST /stream/unsub：{clientId, taskId} —— 退订（面板循环退出且焦点已离开该任务时调用，防僵尸订阅推送积压）
  unsub(env, req, res, body) {
    if (!guard(req, res, env.token)) return;
    const conn = this.conns.get(String(body?.clientId ?? ""));
    conn?.subs.delete(Number(body?.taskId));
    json(res, 200, { ok: true }); // 连接不存在（已断开）也视为成功：退订语义幂等
  }
  add(conn) {
    this.conns.set(conn.id, conn);
  }
  remove(conn) {
    if (this.conns.delete(conn.id) && this.conns.size === 0)
      this.lastClientLostAt = Date.now();
  }
  // 面板在线判定：存在推送连接，或断开 ≤5s 宽限（容页面刷新竞态）
  online() {
    if (this.conns.size > 0) return true;
    return Date.now() - this.lastClientLostAt < 5_000;
  }
  taskSnapshotMsg(task, after) {
    return { type: "snapshot", ...this.buildSnapshot(task, after) };
  }
  // 有变化的任务推给订阅者：按各自 lastSentSeq 补增量，送达后推进断点
  broadcastTask(task) {
    for (const c of this.conns.values()) {
      if (!c.subs.has(task.id)) continue;
      const after = c.subs.get(task.id);
      c.send(this.taskSnapshotMsg(task, after));
      c.subs.set(task.id, task.seq);
    }
  }
  asksSnapshot() {
    return { type: "asks", ...this.buildAsks() };
  }
  broadcastAsks() {
    const msg = this.asksSnapshot();
    for (const c of this.conns.values()) c.send(msg);
  }
  // MCP 任务邀请（0.9.12）：browser_attach 建轻量任务后广播 task-offer，
  // 各页面板自行比对 tabKey——本页且空闲才跟随（认领语义与 poll 一致，多页只抢到一个）
  offer(task) {
    const msg = {
      type: "task-offer",
      taskId: task.id,
      tabKey: task.tabKey,
      title: task.taskText,
    };
    for (const c of this.conns.values()) c.send(msg);
  }
  closeAll() {
    for (const c of [...this.conns.values()]) c.kill();
    this.conns.clear();
  }
}
