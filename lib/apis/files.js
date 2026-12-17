// 静态文件兜底端点：GET /file?taskId=N&p=<路径>&token=…
// 模型回复内联的本地图片（相对或工作区内绝对路径，DSH web 两者都能渲染，本端点对齐），
// 面板 img 无法带 Bearer 头，鉴权走 query token（与 relay token 同值）。
// 相对路径必须落在任务工作区内（防路径穿越）；绝对路径自带完整定位，不按工作区限制可读范围（对齐 DSH 原生 /api/file），
  // token 门禁 + 扩展名白名单 + 禁 ..，
// 任务无工作区（面板未配置/重挂历史）时也放行，否则生成图必现面板「图片加载失败」。

import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { CORS_HEADERS, guard, json } from "./http.js";

const MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  // 文档类（0.10.11）：模型回答里的产物链接（[demo.pptx](<C:\...>)）点开经 /file 下载。
  // 仍不放源码/配置/数据类扩展（.js/.ts/.json/.env/.yml/…），脱敏边界不松
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".ppt": "application/vnd.ms-powerpoint",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".doc": "application/msword",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xls": "application/vnd.ms-excel",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".csv": "text/csv",
  ".mp4": "video/mp4",
  ".mp3": "audio/mpeg",
};

// 图片魔数嗅探（0.10.9）：DSH 附件库对象无扩展名，content-type 按字节内容判定
function sniffImageMime(buf) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)
    return "image/png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 4 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38)
    return "image/gif";
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("latin1") === "RIFF" &&
    buf.subarray(8, 12).toString("latin1") === "WEBP"
  )
    return "image/webp";
  return null;
}

// DSH 附件库对象路径（0.10.9）：模型回答的内联缩略图直接引用
// `<...>\.dsh\attachments\v1\objects\<2hex>\<64hex>`（内容寻址 blob，无扩展名），
// 扩展名白名单与工作区越界防护都拦它 → 面板答案里 4 张图全 403。该路径形状固定（正则钉死，
// 无穿越空间）且本质是 DSH 自产图片缓存，全局放行、按魔数只serve图片
const ATT_OBJ_RE = /[\\/]\.dsh[\\/]attachments[\\/]v1[\\/]objects[\\/][0-9a-f]{2}[\\/][0-9a-f]{64}$/i;

