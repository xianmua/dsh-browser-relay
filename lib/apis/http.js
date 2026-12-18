// HTTP 基础工具：CORS、JSON 读写、token 鉴权（各端点共用）

// CORS 通用头（不含 allow-origin）：allow-origin 由 server 入口按请求统一回显（见 index.js createServer），
// 各端点 writeHead 时与此常量合并，均不写死 origin
export const CORS_HEADERS = {
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, x-relay-token",
  // HTTPS 公网页面 → http://127.0.0.1 属 public→loopback 降级，Chrome PNA 预检要求此头，缺失则静默拦截脚本加载
  "access-control-allow-private-network": "true",
};

export function json(res, status, obj) {
  // no-store（0.10.29）：GET 长轮询响应无缓存头时浏览器会启发式缓存（实测 poll?after=N 同 URL 命中
  // disk cache），旧快照里未结算的 command 被反复投递 → result 410 → poll 缓存 → 410 死循环（150ms/拍）
  res.writeHead(status, { ...CORS_HEADERS, "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(obj));
}

// 读 JSON 请求体，坏体按空对象处理
export async function jsonBody(req) {
  try {
    return JSON.parse(Buffer.concat(await req.toArray()).toString("utf8")) ?? {};
  } catch {
    return {};
  }
}

// relay token 鉴权（防本机网页 drive-by）
// 显式凭据优先：x-relay-token 头或非空 query token 存在时，必须与口令一致——
// 反向代理（如方式二/三的 proxy_set_header Authorization）会把 Authorization 改写为正确口令，
// 若只认 Authorization，客户端传错误 token 也会被放行；面板随请求附带 x-relay-token，
// 代理不改写该头，错误 token 由此被拒。显式凭据缺失时回退 Authorization（兼容旧面板与纯代理鉴权）。
export function authorized(req, token) {
  const want = String(token ?? "");
  if (!want) return false;
  const headers = req.headers ?? {};
  const explicitHdr = headers["x-relay-token"];
  if (explicitHdr !== undefined) return String(explicitHdr) === want;
  const qToken = new URL(req.url ?? "/", "http://localhost").searchParams.get("token") ?? "";
  if (qToken) return qToken === want;
  return String(headers.authorization ?? "") === `Bearer ${want}`;
}
export function guard(req, res, token) {
  if (authorized(req, token)) return true;
  json(res, 401, { error: { message: "invalid api key（需 relay token）" } });
  return false;
}
