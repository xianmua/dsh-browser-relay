// MCP streamable-http 网关（0.9.12）：把 browser_* 桥暴露为标准 MCP server，任何 MCP 客户端可接入。
// 手写最小 JSON-RPC 层（零依赖）：仅实现 initialize / notifications/* / ping / tools/list / tools/call，
// 响应为纯 JSON（2025-06-18 spec 允许请求级 application/json；无 server 主动推送需求，不需 SSE 流）。
// protocolVersion 回显客户端请求值：兼容任意 SDK 版本，不做版本协商拒绝。
// 鉴权与全部端点同一条 guard 通路（Bearer token；DSH 经 mcp-client 的 headers 配置注入，不落 query 防访问日志泄露）。
// 会话↔任务映射：initialize 只建 McpSession（内存态），首次 browser_attach 才建轻量任务绑定标签页——
// 空连不占 tabKey；30 分钟无调用回收（settle 挂起命令 + 删任务）。

import { randomUUID } from "node:crypto";
import { CORS_HEADERS, guard, json, jsonBody } from "./http.js";

const SESSION_IDLE_MS = 30 * 60 * 1000; // MCP 会话空闲回收：30 分钟无 tools/call
const TAB_TTL_MS = 60 * 1000; // 标签页注册表有效期：面板每 30s 心跳上报，60s 没心跳视为已关闭
const SWEEP_MS = 60 * 1000;