// 脱敏收紧：只放行图片（端点用途即面板图片兜底），杜绝工作区源码/数据/配置被任意读；
// CSP sandbox 防 SVG 被直接打开时执行内嵌脚本
export async function fileRoute(env, req, res) {
  const u = new URL(req.url, "http://localhost");
  // img 标签带不了 Authorization 头：query token 优先，回退 Bearer 头
  const qToken = u.searchParams.get("token") ?? "";
  const ok =
    qToken === env.token ||
    String(req.headers.authorization ?? "") === `Bearer ${env.token}`;
  if (!ok) {
    json(res, 401, { error: { message: "invalid token（需 relay token）" } });
    return;
  }
  const task = env.tasks.get(Number(u.searchParams.get("taskId")));
  const workspace = String(task?.workspace ?? "").trim();
  const p = u.searchParams.get("p") ?? "";
  if (!p) {
    json(res, 400, { error: { message: "缺少 p 参数" } });
    return;
  }
  const rel = decodeURIComponent(p);
  // 绝对路径不依赖工作区锚点：面板未配置工作区/重挂历史任务时 task.workspace 为空，
  // 模型回复里的生成图（如 D:/…/weather_bar.png）若一刀切 400 必现「图片加载失败」；
  // 相对路径仍必须有工作区锚点（防任意相对探测），有锚点时绝对路径照旧受越界防护约束
  const isAbs = path.isAbsolute(rel) || /^[a-zA-Z]:[\\/]/.test(rel);
  if (!workspace && !isAbs) {
    json(res, 400, { error: { message: "任务无工作区，仅支持绝对路径图片" } });
    return;
  }
  const isDshAtt = ATT_OBJ_RE.test(rel);
  // dl=1（下载模式）：任意扩展放行、强制 attachment 下载——产物文件卡（.py/.ps1 等源码类）点击即下载；
  // 默认模式维持仅图片/文档白名单（脱敏边界不松）。token 门禁 + 禁 .. 照旧，越界防护不降级
  const dl = u.searchParams.get("dl") === "1";
  if (!dl && !isDshAtt && !MIME[path.extname(rel).toLowerCase()]) {
    json(res, 403, { error: { message: "仅允许读取图片文件" } });
    return;
  }
  if (rel.includes("\0") || rel.split(/[\\/]+/).includes("..")) {
    json(res, 400, { error: { message: "非法路径" } });
    return;
  }
  // 绝对路径对齐 DSH 原生 /api/file：不按工作区限制可读范围（模型产物常落在工作区外，如
  // C:\Users\<用户>\x.png；任务无工作区时本就放行，有工作区时反而 400，口径不一致）。
  // 越界检查只约束相对路径（win32 盘符大小写不敏感）；DSH 附件库对象（isDshAtt）不受此约束——
  // 它不属于任何工作区，路径形状已由 ATT_OBJ_RE 钉死
  const root = workspace ? path.resolve(workspace) : "";
  const file = isAbs ? path.resolve(rel) : path.resolve(root, rel);
  if (root && !isAbs && !isDshAtt) {
    const norm = (x) => (process.platform === "win32" ? x.toLowerCase() : x);
    if (norm(file) !== norm(root) && !norm(file).startsWith(norm(root) + path.sep)) {
      json(res, 400, { error: { message: "路径越界" } });
      return;
    }
  }
  let st;
  try {
    st = await fs.promises.stat(file);
  } catch {
    json(res, 404, { error: { message: `文件不存在：${rel}` } });
    return;
  }
  if (st.isDirectory()) {
    json(res, 400, { error: { message: "目标为目录" } });
    return;
  }
  if (isDshAtt) {
    // 附件库对象整读嗅探：非图片魔数一律 403（白名单语义不因放行路径而放松）
    const buf = await fs.promises.readFile(file);
    const mime = sniffImageMime(buf);
    if (!mime) {
      json(res, 403, { error: { message: "仅允许读取图片文件" } });
      return;
    }
    res.writeHead(200, {
      ...CORS_HEADERS,
      "content-type": mime,
      "content-length": buf.byteLength,
      "cache-control": "no-cache",
      "content-security-policy": "sandbox",
    });
    res.end(buf);
    return;
  }
  const mime = MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream";
  const inline = !dl && mime.startsWith("image/"); // dl=1 强制下载；默认仅图片内联
  res.writeHead(200, {
    ...CORS_HEADERS,
    "content-type": mime,
    "content-length": st.size,
    "cache-control": "no-cache",
    "content-security-policy": "sandbox", // 图片标签内正常渲染；直接打开时禁脚本，防 SVG XSS
    // 非图片一律 attachment 下载（0.10.11）：文档链接点开即下载，不入面板渲染管线
    "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(path.basename(file))}`,
  });
  fs.createReadStream(file)
    .on("error", () => res.destroy())
    .pipe(res);
}