// MCP 专属会话管理工具（不进 DSH 原生注册，任何模式下都在 MCP 工具清单里）
const MCP_MANAGE_TOOLS = [
  {
    name: "browser_list_tabs",
    description:
      "列出浏览器中已接入「页面 AI 助手」的标签页（含 tabKey、URL、标题）。browser_attach 前先调用它获取 tabKey 或确认 URL 匹配串。",
    parameters: {
      type: "object",
      properties: {
        urlMatch: { type: "string", description: "可选：URL 子串过滤（大小写不敏感）" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "browser_attach",
    description:
      "绑定一个标签页作为后续 browser_* 操作的目标（按 tabKey 精确绑定，或按 URL 子串匹配唯一标签页）。绑定成功后该页会显示任务进度，需用户确认的高危操作会在页面上弹确认栏。先 attach 再操作。",
    parameters: {
      type: "object",
      properties: {
        tabKey: { type: "string", description: "browser_list_tabs 返回的 tabKey（优先用这个）" },
        urlMatch: { type: "string", description: "URL 子串匹配（匹配到多个或零个标签页都会报错）" },
      },
      additionalProperties: false,
    },
  },
];

// 默认放出的安全工具（execute_js/batch/navigate 属高风险，需 mcp.tools:"all" 才暴露）
const SAFE_TOOLS = new Set([
  "browser_get_state",
  "browser_click",
  "browser_input",
  "browser_select",
  "browser_scroll",
  "browser_fill_by_label",
]);

export class McpGateway {
  constructor({ version, tasks, pushEvent, hub }) {
    this.version = version;
    this.tasks = tasks; // relay 任务表（apply 闭包同一引用）
    this.pushEvent = pushEvent;
    this.hub = hub; // task-offer 推送用
    this.sessions = new Map(); // sessionId -> { id, taskId, lastCallAt }
    this.tabs = new Map(); // tabKey -> { tabKey, url, title, lastSeen }
    this.sweep = setInterval(() => this.sweepIdle(), SWEEP_MS);
    this.sweep.unref?.(); // 测试进程可自然退出
  }

  // ---------- 标签页注册表 ----------
  announce(env, req, res, body) {
    if (!guard(req, res, env.token)) return;
    // 未开启 MCP 时回 204 静默确认(0.9.14)：面板心跳是无条件周期上报，404 会在浏览器控制台刷红；
    // 204 语义=「已收到，功能未启用」，面板不读响应体；MCP 客户端显式调 /mcp 时仍以 404 提示未开启
    if (!env.mcpEnabled) {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }
    const tabKey = String(body?.tabKey ?? "").trim();
    if (!tabKey) return json(res, 400, { error: { message: "tabKey 不能为空" } });
    this.tabs.set(tabKey, {
      tabKey,
      url: String(body?.url ?? ""),
      title: String(body?.title ?? "").slice(0, 120),
      lastSeen: Date.now(),
    });
    json(res, 200, { ok: true });
  }

  // ---------- JSON-RPC 路由 ----------
  async route(env, req, res) {
    if (!guard(req, res, env.token)) return;
    if (!env.mcpEnabled) return json(res, 404, { error: { message: "MCP 模式未开启" } });
    if (req.method === "GET")
      return json(res, 405, { error: { message: "本 server 不提供 SSE 流（纯 JSON 请求级响应）" } });
    if (req.method === "DELETE") {
      const sid = String(req.headers["mcp-session-id"] ?? "");
      this.closeSession(sid, "MCP 会话已由客户端关闭");
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }
    const msg = await jsonBody(req);
    const method = String(msg?.method ?? "");
    const id = msg?.id ?? null;
    // 通知（无 id）：202 空响应
    if (id == null) {
      res.writeHead(202, CORS_HEADERS);
      res.end();
      return;
    }
    if (method === "initialize") {
      const clientVer = String(msg.params?.protocolVersion ?? "");
      const sid = randomUUID();
      this.sessions.set(sid, { id: sid, taskId: null, lastCallAt: Date.now() });
      res.writeHead(200, {
        ...CORS_HEADERS,
        "content-type": "application/json",
        "mcp-session-id": sid,
      });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: clientVer || "2025-06-18",
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "dsh-browser-relay", version: this.version },
          },
        }),
      );
      return;
    }
    // initialize 之后的所有请求必须带有效会话
    const session = this.sessions.get(String(req.headers["mcp-session-id"] ?? ""));
    if (!session) return json(res, 404, { error: { message: "MCP 会话不存在或已回收，请重新 initialize" } });
    session.lastCallAt = Date.now();
    if (method === "ping") return this.rpc(res, id, {});
    if (method === "tools/list") return this.rpc(res, id, { tools: this.toolList(env) });
    if (method === "tools/call") {
      try {
        return this.rpc(res, id, await this.callTool(env, session, msg.params ?? {}));
      } catch (e) {
        return this.rpcErr(res, id, -32603, String(e?.message ?? e));
      }
    }
    return this.rpcErr(res, id, -32601, `方法不支持：${method}`);
  }

  rpc(res, id, result) {
    json(res, 200, { jsonrpc: "2.0", id, result });
  }
  rpcErr(res, id, code, message) {
    json(res, 200, { jsonrpc: "2.0", id, error: { code, message } });
  }

  toolList(env) {
    const bridge = (env.bridgeTools ?? []).filter(
      (t) => env.mcpTools === "all" || SAFE_TOOLS.has(t.name),
    );
    return [...bridge, ...MCP_MANAGE_TOOLS].map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.parameters,
    }));
  }

  async callTool(env, session, params) {
    const name = String(params?.name ?? "");
    const args = params?.arguments ?? {};
    if (name === "browser_list_tabs") {
      const now = Date.now();
      for (const [k, v] of this.tabs) if (now - v.lastSeen > TAB_TTL_MS) this.tabs.delete(k);
      const match = String(args?.urlMatch ?? "").toLowerCase();
      const list = [...this.tabs.values()].filter(
        (t) => !match || t.url.toLowerCase().includes(match),
      );
      const text = list.length
        ? list.map((t) => `- tabKey=${t.tabKey}  ${t.title || "无标题"}  ${t.url}`).join("\n")
        : match
          ? "没有匹配的标签页（只统计打开着「页面 AI 助手」面板的页面，60s 内有心跳的才有效）"
          : "暂无已接入的标签页（浏览器里需要有页面加载着面板脚本）";
      return { content: [{ type: "text", text }], isError: false };
    }
    if (name === "browser_attach") {
      const fail = (text) => ({ content: [{ type: "text", text }], isError: true });
      const tabKey = String(args?.tabKey ?? "").trim();
      const match = String(args?.urlMatch ?? "").trim().toLowerCase();
      let tab = tabKey ? this.tabs.get(tabKey) : null;
      if (!tab && match) {
        const hits = [...this.tabs.values()].filter((t) => t.url.toLowerCase().includes(match));
        if (hits.length !== 1)
          return fail(
            hits.length
              ? `URL 匹配到 ${hits.length} 个标签页，请用 tabKey 精确指定`
              : "没有匹配的标签页，请先 browser_list_tabs 查看",
          );
        tab = hits[0];
      }
      if (!tab) return fail("未指定 tabKey 或 urlMatch，无法绑定标签页");
      for (const t of env.tasks.values())
        if (t.tabKey === tab.tabKey && t.status === "running")
          return fail(`该标签页已有进行中的任务（#${t.id}），请等它结束再接入`);
      const task = env.createMcpTask({ tabKey: tab.tabKey, url: tab.url, title: tab.title });
      session.taskId = task.id;
      env.pushEvent(task, `MCP 客户端已接入本页（工具调用会显示进度）`);
      env.hub.offer(task); // 通知本页面板跟随执行（认领命令、显示确认栏）
      return {
        content: [
          { type: "text", text: `已绑定标签页（任务 #${task.id}）：${tab.title || tab.url}。后续 browser_* 调用都将作用于本页。` },
        ],
        isError: false,
      };
    }
    // 桥接工具：路由到会话绑定的轻量任务
    const def = (env.bridgeTools ?? []).find((t) => t.name === name);
    if (!def) throw new Error(
      env.mcpTools === "all" ? `未知工具：${name}` : `未知工具或未开放（高风险工具需 mcp.tools:"all"）：${name}`,
    );
    // 清单过滤不够——客户端可绕过 tools/list 直接 tools/call，这里强制二次校验
    if (env.mcpTools !== "all" && !SAFE_TOOLS.has(name))
      return {
        content: [{ type: "text", text: `工具未开放：${name}（高风险工具需 mcp.tools:"all"）` }],
        isError: true,
      };
    const task = env.tasks.get(session.taskId);
    if (!task || task.status !== "running")
      return {
        content: [
          {
            type: "text",
            text: "尚未绑定标签页或任务已结束：请先调用 browser_list_tabs + browser_attach",
          },
        ],
        isError: true,
      };
    const result = await env.dispatchCommand(task, def.name, args ?? {}, {
      signal: AbortSignal.timeout(def.timeoutMs ?? 120000),
    });
    const ok = !!result?.ok;
    env.pushEvent(task, `${def.name} ${ok ? "完成" : `失败：${String(result?.message ?? "").slice(0, 120)}`}`);
    return {
      content: [{ type: "text", text: ok ? String(result?.message ?? "") : `Error: ${result?.message ?? "未知错误"}` }],
      isError: !ok,
    };
  }

  // DELETE /mcp 与空闲回收共用：settle 挂起命令 + 摘除任务记录
  closeSession(sessionId, reason) {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    const task = this.tasks.get(session.taskId);
    if (!task) return;
    this.tasks.delete(task.id);
    for (const c of task.pending.splice(0)) c.settle({ ok: false, message: reason });
    task.status = "error";
    task.statusText = reason;
    this.pushEvent(task, reason, false, false, "notice"); // 面板（若正跟随）由此收到终态
  }

  sweepIdle() {
    const now = Date.now();
    for (const [k, v] of this.tabs) if (now - v.lastSeen > TAB_TTL_MS) this.tabs.delete(k);
    for (const [sid, s] of this.sessions) {
      if (now - s.lastCallAt <= SESSION_IDLE_MS) continue;
      const task = this.tasks.get(s.taskId);
      if (task?.pending.length) continue; // 命令执行中不回收
      this.closeSession(sid, "MCP 会话空闲超时已回收");
    }
  }
}