// GET /attachment：DSH 原生附件字节代理（0.9.48，随 native 透传配套）。native user/message 里的
// 结构化附件是 attachmentId 引用（非路径非 URL），面板 img/a 标签带不了 Authorization，鉴权走
// query token（与 /file 同款）。ref 元数据（mediaType/bytes/宽高/文件名）由事件原件携带，面板经
// query 原样透回拼出完整 ref——本地存储按 sha256 内容寻址读字节并做完整性校验，元数据不符即拒绝
// attachmentId 允许 journal 原样（`sha256:<hex>`，0.10.8 修：DSH SDK 的 ref 校验要带前缀原样，
// 裸 hex 会报 "Attachment reference is invalid"）或裸 hex（0.9.48 旧面板兼容）；ref 透传原样字符串，
// 存储层（objects/<hex[0:2]>/<hex>）内部自行剥前缀
const ATTACH_ID_RE = /^(?:sha256:)?[0-9a-f]{64}$/i;
export async function attachmentRoute(env, req, res) {
  const u = new URL(req.url, "http://localhost");
  // img/a 标签带不了 Authorization 头：query token 优先，回退 Bearer 头
  const qToken = u.searchParams.get("token") ?? "";
  const ok =
    qToken === env.token ||
    String(req.headers.authorization ?? "") === `Bearer ${env.token}`;
  if (!ok) {
    json(res, 401, { error: { message: "invalid token（需 relay token）" } });
    return;
  }
  const store = env.ctx.get("attachments");
  if (!store) {
    json(res, 501, { error: { message: "DSH 附件服务不可用" } });
    return;
  }
  const id = String(u.searchParams.get("u") ?? "");
  if (!ATTACH_ID_RE.test(id)) {
    json(res, 400, { error: { message: "非法 attachmentId" } });
    return;
  }
  const name = String(u.searchParams.get("n") ?? "attachment")
    .replace(/[\\/\r\n"\u0000-\u001f]/g, "_")
    .slice(0, 120) || "attachment";
  const isFile = u.searchParams.get("k") === "file";
  // dl=1（0.10.49）：下载模式——图片分支也强制 attachment 落盘（附件 chip 点击即下载，不再新窗口看图）；
  // 旧面板不带 dl 照旧内联渲染（向后兼容）
  const dl = u.searchParams.get("dl") === "1";
  try {
    if (!isFile) {
      // 图片：readImage 内部按内容寻址读字节 + sha256 完整性校验 + 头部元数据比对（b/w/h 必须与原件一致）
      const ref = {
        attachmentId: id,
        mediaType: /^image\/(png|jpeg|webp|gif)$/.test(u.searchParams.get("m") ?? "")
          ? u.searchParams.get("m")
          : "image/png",
        bytes: Number(u.searchParams.get("b")) || 0,
        width: Number(u.searchParams.get("w")) || 0,
        height: Number(u.searchParams.get("h")) || 0,
        name,
      };
      const { data } = await store.readImage(ref);
      res.writeHead(200, {
        ...CORS_HEADERS,
        "content-type": ref.mediaType,
        "content-length": data.byteLength,
        "cache-control": "no-cache",
        "content-security-policy": "sandbox", // 直接打开时禁脚本（SVG），图片标签内正常渲染
        ...(dl
          ? { "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}` }
          : {}),
      });
      res.end(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    } else {
      // 文件：verbatim 字节流下载（content-disposition 附文件名）
      const ref = { attachmentId: id, name, bytes: Number(u.searchParams.get("b")) || 0 };
      res.writeHead(200, {
        ...CORS_HEADERS,
        "content-type": "application/octet-stream",
        "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
        "cache-control": "no-cache",
      });
      Readable.from(store.readFileStream(ref))
        .on("error", () => res.destroy())
        .pipe(res);
    }
  } catch (e) {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    json(res, 404, { error: { message: `附件读取失败：${String(e?.message ?? e)}`.slice(0, 200) } });
  }
}

// POST /upload?filename=…&workspace=…|taskId=N：面板粘贴的图片/文件落盘 DSH 工作区，
// 返回工作区相对路径拼进任务文本（agent 用原生文件读取工具查看）。续聊场景传 taskId
// 以会话工作区为准（防面板配置中途换了工作区导致路径对不上）；body 为原始二进制。
const UPLOAD_MAX = 20 * 1024 * 1024;
export async function uploadRoute(env, req, res) {
  if (!guard(req, res, env.token)) return;
  const u = new URL(req.url, "http://localhost");
  let workspace = String(u.searchParams.get("workspace") ?? "").trim();
  const taskId = Number(u.searchParams.get("taskId")) || 0;
  if (taskId) workspace = String(env.tasks.get(taskId)?.workspace ?? "").trim();
  // 未配置工作区：回落 relay 进程 cwd（DSH 服务启动目录），不因 400 卡死发送
  if (!workspace) workspace = process.cwd();
  const raw = String(u.searchParams.get("filename") ?? "").trim();
  if (!workspace || !(path.isAbsolute(workspace) || /^[a-zA-Z]:[\\/]/.test(workspace))) {
    json(res, 400, { error: { message: "缺少有效的 workspace（或 taskId 不存在）" } });
    return;
  }
  // 文件名只留 basename，白名单字符防路径穿越/非法字符；时间戳前缀防覆盖
  const base =
    raw.split(/[\\/]/).pop().replace(/[^\w.\-\u4e00-\u9fa5]+/g, "_").replace(/^\.+/, "").slice(-80) ||
    "file";
  const chunks = [];
  let size = 0;
  let overflow = false;
  await new Promise((resolve) => {
    req.on("data", (c) => {
      size += c.length;
      if (size > UPLOAD_MAX) {
        overflow = true;
        req.destroy();
        resolve();
        return;
      }
      chunks.push(c);
    });
    req.on("end", resolve);
    req.on("error", resolve);
  });
  if (overflow) {
    json(res, 413, { error: { message: `附件超过 ${Math.floor(UPLOAD_MAX / 1024 / 1024)}MB 上限` } });
    return;
  }
  try {
    const dir = path.join(path.resolve(workspace), "dsh-relay-uploads");
    await fs.promises.mkdir(dir, { recursive: true });
    const name = `${Date.now()}-${base}`;
    const abs = path.join(dir, name);
    await fs.promises.writeFile(abs, Buffer.concat(chunks));
    // abs 供面板拼进任务文本：agent 无论 cwd 在哪都能按绝对路径读取
    json(res, 200, { path: `dsh-relay-uploads/${name}`, abs });
  } catch (e) {
    json(res, 500, { error: { message: `附件保存失败：${String(e?.message ?? e)}`.slice(0, 300) } });
  }
}
