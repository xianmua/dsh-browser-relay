// 面板主体（单一源码，双构建）：悬浮窗 UI + 任务客户端。
// 任务经 relay 在 DSH 创建会话由 agent 执行；面板只负责轮询展示进度、
// 执行 agent 下发的页面命令（browser_* → PageController）并回传结果。
// 行为差异经 env.js 的 isExt 分支处理；仅 page-agent 的 import 用构建期 IS_EXT 常量折叠。

import { DEFAULTS } from "./config.js";
import { isExt, siteOrigin, cfgOverrides, cfgSave, cfgClear } from "./env.js";
import { parseWorkspaceMap, normalizeLoc, matchRoute } from "./wsroute.js"; // normalizeLoc/matchRoute 供 submit 接线用
import { AI_LEVELS, BROWSER_TOOLS } from "../../lib/ai-levels.js"; // 适配器页面操作档位白名单单一事实源
import { STREAM_PHASES, streamBlockId } from "../../lib/stream-protocol.js"; // 统一标准流协议（relay 与适配器共用）
import "../../extension/vendor/highlight.min.js"; // UMD 副作用：挂 window.hljs（围栏代码语法着色）
import "../../extension/vendor/marked.min.js"; // UMD 副作用：挂 window.marked（与扩展 manifest 预加载等价）
import "../../extension/vendor/purify.min.js"; // UMD 副作用：挂 window.DOMPurify

const INIT = {}; // mountPanel(init) 每次调用合并进此对象（token/baseURL 等挂载配置），readCfg 时优先于 DEFAULTS
let relayBase = ""; // api() 每次刷新；GenUI iframe runtime 地址兜底引用（loadCore 是模块顶层函数，声明必须同层，函数内声明会 ReferenceError 导致核心永远降级 marked）
let panelBase = ""; // 面板脚本所在目录（page.js 由 currentScript 捕获传入；与 relay 地址分离，方式4 自托管不依赖 relay）
function resolvePanelBase() {
  if (isExt) return relayBase ? `${String(relayBase).replace(/\/+$/, "")}/` : "";
  const raw = panelBase || INIT.panelBase || "";
  if (raw) return `${String(raw).replace(/\/+$/, "")}/`;
  return relayBase ? `${String(relayBase).replace(/\/+$/, "")}/` : "";
}

// ---------- 生命周期回调（模块级维护，重复 mountPanel 不丢失）----------
// API：onReady / onOpen / onMinimize（页面版挂在 window.DshAssistant 上）；同时派发 window 事件 dsh-assistant:<name>
const lifecycle = {
  ready: { fired: false, payload: null, fns: [] },
  open: [],
  minimize: [],
};
let currentAdapterId = "native"; // 最近一次 readCfg 解析出的 relay 模式（open/minimize payload 用）
let nativeRelayReady = false; // 最近一次 readCfg：原生 relay 地址与 Token 是否已配置
function missingRelayFields(cfg) {
  const miss = [];
  if (!String(cfg?.baseURL ?? "").trim()) miss.push("Relay 地址");
  // 页面版显式注入 baseURL 但省略 token：方式三「代理鉴权接入」，由后端代理/网关统一注入 Authorization
  const proxyAuth = !isExt && !!cfg?.lockedFields?.baseURL;
  if (!proxyAuth && !String(cfg?.apiKey ?? "").trim()) miss.push("Relay Token");
  return miss;
}
function nativeConfigHint(cfg) {
  const miss = missingRelayFields(cfg);
  return miss.length ? `原生模式未配置（缺少${miss.join("、")}），请先在设置中填写` : "";
}
function emitLifecycleEvent(name, payload) {
  try {
    window.dispatchEvent(new CustomEvent(`dsh-assistant:${name}`, { detail: payload }));
  } catch {}
}
function addLifecycleFn(name, fn) {
  if (typeof fn !== "function") return () => {};
  const list = name === "ready" ? lifecycle.ready.fns : lifecycle[name];
  list.push(fn);
  return () => {
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  };
}
export function onReady(fn) {
  if (typeof fn !== "function") return () => {};
  if (lifecycle.ready.fired) {
    try { fn(lifecycle.ready.payload); } catch (e) { console.warn("[dsh-assistant] onReady 回调异常：", e); }
    return () => {};
  }
  return addLifecycleFn("ready", fn);
}
export function onOpen(fn) {
  return addLifecycleFn("open", fn);
}
export function onMinimize(fn) {
  return addLifecycleFn("minimize", fn);
}
function fireReady(payload) {
  if (lifecycle.ready.fired) return;
  lifecycle.ready.fired = true;
  lifecycle.ready.payload = payload;
  for (const fn of lifecycle.ready.fns.splice(0)) {
    try { fn(payload); } catch (e) { console.warn("[dsh-assistant] onReady 回调异常：", e); }
  }
  emitLifecycleEvent("ready", payload);
  callAdapterHook("ready");
}
function fireState(name) {
  const payload = {
    version: PANEL_VERSION,
    panelBase: resolvePanelBase(),
    adapterId: currentAdapterId,
    state: name,
  };
  for (const fn of lifecycle[name].slice()) {
    try { fn(payload); } catch (e) { console.warn(`[dsh-assistant] on${name === "open" ? "Open" : "Minimize"} 回调异常：`, e); }
  }
  emitLifecycleEvent(name, payload);
  callAdapterHook(name);
}
// 适配器（插件）生命周期钩子：可选 onReady / onOpen / onMinimize(ctx)，异步执行失败仅告警不影响面板
// 目标适配器优先取当前活跃适配器会话的 adapterId，否则回落当前下拉选中的 adapterId（native 不触发）
let adapterLifecycleProvider = null; // mountPanel 注入：async () => ({ adapterId, settings, session }) | null
const ADAPTER_HOOK_NAMES = { ready: "onReady", open: "onOpen", minimize: "onMinimize" };
function callAdapterHook(name) {
  const fnName = ADAPTER_HOOK_NAMES[name];
  if (!fnName || typeof adapterLifecycleProvider !== "function") return;
  void (async () => {
    let info = null;
    try {
      info = await adapterLifecycleProvider(name);
    } catch {
      return;
    }
    if (!isChatAdapterId(info?.adapterId)) return;
    let adapter;
    try {
      adapter = await loadAdapter(info.adapterId);
    } catch (e) {
      console.warn(`[dsh-assistant] 适配器 ${info.adapterId} 加载失败，跳过 ${fnName}：`, e);
      return;
    }
    const fn = adapter?.[fnName];
    if (typeof fn !== "function") return;
    const ctx = {
      version: PANEL_VERSION,
      panelBase: resolvePanelBase(),
      adapterId: info.adapterId,
      state: name,
      settings: info.settings && typeof info.settings === "object" ? info.settings : {},
      session: info.session || null,
      hasSession: !!info.session,
    };
    try {
      const ret = fn.call(adapter, ctx);
      if (ret && typeof ret.then === "function") await ret;
    } catch (e) {
      console.warn(`[dsh-assistant] 适配器 ${info.adapterId}.${fnName} 异常：`, e);
    }
  })();
}

// ---------- 插件（适配器）清单与按需加载 ----------
let adapterManifest = []; // [{ id, label, file }]，来自 PANEL_BASE + plugins/manifest.json
let pluginLoadError = "";
let pluginLoadPromise = null;
const adapterCache = new Map(); // id -> { adapter } | { error }
function pluginRootUrl() {
  const base = resolvePanelBase();
  return base ? `${base}plugins/` : "";
}
async function loadPluginManifest() {
  if (isExt) return adapterManifest; // 扩展版本轮不加载插件，下拉仅原生
  if (pluginLoadPromise) return pluginLoadPromise;
  pluginLoadPromise = (async () => {
    const root = pluginRootUrl();
    if (!root) {
      pluginLoadError = "未获取到面板脚本目录";
      return adapterManifest;
    }
    try {
      const r = await fetch(`${root}manifest.json`, { cache: "no-store" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const list = await r.json();
      if (!Array.isArray(list)) throw new Error("manifest.json 不是数组");
      adapterManifest = list
        .filter((x) => x && typeof x.id === "string" && x.id && x.id !== "native" && typeof x.file === "string" && x.file)
        .map((x) => ({
          id: x.id,
          label: String(x.label || x.id),
          file: x.file,
          relayProxy: x.relayProxy === true,
        }));
    } catch (e) {
      pluginLoadError = String(e?.message || e);
      console.warn("[dsh-assistant] 插件清单加载失败，仅保留原生模式：", e);
    }
    return adapterManifest;
  })();
  return pluginLoadPromise;
}
// relay 代理型适配器：行为同原生 relay，但远端地址/token 内置在插件 relayProxy 里
function isRelayProxyAdapterId(id) {
  return !!adapterManifest.find((a) => a.id === id)?.relayProxy;
}
// 聊天适配器（本地 buildRequest/parseStream 协议翻译）：native 与 relay 代理型都不属于此类
function isChatAdapterId(id) {
  return !!id && id !== "native" && !isRelayProxyAdapterId(id);
}
async function loadAdapter(id) {
  if (!id || id === "native") return null;
  const entry = adapterManifest.find((a) => a.id === id);
  if (!entry) throw new Error(`未登记的适配器：${id}`);
  const hit = adapterCache.get(id);
  if (hit) {
    if (hit.error) throw hit.error;
    return hit.adapter;
  }
  const root = pluginRootUrl();
  if (!root) throw new Error("未获取到面板脚本目录");
  try {
    const mod = await import(`${root}${entry.file}`);
    const adapter = mod?.default;
    if (!adapter || typeof adapter !== "object") throw new Error("适配器缺少默认导出");
    adapterCache.set(id, { adapter });
    return adapter;
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e));
    adapterCache.set(id, { error: err });
    throw err;
  }
}

// ---------- 原生模式配置文件（plugins/native/config.js，可选）----------
// 存在时其默认导出作为原生模式的默认配置（优先级：设置面板本机覆盖 > data-* 挂载参数 > 本文件 > 内置 DEFAULTS）
function normalizeNativeConfig(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const str = (v) => (typeof v === "string" ? v.trim() : "");
  if (str(raw.baseURL)) out.baseURL = str(raw.baseURL);
  const token = str(raw.apiKey) || str(raw.token);
  if (token) out.apiKey = token;
  if (typeof raw.workspace === "string") out.workspace = raw.workspace;
  if (typeof raw.customPrompt === "string") out.customPrompt = raw.customPrompt;
  if (str(raw.aiLevel)) out.aiLevel = str(raw.aiLevel);
  if (str(raw.adapterId)) out.adapterId = str(raw.adapterId);
  if (raw.relaySettings && typeof raw.relaySettings === "object" && !Array.isArray(raw.relaySettings))
    out.relaySettings = raw.relaySettings;
  return out;
}
let nativeConfigPromise = null;
function loadNativeConfig() {
  if (isExt) return Promise.resolve({});
  if (nativeConfigPromise) return nativeConfigPromise;
  nativeConfigPromise = (async () => {
    const root = pluginRootUrl();
    if (!root) return {};
    const url = `${root}native/config.js`;
    try {
      const r = await fetch(url, { cache: "no-store" });
      if (!r.ok) return {}; // 未放原生配置文件：静默跳过
      const mod = await import(url);
      return normalizeNativeConfig(mod?.default);
    } catch (e) {
      console.warn("[dsh-assistant] 原生配置文件加载失败（plugins/native/config.js）：", e);
      return {};
    }
  })();
  return nativeConfigPromise;
}

// ---------- DSH 渲染核心（core/dsh-md-core.js）按需加载 ----------
// 构建期注入包版本（build.mjs define），设置面板展示用；源码直跑时回落 dev
const PANEL_VERSION = typeof __PANEL_VERSION__ === "string" ? __PANEL_VERSION__ : "dev";
console.info(`[dsh-assistant] 面板版本 v${PANEL_VERSION}`); // 启动即报版本，F12 可核对是否加载到新产物
// react+shiki+katex+ui-primitives 独立成 core 产物，loader 保持轻量；加载失败降级 marked 轻量管线
let coreApi = null; // 已加载的 core 模块
let corePromise = null;
let lastCoreErr = null; // 最近一次核心加载/渲染失败原因（透传到诊断面板「备胎渲染统计」，免翻 console）
function loadCore() {
  if (corePromise) return corePromise;
  corePromise = (async () => {
    if (isExt) {
      // 扩展版：content script 动态 import 扩展内资源（web_accessible_resources 放行，同 page-agent 模式）
      return await import(chrome.runtime.getURL("core/dsh-md-core.js"));
    }
    // 页面版：module script 注入（src 跟随面板脚本目录 PANEL_BASE，API 挂 window.__DshMdCore）
    // URL 带版本号：relay 对核心下发一年强缓存，升级版本号即天然换 cache key，避免每页全量重下 4.4MB
    const base =
      resolvePanelBase() ||
      `${String(relayBase || INIT.baseURL || DEFAULTS.baseURL).replace(/\/+$/, "")}/`;
    const coreUrl = `${base}dsh-md-core.js?v=${encodeURIComponent(PANEL_VERSION)}`;
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await new Promise((resolve, reject) => {
          const s = document.createElement("script");
          s.type = "module";
          s.src = coreUrl;
          s.onload = resolve;
          s.onerror = () => reject(new Error(`core 加载失败：${coreUrl}`));
          document.head.appendChild(s);
        });
        break;
      } catch (e) {
        lastErr = e;
        if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 4000)); // 4s/8s 退避：公司网络/代理抖动不一次定生死
      }
    }
    if (lastErr) throw lastErr;
    if (!window.__DshMdCore) throw new Error("core 加载后未注册 window.__DshMdCore");
    return window.__DshMdCore;
  })()
    .then((m) => {
      coreApi = m;
      return m;
    })
    .catch((e) => {
      lastCoreErr = e;
      console.warn("[dsh-assistant] 渲染核心不可用，markdown 降级 marked 轻量管线：", e);
      corePromise = null; // 允许下次重试
      return null;
    });
  return corePromise;
}

export function mountPanel(init = {}) {
  Object.assign(INIT, init);
  if (init.panelBase) panelBase = String(init.panelBase);
  if (document.getElementById("dsh-ai-host")) return; // 已挂载：只刷新配置，不重复建面板
  const host = document.createElement("div");
  host.id = "dsh-ai-host";
  const shadow = host.attachShadow({ mode: "open" });
  document.documentElement.appendChild(host);

  shadow.innerHTML = `
    <style>
      * { box-sizing: border-box; font-family: "Segoe UI", "Microsoft YaHei", system-ui, sans-serif; }
      [hidden] { display: none !important; }
      /* 最小化态：右缘竖向小吸附条（可上下拖动、位置记忆），点左箭头展开右侧栏 */
      .tab {
        position: fixed; right: 0; bottom: 116px; width: 22px; height: 76px; z-index: 2147483646;
        background: #f0f0f0; color: #888; border: 1px solid #e2e2e2; border-right: none;
        border-radius: 8px 0 0 8px;
        display: flex; align-items: center; justify-content: center; cursor: grab;
        box-shadow: 0 4px 12px rgba(0,0,0,.18); transition: background .15s ease, box-shadow .15s ease;
      }
      .tab:active { cursor: grabbing; }
      .tab:hover { background: #e4e4e4; color: #555; box-shadow: 0 6px 16px rgba(0,0,0,.24); }
      .tab svg { width: 12px; height: 12px; }
      .panel {
        /* 侧边栏式：吸顶靠右（四周回 4px 露出 4px 圆角），高度撑满视口；宽度可整条左缘拖拽记忆 */
        position: fixed; top: 8px; right: 4px; height: calc(100vh - 16px); width: 380px;
        border-radius: 4px;
        /* 纯白底（0.10.12 按用户要求从珍珠白渐变改回白） */
        background: #fff;
        border-left: 1px solid rgba(0,0,0,.08);
        box-shadow: -8px 0 24px rgba(0,0,0,.12); z-index: 2147483647;
        display: flex; flex-direction: column; font-size: 14px; color: #333; overflow: hidden;
        animation: drop .2s ease-out;
      }
      /* Firefox 细滚动条：标准属性会禁用 Chromium 的 ::-webkit-scrollbar 自定义（回归粗条），必须隔离在 -moz 块内 */
      @-moz-document url-prefix() {
        .panel { scrollbar-width: thin; scrollbar-color: #c9ccd2 transparent; }
      }
      .panel.dragging { animation: none; user-select: none; }
      /* 左缘整边拖拽：鼠标悬停淡淡高亮提示可拖（左下角把手保留，同一套拖拽逻辑） */
      .edge {
        position: absolute; top: 0; bottom: 0; left: 0; width: 6px; z-index: 5;
        cursor: ew-resize; touch-action: none; border-radius: 4px 0 0 4px;
      }
      .edge:hover { background: rgba(0,0,0,.05); }
      /* 左下角缩放手柄：面板锚定右上角，往左拖变宽（高度固定为全视口） */
      .grip {
        position: absolute; bottom: 0; left: 0; width: 18px; height: 18px; z-index: 5;
        cursor: ew-resize; touch-action: none; border-radius: 0 0 0 4px;
        background: repeating-linear-gradient(135deg, transparent 0 4px, #d4d4d4 4px 6px);
      }
      .grip:hover { background: repeating-linear-gradient(135deg, transparent 0 4px, #a8a8a8 4px 6px); }
      @keyframes drop {
        from { opacity: 0; transform: translateY(-48px); }
        to { opacity: 1; transform: none; }
      }
      /* 提问卡/追问卡/设置框停靠内容区底部（输入框上方），显示时从右侧滑入（与侧栏朝向一致） */
      @keyframes rise {
        from { opacity: 0; transform: translateX(100%); }
        to { opacity: 1; transform: none; }
      }
      .qbox, .cbox { animation: rise .22s ease-out; }
      .header {
        display: flex; align-items: center; justify-content: space-between;
        padding: 12px 16px; background: rgba(255,255,255,.5); border-bottom: 1px solid #eee9df; user-select: none; /* 半透明白叠珍珠白，消除与渐变底的水印接缝 */
      }
      .title { font-size: 14px; font-weight: 600; letter-spacing: .5px; }
      .hleft { display: inline-flex; align-items: center; gap: 8px; }
      .settings, .collapse, .sessions {
        width: 24px; height: 24px; border: none; background: none; cursor: pointer;
        color: #999; border-radius: 6px; display: inline-flex; align-items: center;
        justify-content: center; padding: 0;
      }
      .settings:hover, .collapse:hover { color: #333; background: #f0f0f0; }
      .sessions:hover { color: #333; background: #f0f0f0; }
      .settings svg, .collapse svg, .sessions svg { width: 14px; height: 14px; }
      .status-line { display: none; } /* 状态栏取消展示：错误提示走消息流，运行态看执行/停止按钮与步骤流 */
      .steps {
        flex: 1; min-height: 0; overflow-y: auto; padding: 8px 16px 12px;
        color: #555; font-size: 13px; line-height: 1.9; white-space: pre-wrap; word-break: break-all;
      }
      /* 全面板细滚动条（shadow DOM 内，不影响宿主页面）：thumb 视觉 2px 圆角、悬停加深、轨道透明 */
      .panel *::-webkit-scrollbar, .panel::-webkit-scrollbar { width: 4px; height: 4px; }
      .panel *::-webkit-scrollbar-thumb { background: #c9ccd2; border-radius: 2px; border: 1px solid transparent; background-clip: padding-box; }
      .panel *::-webkit-scrollbar-thumb:hover { background: #a8acb4; border: 1px solid transparent; background-clip: padding-box; }
      .panel *::-webkit-scrollbar-track, .panel *::-webkit-scrollbar-corner { background: transparent; }
      .steps .step { padding: 4px 0; border-bottom: 1px solid #f7f7f7; }
      .step.md { white-space: normal; word-break: break-word; line-height: 1.6; font-size: 13px; }
      .step.md p, .step.md ul, .step.md pre { margin: 4px 0; }
      .step.md ul { padding-left: 18px; }
      /* 标题层级对齐 DSH 原生观感：大字加粗递减，不再压平到正文大小（0.10.22，用户对比截图反馈「标题渲染不对」） */
      .step.md h1, .step.md h2, .step.md h3, .step.md h4, .step.md h5 { margin: 10px 0 4px; font-weight: 700; line-height: 1.45; }
      .step.md h1 { font-size: 17px; }
      .step.md h2 { font-size: 16px; }
      .step.md h3 { font-size: 15px; }
      .step.md h4, .step.md h5 { font-size: 14px; }
      .step.md table { border-collapse: collapse; margin: 4px 0; }
      .step.md th, .step.md td { border: 1px solid #e5e5e5; padding: 3px 8px; font-size: 12px; text-align: left; }
      .step.md th { background: #fafafa; }
      .step.md blockquote { border-left: 3px solid #e5e5e5; margin: 4px 0; padding: 0 8px; color: #888; }
      .step.md pre { background: #f6f8fa; padding: 8px 10px; border-radius: 6px; overflow-x: auto; position: relative; }
      .step.md pre .lang { position: absolute; top: 4px; right: 6px; font-size: 10px; line-height: 1; color: #b0b7bf; font-family: ui-monospace, Menlo, Consolas, monospace; text-transform: uppercase; user-select: none; pointer-events: none; }
      iframe.genui-frame { display: block; width: 100%; min-height: 60px; border: 1px solid #e5e5e5; border-radius: 6px; background: #fff; }
      .render-note { margin-top: 4px; padding: 2px 6px; font-size: 11px; color: #8a6d3b; background: #fcf8e3; border: 1px solid #faebcc; border-radius: 4px; }
      .render-note-neutral { color: #999; background: transparent; border: 1px solid transparent; padding-left: 0; }
      .step.md img { max-width: 100%; border-radius: 6px; }
      .step img { max-width: 100%; border-radius: 6px; } /* 过程 md 步骤（0.9.47）：无 .md 类但同样内联图片，防溢出 */
      .img-fallback { margin: 4px 0; padding: 6px 10px; font-size: 12px; color: #999; background: #fafafa; border: 1px dashed #ddd; border-radius: 6px; word-break: break-all; }
      .img-fallback a { color: #1a56db; text-decoration: underline; }
      .step.md .ans-imgs { margin-top: 6px; }
      .step.md .ans-imgs img { max-width: 100%; max-height: 420px; display: block; border-radius: 8px; border: 1px solid #e1e3e6; margin: 4px 0; }
      .sessbox {
        /* 吸顶靠右抽屉：几何与面板一致（top 8px、高度撑满视口上下各回 8px）；从右滑入、向右收回；宽度随面板同步（showSessions 里对齐） */
        position: fixed; top: 8px; right: 4px; height: calc(100vh - 16px); width: 380px; z-index: 30;
        background: linear-gradient(165deg, #fcfbf8 0%, #f7f4ee 55%, #f2efe7 100%); /* 珍珠白，与面板一致 */
        border-radius: 4px;
        border-left: 1px solid rgba(0,0,0,.08); box-shadow: -8px 0 24px rgba(0,0,0,.12);
        display: flex; flex-direction: column;
        transform: translateX(100%); visibility: hidden;
        transition: transform .22s cubic-bezier(.22,1,.36,1), visibility .22s;
      }
      .sessbox.show { transform: translateX(0); visibility: visible; }
      .sessbox .shead { display: flex; align-items: center; gap: 6px; padding: 10px 14px; border-bottom: 1px solid #f0f0f0; font-size: 13px; font-weight: 600; color: #444; cursor: ns-resize; user-select: none; }
      .sessbox .sback { width: 24px; height: 24px; border: none; background: none; cursor: pointer; color: #999; border-radius: 6px; display: inline-flex; align-items: center; justify-content: center; padding: 0; font-size: 16px; line-height: 1; }
      .sessbox .sback:hover { color: #333; background: #f0f0f0; }
      .sessbox .sfilter { padding: 8px 10px 4px; border-bottom: 1px solid #f0f0f0; }
      .sessbox .ssearch { width: 100%; box-sizing: border-box; padding: 6px 9px; border: 1px solid #ddd; border-radius: 6px; font-size: 12px; color: #333; background: #fff; color-scheme: light; outline: none; }
      .sessbox .ssearch:focus { border-color: #4a90e2; }
      .sessbox .slist { flex: 1; min-height: 0; overflow-y: auto; padding: 4px 8px; }
      .sessbox .empty { padding: 24px 10px; color: #999; font-size: 12px; text-align: center; }
      .sessbox .s-more { display: block; width: 100%; margin: 6px 0 4px; padding: 7px 0; border: 1px dashed #d0d7e2; border-radius: 6px; background: #f7f9fc; color: #4a6fa5; font-size: 12px; cursor: pointer; }
      .sessbox .s-more:hover { background: #eef4ff; }
      .srow { display: flex; align-items: center; gap: 8px; padding: 7px 8px; border-bottom: 1px solid #f5f5f5; cursor: pointer; font-size: 12px; border-radius: 4px; }
      .srow:hover { background: #f0f6ff; }
      .srow .s-title { color: #333; width: 96px; flex-shrink: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .srow .s-id { color: #999; font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 11px; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .srow .s-time { color: #666; flex-shrink: 0; width: 118px; font-variant-numeric: tabular-nums; }
      .srow .s-del { border: none; background: none; cursor: pointer; color: #bbb; font-size: 13px; padding: 2px 4px; line-height: 1; border-radius: 4px; flex-shrink: 0; width: 22px; text-align: center; }
      .srow .s-del:hover { color: #c5221f; background: #fdecea; }
      .srow .s-badge { flex-shrink: 0; font-size: 11px; line-height: 16px; padding: 0 6px; border-radius: 8px; background: #e4efff; color: #2b6cb0; }
      .srow .s-badge.wait { background: #ffe9d6; color: #c05621; }
      .sessions { position: relative; }
      .sessions .dot { position: absolute; top: 3px; right: 3px; width: 6px; height: 6px; border-radius: 50%; background: #e6732a; display: none; }
      .sessions .dot.show { display: block; }
      .newchat { border: none; background: none; cursor: pointer; color: #666; padding: 4px; border-radius: 6px; line-height: 0; margin-right: 2px; }
      .newchat:hover { color: #333; background: #f0f0f0; }
      .newchat svg { width: 15px; height: 15px; }
      .step.md code { background: #f6f8fa; padding: 1px 4px; border-radius: 4px; font-size: 12px; }
      .step.md pre code { background: none; padding: 0; }
      /* hljs token 配色（github light，匹配浅色代码底） */
      .step.md .hljs-comment, .step.md .hljs-quote { color: #6a737d; font-style: italic; }
      .step.md .hljs-keyword, .step.md .hljs-selector-tag, .step.md .hljs-literal, .step.md .hljs-doctag, .step.md .hljs-name { color: #d73a49; }
      .step.md .hljs-string, .step.md .hljs-regexp, .step.md .hljs-addition, .step.md .hljs-attribute, .step.md .hljs-meta .hljs-string { color: #032f62; }
      .step.md .hljs-number, .step.md .hljs-symbol, .step.md .hljs-bullet, .step.md .hljs-variable, .step.md .hljs-template-variable, .step.md .hljs-link, .step.md .hljs-selector-attr { color: #005cc5; }
      .step.md .hljs-title, .step.md .hljs-title.class_, .step.md .hljs-title.function_, .step.md .hljs-section { color: #6f42c1; }
      .step.md .hljs-type, .step.md .hljs-class .hljs-title, .step.md .hljs-built_in, .step.md .hljs-builtin-name { color: #e36209; }
      .step.md .hljs-attr, .step.md .hljs-property, .step.md .hljs-selector-id, .step.md .hljs-selector-class, .step.md .hljs-params { color: #22863a; }
      .step.md .hljs-deletion { color: #b31d28; background: #ffeef0; }
      .step.md .hljs-emphasis { font-style: italic; }
      .step.md .hljs-strong { font-weight: 600; }
      .step.md a { color: #1a73e8; }
      .act-bar {
        display: flex; align-items: center; gap: 12px; margin-top: 4px;
        font-size: 12px; color: #bbb; white-space: nowrap;
      }
      .act-bar button {
        border: none; background: none; cursor: pointer; padding: 0;
        font-size: 12px; color: #999; display: inline-flex; align-items: center;
      }
      .act-bar button svg { display: block; }
      .act-bar button:hover { color: #333; }
      .act-bar .tip { color: #1a73e8; }
      .act-bar .sp { flex: 1; }
      .act-bar .meta { color: #bbb; }
      .steps .step.me {
        background: #1a1a1a; color: #fff; border-bottom: none;
        border-radius: 12px 12px 4px 12px; padding: 6px 11px;
        margin: 14px 0 4px auto; max-width: 85%; width: fit-content; /* 顶部 14px：续聊新气泡与上一回合回答拉开间距 */
      }
      /* 用户气泡内附件图形化：图片缩略图（点击看原图）+ 文件 chip，替代裸路径文本 */
      .step.me .att-row { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
      .step.me .att-row img { max-width: 130px; max-height: 92px; border-radius: 6px; cursor: zoom-in; display: block; }
      .step.me .att-row .fchip { font-size: 11px; padding: 3px 8px; border-radius: 6px; background: rgba(255,255,255,.14); color: #9ecbff; cursor: pointer; text-decoration: none; }
      .step.me .att-row .fchip:hover { background: rgba(255,255,255,.22); }
      /* 提问卡选项气泡（0.11.45，对齐 DSH QuestionReplyBubble）：题干次要色 + 答案主色 */
      .step.me.q-reply { text-align: left; }
      .q-reply .qr-list { margin: 0; }
      .q-reply .qr-list > div + div { margin-top: 10px; }
      .q-reply .qr-q { display: grid; gap: 2px; color: rgba(255,255,255,.62); font-size: 12px; }
      .q-reply .qr-h { font-size: 11px; }
      .q-reply .qr-a { margin: 3px 0 0; color: #fff; }
      /* 执行中已完成的工具行（0.10.28）：流内隐藏防「已完成」小字刷屏；折叠条收拢时移除该类恢复 */
      .steps .step.done-hide { display: none; }
      /* 回合产物文件行（回答下方常驻，0.10.27）：pill chip 对齐附件观感，替代裸蓝链接 */
      .step.deliv .att-row { display: flex; flex-wrap: wrap; gap: 6px; margin: 4px 0 2px; }
      .step.deliv .att-row .fchip { font-size: 12px; line-height: 18px; padding: 3px 10px; border-radius: 14px; background: #f1f3f4; border: 1px solid #e1e3e6; color: #202124; text-decoration: none; display: inline-flex; align-items: center; gap: 5px; max-width: 100%; box-sizing: border-box; }
      .step.deliv .att-row .fchip:hover { background: #e8eaed; }
      .step.deliv .att-row .fchip .diff { color: #188038; font-size: 11px; font-variant-numeric: tabular-nums; }
      .me-time { text-align: right; color: #999; font-size: 11px; margin: 3px 6px 6px 0; }
      /* 深度求索占位行（0.10.13）：提交后首个可见内容到达前，原生风格的灰蓝动态行，原地刷新用时 */
      .steps .step.live { color: #7d8aa5; border-bottom: none; padding: 6px 8px; font-size: 12px; }
      .me-copy { border: 0; background: none; padding: 0 0 0 4px; margin: 0; color: inherit; font-size: 0; cursor: pointer; vertical-align: -1px; line-height: 1; }
      .me-copy:hover { color: #555; }
      .step.err {
        color: #c5221f; padding: 4px 8px; margin: 2px 0; border-bottom: none;
      }
      .step.warn {
        color: #b45309; background: #fdf6ec; border-radius: 6px;
        padding: 4px 8px; margin: 2px 0; border-bottom: none;
      }
      /* 原生事件渲染（0.9.49）：llm/retry 灰色提示行 / 命令横幅 / todo 清单卡 / 压缩折叠标记 */
      .step.notice {
        color: #999; font-size: 12px; border-bottom: none;
        padding: 2px 0 2px 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .step.notice::before { content: "◦ "; color: #ccc; }
      .step.cmd-line {
        color: #555; font-size: 12px; background: #f6f8fa; border-left: 3px solid #d0d7de;
        padding: 4px 8px; margin: 2px 0; border-radius: 4px; border-bottom: none;
        font-family: ui-monospace, Menlo, Consolas, monospace;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .step.cmd-line.err-line { border-left-color: #c5221f; color: #c5221f; }
      .step.todo-card {
        background: #f8f9fb; border: 1px solid #e8eaee; border-radius: 8px;
        padding: 8px 12px; margin: 4px 0; border-bottom: 1px solid #e8eaee; white-space: normal;
      }
      .todo-card .todo-title { font-size: 12px; font-weight: 600; color: #444; margin-bottom: 4px; }
      .todo-card .todo-item { font-size: 12px; line-height: 1.8; word-break: break-all; }
      .todo-card .todo-item.completed { color: #999; text-decoration: line-through; }
      .todo-card .todo-item.in_progress { color: #1a73e8; font-weight: 500; }
      .todo-card .todo-item.pending { color: #666; }
      .step.compacted {
        color: #bbb; font-size: 11px; text-align: center; border-bottom: none;
        padding: 2px 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      /* 执行中唯一可见的过程动态行：灰色单行，每步原地刷新内容 */
      .step.live-proc {
        color: #999; font-size: 12px; border-bottom: none;
        padding: 3px 0 3px 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .step.live-proc::before { content: "◦ "; color: #ccc; }
      .steps .step:last-child { border-bottom: none; }
      details.think { padding: 2px 0; border-bottom: 1px solid #f7f7f7; }
      details.think summary {
        cursor: pointer; color: #999; font-size: 12px; line-height: 1.9;
        list-style: none; user-select: none; white-space: nowrap;
        overflow: hidden; text-overflow: ellipsis;
      }
      details.think summary::-webkit-details-marker { display: none; }
      /* 展开指示符：chevron 旋转（收起朝右、展开转 90° 朝下）——原 ▸/▾ 两字形小尺寸下肉眼难辨（0.10.15） */
      details.think summary::before { content: "❯"; display: inline-block; color: #a5adba; font-size: 10px; margin: 0 6px 0 2px; transform: rotate(0deg); transition: transform .15s; }
      details.think[open] summary::before { transform: rotate(90deg); }
      details.think .think-body {
        color: #aaa; font-size: 12px; padding: 0 0 4px 10px;
        max-height: 180px; overflow-y: auto;
      }
      /* 原生风格工具合并行：summary「🔍 已搜索代码，执行了命令，…」，展开看每次调用明细 */
      details.tstep { padding: 2px 0; border-bottom: 1px solid #f7f7f7; }
      details.tstep summary {
        cursor: pointer; color: #999; font-size: 12px; line-height: 1.9;
        list-style: none; user-select: none; white-space: nowrap;
        overflow: hidden; text-overflow: ellipsis;
      }
      details.tstep summary::-webkit-details-marker { display: none; }
      details.tstep summary::before { content: "❯"; display: inline-block; color: #a5adba; font-size: 10px; margin: 0 6px 0 2px; transform: rotate(0deg); transition: transform .15s; }
      details.tstep[open] summary::before { transform: rotate(90deg); }
      details.tstep .tstep-line {
        color: #999; font-size: 12px; line-height: 1.8; padding-left: 10px;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      details.proc-box { border-bottom: 1px solid #f0f0f0; padding: 2px 8px 4px; margin: 4px 0; border-radius: 8px; } /* 无灰底（0.10.26 用户反馈：展开时全程内容坐在灰底上，DSH 原生折叠条是白底） */
      details.proc-box .proc-body { padding: 0 0 4px 8px; }
      details.proc-box .proc-body .step { background: transparent; }
      details.proc-box summary {
        cursor: pointer; color: #999; font-size: 12px; line-height: 1.9;
        list-style: none; user-select: none; white-space: nowrap;
        overflow: hidden; text-overflow: ellipsis;
      }
      details.proc-box summary::-webkit-details-marker { display: none; }
      details.proc-box summary::before { content: "❯"; display: inline-block; color: #a5adba; font-size: 10px; margin: 0 6px 0 2px; transform: rotate(0deg); transition: transform .15s; }
      details.proc-box[open] summary::before { transform: rotate(90deg); }
      .divider { text-align: center; color: #bbb; font-size: 12px; padding: 6px 0 2px; }
      .input-row { padding: 12px 14px 14px; background: #fafafa; border-top: 1px solid #f0f0f0; }
      /* 输入壳：一圈边框包住多行文本 + 底部操作行（对齐 Trae/DSH 输入样式） */
      .input-shell { border: 1px solid #ececec; border-radius: 8px; background: #fff; padding: 4px 10px 8px; transition: border-color .15s; }
      .input-shell:focus-within { border-color: #5b8cff; }
      .input-shell textarea {
        display: block; width: 100%; box-sizing: border-box; border: none; outline: none;
        padding: 8px 2px 2px; font-size: 14px; background: transparent; color: #1a1a1a;
        resize: none; font-family: inherit; line-height: 1.5; min-height: 36px; max-height: 120px; overflow-y: auto;
        scrollbar-width: none;
      }
      .input-shell textarea::placeholder { color: #999; }
      .input-shell textarea::-webkit-scrollbar { display: none; }
      .input-actions { display: flex; align-items: center; gap: 8px; margin-top: 4px; }
      .attach-btn {
        display: inline-flex; align-items: center; gap: 5px; border: 1px solid #e5e5e5; background: #fff;
        border-radius: 14px; padding: 4px 11px; font-size: 12px; color: #555; cursor: pointer; transition: background .15s, border-color .15s;
      }
      .attach-btn:hover { background: #f5f5f5; border-color: #d5d5d5; }
      .attach-btn svg { width: 12px; height: 12px; }
      .input-actions .spacer { flex: 1; }
      .input-row .btn.run, .input-row .btn.stop {
        width: 32px; height: 32px; min-width: 32px; padding: 0; border-radius: 50%;
        display: inline-flex; align-items: center; justify-content: center; font-size: 16px; line-height: 1;
      }
      .input-row .btn.stop { background: #c5221f; }
      .input-row .btn.stop:hover { background: #a91d1a; }
      /* 附件预览条：粘贴的图片缩略图/文件名 chip，发送前可单个移除 */
      .attach-bar { display: flex; flex-wrap: wrap; gap: 6px; padding: 10px 14px 0; background: #fafafa; }
      /* 待发送队列：执行中排队的消息，整行一条可单条撤回，头部可折叠/展开，回合结束自动补发 */
      .pending-bar { padding: 2px 2px 0; }
      .pending-bar .pb-list { padding-bottom: 4px; }
      .pending-bar .pb-head {
        display: flex; width: 100%; align-items: center; gap: 6px;
        border: none; background: #f5f6f8; border-radius: 6px; padding: 5px 10px;
        cursor: pointer; font-size: 12px; color: #666; text-align: left;
      }
      .pending-bar .pb-head:hover { background: #eef0f3; }
      .pending-bar .pb-arrow { font-size: 10px; color: #999; width: 10px; }
      .pending-bar .pb-count { color: #999; }
      .pending-bar .pb-list { display: flex; flex-direction: column; gap: 4px; margin-top: 4px; }
      .pending-bar.collapsed .pb-list { display: none; }
      .pending-bar.collapsed .pb-arrow { transform: rotate(-90deg); }
      .pending-chip {
        display: flex; align-items: center; gap: 6px; width: 100%;
        font-size: 12px; color: #555; background: #f5f6f8;
        border: 1px solid #e5e7eb; border-radius: 8px; padding: 4px 10px;
        box-sizing: border-box;
      }
      .pending-chip .txt { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: left; }
      .pending-chip button { border: none; background: none; cursor: pointer; color: #999; font-size: 13px; padding: 0; line-height: 1; flex-shrink: 0; }
      .pending-chip button:hover { color: #c5221f; }
      .pending-chip button.up:hover { color: #1a73e8; }
      .att {
        position: relative; display: inline-flex; align-items: center; gap: 4px; padding: 3px 6px;
        background: #fff; border: 1px solid #e2e2e2; border-radius: 8px; font-size: 12px; color: #555;
        max-width: 100%;
      }
      .att img { width: 42px; height: 42px; object-fit: cover; border-radius: 5px; display: block; }
      .att-name { max-width: 150px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .att-x { border: none; background: none; cursor: pointer; color: #999; font-size: 14px; line-height: 1; padding: 0 0 0 2px; }
      .att-x:hover { color: #c5221f; }
      .btn {
        border: none; background: #1a1a1a; color: #fff;
        border-radius: 10px; padding: 9px 18px; cursor: pointer; font-size: 14px; transition: background .15s;
      }
      .btn:hover { background: #333; }
      .btn:disabled { background: #bbb; cursor: not-allowed; }
      .btn.secondary { background: #fff; color: #333; border: 1px solid #ddd; }
      .btn.secondary:hover { background: #f2f2f2; }
      .menu { max-height: 220px; overflow-y: auto; border-top: 1px solid #f0f0f0; background: #fff; }
      .menu button {
        display: flex; width: 100%; gap: 8px; align-items: baseline; justify-content: space-between;
        padding: 8px 16px; border: none; background: none; cursor: pointer;
        text-align: left; font-size: 13px; color: #333;
      }
      .menu button:hover { background: #f5f5f5; }
      .menu button .l { flex: 0 1 70%; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .menu .g { flex: 1 1 30%; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #999; font-size: 12px; text-align: right; }
      .menu .head { padding: 6px 16px 2px; color: #999; font-size: 12px; }
      /* 选择类弹窗（提问卡/追问确认卡）：淡橙底衬+橙边，与普通信息区区分，一眼识别「需要用户决策」 */
      .qbox { border-top: 1px solid #f3ddb8; border-bottom: 1px solid #f3ddb8; padding: 8px 16px 10px; font-size: 13px; max-height: 40%; overflow-y: auto; background: #fff7ea; color: #333; }
      .cbox { border-top: 1px solid #f3ddb8; border-bottom: 1px solid #f3ddb8; padding: 8px 16px 10px; font-size: 13px; background: #fff7ea; color: #333; }
      .cbox .ct { margin: 2px 0 8px; }
      .qbox .qh { color: #8a94a6; font-size: 12px; margin: 4px 0 2px; }
      .qbox .qt { margin: 2px 0 6px; }
      .qbox .qopt, .cbox .qopt {
        display: block; width: 100%; text-align: left; margin: 0 0 6px; padding: 5px 10px; font-size: 12px;
        border: 1px solid #ddd; border-radius: 6px; background: #fff; cursor: pointer; color: #333;
      }
      .qbox .qopt.on { background: #1a1a1a; color: #fff; border-color: #1a1a1a; }
      .qbox .qin {
        width: 100%; box-sizing: border-box; padding: 5px 8px; font-size: 13px;
        border: 1px solid #ddd; border-radius: 6px; margin-bottom: 8px;
      }
      .qbox .qsub, .cbox .qsub {
        display: block; width: 100%; padding: 6px 0; font-size: 13px; cursor: pointer;
        border: none; border-radius: 6px; background: #1a1a1a; color: #fff;
      }
      .qbox .qsub:disabled { background: #bbb; cursor: not-allowed; }
      /* 提交+跳过并排：跳过为次要动作（白底描边），全部不选按推荐方案继续 */
      .qbox .qrow { display: flex; gap: 8px; margin-top: 2px; }
      .qbox .qrow .qsub { flex: 1; }
      .qbox .qrow .qskip { background: #fff; color: #666; border: 1px solid #ddd; }
      .qbox .qrow .qskip:disabled { background: #f5f5f5; color: #bbb; cursor: not-allowed; }
      .retry-mask { position: absolute; inset: 0; z-index: 20; background: rgba(255,255,255,.88); backdrop-filter: blur(2px); display: flex; align-items: center; justify-content: center; }
      .retry-card { width: min(280px, 86%); padding: 18px 16px; border: 1px solid #e5e5e5; border-radius: 8px; background: #fff; box-shadow: 0 8px 24px rgba(0,0,0,.12); text-align: center; }
      .retry-title { font-size: 14px; font-weight: 600; color: #333; margin-bottom: 6px; }
      .retry-desc { font-size: 12px; color: #888; line-height: 1.6; margin-bottom: 12px; }
      .retry-btn { min-width: 100px; padding: 7px 16px; border: none; border-radius: 6px; background: #1a1a1a; color: #fff; font-size: 13px; cursor: pointer; }
      .retry-btn:hover { background: #333; }
      /* 设置抽屉：复用 .sessbox 抽屉壳（全高右侧滑入），仅覆盖表单区留白 */
      .setbox .slist { padding: 10px 16px; font-size: 13px; }
      .setbox label { display: block; color: #999; font-size: 12px; margin: 6px 0 2px; }
      .setbox input, .setbox select, .setbox textarea { width: 100%; box-sizing: border-box; padding: 5px 8px; font-size: 13px; border: 1px solid #ddd; border-radius: 6px; font-family: inherit; background: #fff; color: #1a1a1a; color-scheme: light; }
      .setbox input[readonly], .setbox select:disabled { background: #f5f5f5; color: #888; cursor: not-allowed; }
      .setbox .row2 button:disabled { opacity: .45; cursor: not-allowed; }
      .setbox textarea { resize: vertical; min-height: 56px; }
      .setbox .row2 { display: flex; gap: 8px; margin-top: 8px; }
      .setbox .row2 button { flex: 1; padding: 6px 0; font-size: 13px; border-radius: 6px; cursor: pointer; }
      .setbox .save { border: none; background: #1a1a1a; color: #fff; }
      .setbox .clear { border: 1px solid #ddd; background: #fff; color: #666; }
      .setbox .diag { margin-top: 8px; color: #bbb; font-size: 11px; }
    </style>
    <div class="tab" title="展开 AI 助手"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 6 9 12 15 18"/></svg></div>
    <!-- 最小化态即顶部抽屉标签；点箭头展开右侧全高侧栏，最小化按钮收回标签 -->
    <div class="panel" hidden>
      <div class="edge" title="拖拽调整宽度"></div>
      <div class="grip" title="拖拽调整大小"></div>
      <div class="header">
        <span class="hleft">
          <span class="title">页面 AI 助手</span>
        </span>
        <span>
          <button class="newchat" title="新增会话">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
          </button>
          <button class="sessions" title="会话列表">
            <span class="dot"></span>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="18" x2="20" y2="18"/></svg>
          </button>
          <button class="settings" title="设置（Relay 地址 / Token / 工作区 / 智能等级 / 自定义 prompt）">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
          </button>
          <button class="collapse" title="最小化">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="5" y1="12" x2="19" y2="12"/></svg>
          </button>
        </span>
      </div>
      <div class="status-line">正在初始化…</div>
      <div class="steps"></div>
      <div class="qbox" hidden></div>
      <div class="cbox" hidden></div>
      <div class="setbox sessbox">
        <div class="shead"><button class="sback" title="返回">‹</button><span>设置</span></div>
        <div class="slist"></div>
      </div>
      <div class="menu" hidden></div>
      <div class="sessbox">
        <div class="shead"><button class="sback" title="返回">‹</button><span>会话列表</span></div>
        <div class="sfilter"><input class="ssearch" type="search" placeholder="筛选会话（标题 / ID）" /></div>
        <div class="slist"></div>
      </div>
      <div class="attach-bar" hidden></div>
      <div class="input-row">
        <div class="input-shell">
          <div class="pending-bar" hidden><button class="pb-head" type="button" title="折叠/展开待发送列表"><span class="pb-arrow">▾</span><span>待发送</span><span class="pb-count"></span></button><div class="pb-list"></div></div>
          <textarea rows="1" placeholder="发送消息，可通过 shift + enter 换行，输入 / 唤起命令（「记住：xxx」沉淀经验）"></textarea>
          <div class="input-actions">
            <button class="attach-btn" type="button" title="上传附件">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
              上传文件
            </button>
            <input type="file" class="file-pick" multiple hidden>
            <span class="spacer"></span>
            <button class="btn run" title="发送（Enter）">↑</button>
            <button class="btn stop" hidden title="停止">■</button>
          </div>
        </div>
      </div>
      <div class="retry-mask" hidden>
        <div class="retry-card">
          <div class="retry-title">失败请重试</div>
          <div class="retry-desc">与本地助手（relay）的连接已中断，自动重连已停止。</div>
          <button class="retry-btn" type="button">重试</button>
        </div>
      </div>
    </div>
  `;

  const $ = (sel) => shadow.querySelector(sel);
  const panel = $(".panel");
  // 折叠行命令式开关（0.10.13）：宿主页在 document 级 preventDefault 的 click 会吞掉 summary 的原生切换
  // （GitLab 等重前端页面可触发），面板内所有 details 一律手动翻转 open，不再依赖浏览器默认行为
  panel.addEventListener(
    "click",
    (e) => {
      const det = e.target instanceof Element && e.target.closest("summary")?.parentElement;
      if (det instanceof HTMLDetailsElement) {
        e.preventDefault();
        det.open = !det.open;
      }
    },
    true
  );
  const statusEl = $(".status-line");
  const retryMaskEl = $(".retry-mask");
  const retryBtnEl = $(".retry-btn");
  const stepsEl = $(".steps");
  const qboxEl = $(".qbox");
  const cboxEl = $(".cbox");
  const setboxEl = $(".setbox");
  const sessboxEl = $(".sessbox:not(.setbox)"); // 排除设置抽屉（.setbox 也带 sessbox 壳类，曾致会话列表渲染进「设置」标题下）
  const sessListEl = sessboxEl?.querySelector(".slist") ?? sessboxEl;
  const sessSearchEl = sessboxEl?.querySelector(".ssearch");
  const inputEl = $(".input-row textarea");
  const runBtn = $(".btn.run");
  const stopBtn = $(".btn.stop");
  const attachBar = $(".attach-bar");
  const pendingBar = $(".pending-bar");
  pendingBar.querySelector(".pb-head").addEventListener("click", () => {
    pendingCollapsed = !pendingCollapsed;
    renderPending();
  });

  // ---------- 附件：粘贴图片/文件 → 预览条 → 发送时上传落盘工作区，路径引用拼进任务文本 ----------
  let attach = []; // { file, name, img(blob 预览 URL，非图片为 null) }
  const ATTACH_MAX = 6; // 单条消息最多附件数（后端另有单文件 20MB 上限）
  function renderAttach() {
    attachBar.hidden = !attach.length;
    attachBar.replaceChildren();
    for (const a of attach) {
      const chip = document.createElement("div");
      chip.className = "att";
      if (a.img) {
        const im = document.createElement("img");
        im.src = a.img;
        im.alt = a.name;
        chip.appendChild(im);
      } else {
        const n = document.createElement("span");
        n.className = "att-name";
        n.textContent = a.name;
        n.title = a.name;
        chip.appendChild(n);
      }
      const x = document.createElement("button");
      x.className = "att-x";
      x.textContent = "×";
      x.title = "移除附件";
      x.addEventListener("click", () => {
        if (a.img) URL.revokeObjectURL(a.img);
        attach = attach.filter((v) => v !== a);
        renderAttach();
      });
      chip.appendChild(x);
      attachBar.appendChild(chip);
    }
  }
  function clearAttach() {
    for (const a of attach) if (a.img) URL.revokeObjectURL(a.img);
    attach = [];
    renderAttach();
  }
  // 附件入列共享：粘贴与「上传文件」按钮同走此路（超限提示、图片本地预览）
  function addAttachFiles(files) {
    for (const f of files) {
      if (attach.length >= ATTACH_MAX) {
        setStatus(`一次最多 ${ATTACH_MAX} 个附件`);
        break;
      }
      const img = f.type.startsWith("image/");
      attach.push({
        file: f,
        name: f.name || (img ? "粘贴图片.png" : "粘贴文件"),
        img: img ? URL.createObjectURL(f) : null,
      });
    }
    renderAttach();
  }
  inputEl.addEventListener("paste", (e) => {
    const files = [...(e.clipboardData?.items ?? [])]
      .filter((it) => it.kind === "file")
      .map((it) => it.getAsFile())
      .filter(Boolean);
    if (!files.length) return;
    e.preventDefault(); // 附件走预览条，文本内容不拦（无文件时保持系统粘贴行为）
    addAttachFiles(files);
  });
  $(".attach-btn").addEventListener("click", () => $(".file-pick").click());
  $(".file-pick").addEventListener("change", (e) => {
    addAttachFiles([...e.target.files]);
    e.target.value = ""; // 允许再次选择同一文件
  });
  async function uploadFile(file, taskId, modeId) {
    const cfg = await readCfg();
    // 多工作空间路由映射：新建任务（无 taskId）附件与 /task 同源，按当前路由命中目录；续聊以会话工作区为准不接管
    if (!taskId && cfg.workspaceMap)
      cfg.workspace = matchRoute(cfg.workspaceMap, normalizeLoc(location.pathname, location.hash)) ?? cfg.workspace;
    const q = new URLSearchParams({ filename: file.name || "" });
    if (taskId) q.set("taskId", String(taskId)); // 续聊：以会话工作区为准
    else q.set("workspace", cfg.workspace || "");
    const mode = normModeId(modeId || relayModeForTaskId(taskId) || resolveRelayModeId(cfg));
    const target = await relayTargetForMode(mode, cfg);
    if (!target.ready) throw new Error(target.hint || nativeConfigHint(cfg) || "原生模式未配置");
    const r = await fetch(`${target.baseURL}/upload?${q}`, {
      method: "POST",
      headers: target.token
        ? { authorization: `Bearer ${target.token}`, "x-relay-token": target.token }
        : {},
      body: file,
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d?.error?.message || `HTTP ${r.status}`);
    return { path: String(d.path ?? ""), abs: String(d.abs ?? "") };
  }
  // 发送前上传全部附件，返回拼进任务文本的路径引用块；全部成功才清预览条（失败保留可重试）
  async function flushAttachments(taskId, modeId) {
    if (!attach.length) return "";
    const lines = [];
    try {
      for (const a of attach) {
        const r = await uploadFile(a.file, taskId, modeId);
        lines.push(`- ${a.img ? "图片" : "文件"}（${a.name}）：${r.abs || r.path}`);
      }
    } catch (e) {
      const msg = String(e?.message ?? e);
      // 失败要显眼：告警黄（非致命，任务照常发送可重传）
      addStep(
        `附件上传失败：${msg}${
          /404|未知接口/.test(msg) ? "（本地 relay 版本过旧，重启 DSH web 服务后重试）" : ""
        }。附件已保留，可直接重发`,
        "warn",
      );
      return null;
    }
    clearAttach();
    return `\n\n[附件已保存，请用文件读取工具按以下路径逐个查看后结合内容处理任务]\n${lines.join("\n")}`;
  }

  // ---------- 待发送：任务执行中输入的消息排队暂存（可单条撤回），回合结束自动补发 ----------
  // 队列按会话隔离（多会话并行）：pendingQueue 始终指向当前显示会话的队列，切走的会话暂存、切回时恢复
  let pendingQueue = [];
  const pendingBySess = new Map(); // sessionId → 该会话切走时暂存的队列
  function stashPending(sessionId) {
    if (sessionId && pendingQueue.length) pendingBySess.set(sessionId, pendingQueue);
    pendingQueue = []; // 尚未建出会话（建任务 RTT 窗口）的排队没有归属，丢弃
  }
  function restorePending(sessionId) {
    pendingQueue = pendingBySess.get(sessionId) || [];
    renderPending();
  }
  let cmdEpoch = 0; // 切换会话递增：正在执行的旧会话批量命令据此中断后续步骤
  let autoFlush = false; // 自动补发进行中：绕过「执行中排队」判断（终态瞬间 stopBtn 可能尚未复位）
  let pendingCollapsed = false; // 待发送列表折叠态（面板重建后回到展开）
  function renderPending() {
    pendingBar.hidden = !pendingQueue.length;
    if (pendingBar.hidden) return;
    pendingBar.classList.toggle("collapsed", pendingCollapsed);
    pendingBar.querySelector(".pb-count").textContent = `（${pendingQueue.length} 条）`;
    const list = pendingBar.querySelector(".pb-list");
    list.replaceChildren();
    pendingQueue.forEach((t, i) => {
      const chip = document.createElement("span");
      chip.className = "pending-chip";
      const txt = document.createElement("span");
      txt.className = "txt";
      txt.textContent = t;
      txt.title = t;
      const del = document.createElement("button");
      del.textContent = "✕";
      del.title = "撤回这条待发送";
      del.addEventListener("click", () => {
        pendingQueue.splice(i, 1);
        renderPending();
      });
      const send = document.createElement("button");
      send.className = "up";
      send.textContent = "↑";
      send.title = "立即发送：中断当前回合，优先发出这条";
      send.addEventListener("click", async () => {
        const t = pendingQueue.splice(i, 1)[0];
        renderPending();
        inputEl.value = t;
        autoGrow();
        autoFlush = true; // 绕过「执行中排队」判断，否则又被送回队列
        try {
          if (!stopBtn.hidden) await stopRunningTurn(); // 回合未结束先停（等同点停止），消息立即提交新回合
          await run();
        } catch {
          /* 发送失败信息已由 run/stop 链路提示 */
        } finally {
          autoFlush = false;
        }
      });
      chip.append(txt, del, send);
      list.appendChild(chip);
    });
  }
  function flushNextPending() {
    if (!pendingQueue.length || inputEl.value.trim()) return; // 输入框被占用则不自动补发
    inputEl.value = pendingQueue.shift();
    renderPending();
    autoFlush = true;
    setTimeout(() => run().catch(() => {}).finally(() => { autoFlush = false; }), 400); // 等终态 UI 收敛后再补发，避免与前一轮收尾渲染抢帧
  }

  function setStatus(text) {
    statusEl.textContent =
      text.length > 160 ? `${text.slice(0, 160)}…（完整内容见步骤列表）` : text;
  }
  let isRunning = false; // 运行态镜像（0.10.28）：执行中的 user/message 回显与 DSH 注入不得触发收场（见 flushEnvelopeAnswer）
  function setRunning(running) {
    isRunning = running;
    runBtn.hidden = running;
    stopBtn.hidden = !running;
    // 输入框执行中保持可用：输入后 Enter 进入待发送队列，回合结束自动补发
  }
  let lastLocalSubmitAt = 0; // 本地最近一次提交时刻：刚提交（≤2s）的回显气泡不触发收场——新任务路径「已创建会话」行先于气泡落地，回显收场会把它折成「已完成，用时 1 秒（1 步）」幽灵条插在新气泡下、回合明明在跑（0.10.19 实测）；这些行留给回合终态一起折（用时/步数才真实）。回放回声无本地提交时刻，不受影响
  let curThink = null; // 最近一个思考块（0.10.26 起每段思考独立成块，此变量仅用于折叠登记回传）
  // （合并行状态已删 0.10.19）
  // 思考块与过程行统一实时显示在消息流（0.9.43，应用户要求按时间序一列混排，废除思考的离线归档管线），
  // 终态由 collapseProcess 统一收进「执行过程」折叠条（默认收起）
  let turnMdEl = null; // 本回合最近的平铺 md（仅用于 act-bar 管理：复制/用时条只留最后一段下方）
  // markdown 渲染：marked + DOMPurify（README 级：表格/嵌套列表/引用块等）；链接强制新标签打开
  DOMPurify.addHook("afterSanitizeAttributes", (node) => {
    if (node.tagName === "A") {
      node.setAttribute("target", "_blank");
      node.setAttribute("rel", "noopener");
    }
  });
  // 裸 URL 自动链接保护：先把未包链的裸 URL 包成 <...> 再交给 marked，
  // 防止 URL 里的 * _ 等字符被当 markdown 强调语法解析坏（复制出的链接变形失效）。
  // 跳过代码段（围栏/行内，split 捕获组奇数位）与已有 markdown 链接 ](...) 里的 URL
  function autolinkBareUrls(src) {
    return String(src)
      .split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g)
      .map((seg, i) =>
        i % 2
          ? seg
          : seg.replace(
              /(?<![\w"'=<(])https?:\/\/[^\s<>()\[\]{}"'「」『』《》〈〉（）【】。，；：！？、…—·]+(?<![.,;:!?'"。，；：！？、…])/g,
              (u) => `<${u}>`,
            ),
      )
      .join("");
  }
  // DOMPurify 默认 URI 白名单不含 file:，DSH 报告答案里的本地文件链接
  // （[📎🌐 xxx.xlsx](file:///C:/Users/...)）href 会被剥掉变成不可点的死文本
  // （0.10.22 用户对比截图反馈「链接没渲染」）→ 在默认正则基础上放行 file: 协议
  const ALLOWED_URI_REGEXP =
    /^(?:(?:(?:f|ht)tps?:|file:|mailto:|tel:|callto:|sms:|cid:|xmpp:|matrix:)|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i;
  function renderMd(src) {
    return DOMPurify.sanitize(marked.parse(autolinkBareUrls(String(src)), { breaks: true, gfm: true }), {
      ADD_ATTR: ["target"],
      ALLOWED_URI_REGEXP,
    });
  }
  // ---------- GenUI（```dsh-ui 围栏，@changfenhuang/dsh-genui 插件）----------
  // runtime 与预装资产由 relay 的 /plugins/@changfenhuang/dsh-genui/assets/ 提供（vendor 自 npm 0.15.0），
  // 面板 sandbox iframe 内渲染；echarts 图表/声明式组件（布局/展示/chart/本地交互）全保真，
  // mermaid/scene3d/map 按 spec 关键词懒加载对应资产，缺失时 runtime 自行降级提示
  function buildGenuiFrame(specText) {
    let spec;
    try {
      spec = JSON.parse(specText);
    } catch {
      return null; // 残缺/流式中的 spec → 保留原代码块
    }
    if (!spec || typeof spec !== "object" || !Array.isArray(spec.items)) return null;
    const locale = (navigator.language || "zh").toLowerCase().startsWith("zh") ? "zh" : "en";
    const base = `${resolvePanelBase() || `${String(relayBase).replace(/\/+$/, "")}/`}plugins/@changfenhuang/dsh-genui/assets`;
    const s = specText; // 关键词命中才加载重型引擎资产（mermaid 3.4MB/three/maplibre）
    const assetScripts = [
      "icons",
      "echarts-core",
      "echarts-full",
      ...(s.includes("mermaid") ? ["mermaid"] : []),
      ...(s.includes("three") || s.includes("scene3d") ? ["three"] : []),
      ...(s.includes("maplibre") || s.includes('"map"') ? ["maplibre"] : []),
      "standalone-runtime",
    ]
      .map((n) => `<script src="${base}/${n}.js"><\/script>`)
      .join("\n");
    const boot = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0;background:#fff;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
#genui-root{padding:8px}
#genui-err{display:none;padding:8px;font-size:12px;color:#8a8f99}
</style></head><body>
<div id="genui-root"></div><div id="genui-err"></div>
${assetScripts}
<script>
(function(){
  var spec = ${JSON.stringify(spec).replace(/</g, "\\u003c")};
  var root = document.getElementById("genui-root");
  function report(){ try{ parent.postMessage({type:"genui-height",h:document.documentElement.scrollHeight},"*"); }catch(e){} }
  function fail(msg){
    root.style.display="none";
    var err=document.getElementById("genui-err");
    err.style.display="block";
    err.textContent="此 GenUI 组件需图形引擎支持，请在 DSH web UI 查看完整渲染（"+msg+"）";
    report();
  }
  try{
    if(!window.__GenuiStandalone__) return fail("runtime 未加载，请确认 relay 已启动");
    window.__GenuiStandalone__.mount(root,{format:"dsh-genui",version:1,spec:spec,presentation:{locale:${JSON.stringify(locale)},theme:"light"}});
    new MutationObserver(function(){ setTimeout(report,60); }).observe(document.body,{subtree:true,childList:true});
    setTimeout(report,300);
  }catch(e){ fail(e&&e.message||String(e)); }
})();
<\/script></body></html>`;
    const f = document.createElement("iframe");
    f.className = "genui-frame";
    f.setAttribute("sandbox", "allow-scripts"); // 无 allow-same-origin：spec 与宿主页完全隔离
    f.srcdoc = boot;
    f.style.height = "200px";
    return f;
  }
  // 复制到剪贴板：clipboard API 优先；内网 http 页面非安全上下文不可用，退回 execCommand（弃用警告
  // 可忽略——它是唯一能覆盖非安全上下文的同步回退，两处复制按钮共用）
  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
  }

  // file:// 链接点击 = 复制完整磁盘路径（0.10.22）：浏览器禁止 http 页面跳转本地文件，
  // href 修好后点击也只是静默无反应 → 按附件 chip 的既定交互改为复制路径（file:///C:/a/b.xlsx → C:\a\b.xlsx）
  stepsEl.addEventListener("click", async (e) => {
    const a = e.target?.closest?.('a[href^="file:"]');
    if (!a) return;
    e.preventDefault();
    let p = a.getAttribute("href") ?? "";
    try {
      p = decodeURI(p);
    } catch {
      /* 含非法转义序列时保留原样 */
    }
    await copyText(p.replace(/^file:\/\/\/([A-Za-z]:)\//, "$1\\").replaceAll("/", "\\"));
    const old = a.title;
    a.title = "已复制路径";
    setTimeout(() => (a.title = old), 1200);
  });

  function addUserBubble(text) {
    // 用户输入：右侧深色气泡（轻量混排，其余事件仍是日志行）；附件路径块不原样回显，图形化为缩略图/文件 chip
    curThink = null;
    const el = document.createElement("div");
    el.className = "step me";
    const attBlock = text.match(/\n?\[附件已保存[^\]]*\]\n((?:- .+(?:\n|$))+)/);
    if (!attBlock) {
      el.textContent = text;
    } else {
      el.textContent = text.slice(0, attBlock.index).trim() || "（附件）";
      const row = document.createElement("div");
      row.className = "att-row";
      for (const line of attBlock[1].trim().split("\n")) {
        const mm = line.match(/^- (?:图片|文件)（(.+?)）：(.+)$/);
        if (!mm) continue;
        const [, name, p] = mm;
        const rel = `dsh-relay-uploads/${String(p).split(/[\\/]/).pop()}`; // 上传端点固定目录，从任意路径形态还原相对路径
        // 统一链接式 chip（缩略图依赖 /file 端点时序常破图，弃用）：图片 🖼 点击新窗口看原图，文件 📄 点击复制路径
        const chip = document.createElement("a");
        chip.className = "fchip";
        chip.textContent = `${/\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i.test(rel) ? "🖼" : "📄"} ${name}`;
        chip.title = `${name}（${p}）`;
        if (/\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i.test(rel)) {
          chip.href = "javascript:void(0)";
          chip.addEventListener("click", () => {
            readCfg().then((cfg) => {
              const t = cfg.relayTarget;
              if (!t?.ready) return;
              openPanelWindow(
                `${t.baseURL}/file?taskId=${activeTaskId}&p=${encodeURIComponent(rel)}&token=${encodeURIComponent(t.token ?? "")}`,
                "_blank",
              );
            });
          });
        } else {
          chip.addEventListener("click", () => {
            navigator.clipboard?.writeText(p).catch(() => {});
            chip.title = `${name}（已复制路径）`;
          });
        }
        row.appendChild(chip);
      }
      el.appendChild(row);
    }
    stepsEl.appendChild(el);
    const meTime = document.createElement("div"); // 气泡下开始时间（DSH 同款）
    meTime.className = "me-time";
    meTime.textContent = new Date().toTimeString().slice(0, 5);
    const meCopy = document.createElement("button"); // 时间右侧复制 icon（DSH 同款）：点击复制本条用户消息
    meCopy.className = "me-copy";
    meCopy.title = "复制";
    meCopy.setAttribute("aria-label", "复制");
    meCopy.innerHTML =
      '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
  // 复制到剪贴板：clipboard API 优先（copyText 内含 http 页 execCommand 回退）
  meCopy.addEventListener("click", async () => {
    await copyText(text);
    meCopy.title = "已复制";
    setTimeout(() => (meCopy.title = "复制"), 1200);
  });
    meTime.appendChild(meCopy);
    stepsEl.appendChild(meTime);
    if (liveLine) stepsEl.appendChild(liveLine); // 回显气泡压位：提交时先挂出的占位行（append 在上一回合答案后）挪到本气泡下方——占位行只属于本回合，永远待在气泡下面
    stepsEl.scrollTop = stepsEl.scrollHeight;
    // 上一回合残局收场（可见过程行折进折叠条、思考归档重置、平铺 md 追踪重置）：
    // 折叠条锚点取「行前最近气泡」（collapseProcess 内），落位只属行所属回合，
    // 与本气泡入列先后无关；此处顺序仅影响收条时机
    if (Date.now() - lastLocalSubmitAt > 2000) collapseProcess(); // 上一回合残局收场（仅回放/非刚提交场景，见 lastLocalSubmitAt 注释）
    turnMdEl = null; // 新回合重置上一回合的平铺 md 追踪（其结果保持平铺）
    return el; // 0.9.49：回传元素供 native 渲染登记（surfaceOp replace 折叠按 journal seq 定位删除）
  }
  // native 用户消息气泡（0.9.48）：DSH 原生 user/message 事件渲染——正文走 addUserBubble，
  // 结构化附件（attachmentId 引用，非磁盘路径）图形化为链接 chip：只出附件名不渲染缩略图（0.10.49
  // 对齐 DSH，用户要求），悬停 title 显示完整附件名，点击经 /attachment 代理下载（dl=1 强制 attachment）；
  // img/a 标签带不了 Authorization，token 由 readCfg 点击时取
  function attChipEl(att) {
    const chip = document.createElement("a");
    chip.className = "fchip";
    const label = String(att.name ?? (att.kind === "image" ? "图片" : "文件"));
    chip.href = "javascript:void(0)";
    chip.title = label; // 悬停看完整附件名
    const isImg = att.kind === "image";
    chip.textContent = `${isImg ? "🖼" : "📄"} ${label}`;
    chip.addEventListener("click", () => {
      readCfg().then((cfg) => {
        const q = new URLSearchParams({
          taskId: String(activeTaskId ?? ""),
          k: isImg ? "image" : "file",
          u: String(att.attachmentId),
          b: String(att.bytes ?? 0),
          n: label,
        });
        if (isImg) {
          q.set("m", String(att.mediaType ?? "image/png"));
          q.set("w", String(att.width ?? 0));
          q.set("h", String(att.height ?? 0));
        }
        q.set("dl", "1"); // 下载模式（需 relay ≥0.10.49；旧 relay 忽略此参数降级为新窗口看图）
        const t = cfg.relayTarget;
        if (!t?.ready) return;
        q.set("token", String(t.token ?? ""));
        openPanelWindow(
          `${t.baseURL}/attachment?${q.toString()}`,
          "_blank",
        );
      });
    });
    return chip;
  }
  function addUserBubbleNative(data) {
    const msg = data?.message ?? data ?? {};
    const blocks = Array.isArray(msg.content) ? msg.content : [];
    const text = blocks
      .filter((b) => b?.type === "text")
      .map((b) => String(b.text ?? ""))
      .join("")
      .replace(/【dsh-relay 档位提示】[\s\S]*?【\/dsh-relay 档位提示】/g, "")
      .trim();
    const atts = blocks
      .filter((b) => b?.attachment?.attachmentId)
      .map((b) => ({ kind: b.type === "file" ? "file" : "image", ...b.attachment }));
    addUserBubble(text || (atts.length ? "（附件）" : ""));
    const bubble = [...stepsEl.children].reverse().find((el) => el.classList.contains("me"));
    if (!atts.length) return bubble; // 0.9.49：无附件也回传气泡元素（折叠登记用）
    if (!bubble) return null;
    const row = document.createElement("div");
    row.className = "att-row";
    for (const att of atts) row.appendChild(attChipEl(att));
    bubble.appendChild(row);
  }
  // 提问卡回答（选项气泡，0.11.45）：对齐 DSH QuestionReplyView——保留右侧用户气泡，气泡内按「题干（次要色）+ 答案」展示。
  // 数据双兼容：relay 合成 question-reply（source 带 questions/answers）与 DSH journal user-question-reply（正文为 JSON）。
  function questionReplyOf(nd) {
    const msg = nd?.message ?? nd ?? {};
    const src = msg.source && typeof msg.source === "object" ? msg.source : {};
    const kind = String(src.kind ?? "");
    if (kind !== "question-reply" && kind !== "user-question-reply") return null;
    const blocks = Array.isArray(msg.content) ? msg.content : [];
    const text = blocks
      .filter((b) => b?.type === "text")
      .map((b) => String(b.text ?? ""))
      .join("")
      .trim();
    let rawQ = Array.isArray(src.questions) ? src.questions : [];
    let rawA = Array.isArray(src.answers) ? src.answers : [];
    if (!rawQ.length) {
      try {
        const v = JSON.parse(text);
        if (v && typeof v === "object" && Array.isArray(v.questions)) {
          rawQ = v.questions;
          rawA = Array.isArray(v.answers) ? v.answers : [];
        }
      } catch {
        /* 非 JSON 正文（旧事件/纯文本）：按原文本气泡显示 */
      }
    }
    const questions = [];
    for (const q of rawQ) {
      if (!q || typeof q.id !== "string" || typeof q.question !== "string") continue;
      questions.push({ id: q.id, question: q.question, ...(typeof q.header === "string" ? { header: q.header } : {}) });
    }
    const answers = [];
    for (const a of rawA) {
      if (!a || typeof a.id !== "string" || !Array.isArray(a.selected)) continue;
      answers.push({
        id: a.id,
        selected: a.selected.filter((x) => typeof x === "string"),
        ...(typeof a.custom === "string" ? { custom: a.custom } : {}),
      });
    }
    if (!questions.length && !text) return null;
    return { questions, answers, text };
  }
  // 单题答案值：已选项 + 非空自定义答案（DSH replyAnswerValues 同口径）
  function questionReplyValues(qr, id) {
    const a = qr.answers.find((x) => x.id === id);
    const custom = a?.custom?.trim() ?? "";
    return [...(a?.selected ?? []), ...(custom ? [custom] : [])];
  }
  // 复制文本：与 DSH replyClipboardText 同口径（题头 — 题干换行 回答：选项），无结构时回退原文
  function questionReplyClipboard(qr) {
    if (!qr.questions.length) return qr.text;
    return qr.questions
      .map((q) => {
        const vals = questionReplyValues(qr, q.id);
        const heading = q.header && q.header !== q.question ? `${q.header} — ${q.question}` : q.question;
        const answer = vals.length ? `回答：${vals.join(", ")}` : "已跳过";
        return `${heading}\n${answer}`;
      })
      .join("\n\n");
  }
  function addQuestionReplyBubble(qr, ts) {
    curThink = null;
    const el = document.createElement("div");
    el.className = "step me q-reply";
    if (!qr.questions.length) {
      el.textContent = qr.text;
    } else {
      const dl = document.createElement("dl");
      dl.className = "qr-list";
      for (const q of qr.questions) {
        const item = document.createElement("div");
        item.className = "qr-item";
        const dt = document.createElement("dt");
        dt.className = "qr-q";
        if (q.header && q.header !== q.question) {
          const h = document.createElement("span");
          h.className = "qr-h";
          h.textContent = q.header;
          dt.appendChild(h);
        }
        const qt = document.createElement("span");
        qt.textContent = q.question;
        dt.appendChild(qt);
        const dd = document.createElement("dd");
        dd.className = "qr-a";
        const vals = questionReplyValues(qr, q.id);
        dd.textContent = vals.length ? vals.join(", ") : "已跳过";
        item.append(dt, dd);
        dl.appendChild(item);
      }
      el.appendChild(dl);
    }
    stepsEl.appendChild(el);
    const meTime = document.createElement("div");
    meTime.className = "me-time";
    meTime.textContent = new Date(ts || Date.now()).toTimeString().slice(0, 5);
    const meCopy = document.createElement("button");
    meCopy.className = "me-copy";
    meCopy.title = "复制";
    meCopy.setAttribute("aria-label", "复制");
    meCopy.innerHTML =
      '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
    meCopy.addEventListener("click", async () => {
      await copyText(questionReplyClipboard(qr));
      meCopy.title = "已复制";
      setTimeout(() => (meCopy.title = "复制"), 1200);
    });
    meTime.appendChild(meCopy);
    stepsEl.appendChild(meTime);
    if (liveLine) stepsEl.appendChild(liveLine); // 占位行动态行仍留在流程末尾
    stepsEl.scrollTop = stepsEl.scrollHeight;
    return el;
  }
  // 回合尾产物文件卡行（0.10.24，0.10.27 收窄）：仅「已创建」新文件 + present 显式交付（不要「已编辑」
  // 中间文件），由 finalizeTurnEnd 等内容稳定后插在最终回答段之后（用户要求：文件列表放对话后面）。
  // 带磁盘 path 的走 /file 代理新窗口打开；仅附件引用的走 /attachment 下载
  function diffStat(diffs) {
    // meta.diffs 无官方形状文档（实测 create 时为 []）：兼容数字字段与 "+66 -0" 字符串两种形态，取不到就空
    if (!Array.isArray(diffs) || !diffs.length) return "";
    let add = 0;
    let del = 0;
    let any = false;
    for (const x of diffs) {
      const m = typeof x === "string" ? x.match(/\+(\d+)\s*\D*-(\d+)/) : null;
      const a = m ? +m[1] : (x?.additions ?? x?.added ?? x?.insertions);
      const r = m ? +m[2] : (x?.deletions ?? x?.removed ?? x?.minusLines);
      if (Number.isFinite(a) || Number.isFinite(r)) {
        any = true;
        add += Number(a) || 0;
        del += Number(r) || 0;
      }
    }
    return any ? ` +${add} -${del}` : "";
  }
  function addDelivRow(files) {
    if (!Array.isArray(files) || !files.length) return null;
    const div = document.createElement("div");
    div.className = "step deliv"; // deliv：collapseProcess 白名单外，常驻回答下方不折叠
    const row = document.createElement("div");
    row.className = "att-row";
    for (const f of files) {
      if (!f) continue;
      const label = String(f.name ?? f.path ?? "文件").split(/[\\/]/).pop() || "文件";
      const chip = document.createElement("a");
      chip.className = "fchip";
      const nm = document.createElement("span");
      nm.textContent = `📄 ${label}`; // 0.10.54：icon 统一 file 图标，不再按扩展名区分
      chip.appendChild(nm);
      const ds = diffStat(f.diffs);
      if (ds) {
        const dEl = document.createElement("span");
        dEl.className = "diff";
        dEl.textContent = ds;
        chip.appendChild(dEl);
      }
      const att = f.att;
      if (att?.attachmentId) {
        // 仅附件引用（无磁盘路径）：经 /attachment 代理下载
        chip.href = "javascript:void(0)";
        chip.addEventListener("click", () => {
          readCfg().then((cfg) => {
            const q = new URLSearchParams({
              taskId: String(activeTaskId ?? ""),
              k: "file",
              u: String(att.attachmentId),
              b: String(att.bytes ?? 0),
              n: label,
            });
            const t = cfg.relayTarget;
            if (!t?.ready) return;
            q.set("token", String(t.token ?? ""));
            openPanelWindow(`${t.baseURL}/attachment?${q.toString()}`, "_blank");
          });
        });
      } else if (f.path) {
        // 所有本地文件（含图片）一律点击下载（/file dl=1 下载模式，任意扩展强制 attachment）；
        // 文件列表不做内联预览（0.10.43 用户要求撤掉缩略图），点击即下载原图/原文件
        chip.href = "javascript:void(0)";
        chip.title = String(f.path) + (f.desc ? `\n${f.desc}` : "");
        chip.addEventListener("click", () => {
          readCfg().then((cfg) => {
            const t = cfg.relayTarget;
            if (!t?.ready) return;
            openPanelWindow(
              `${t.baseURL}/file?taskId=${activeTaskId}&p=${encodeURIComponent(String(f.path))}&dl=1&token=${encodeURIComponent(t.token ?? "")}`,
              "_blank",
            );
          });
        });
      } else {
        chip.querySelector(".diff")?.remove(); // 无落盘路径的兜底 chip：不带增删统计
      }
      row.appendChild(chip);
    }
    div.appendChild(row);
    return div; // 由 finalizeTurnEnd 落位（插最终回答段之后），不直接入流
  }
  // ---------- 原生事件渲染辅助（0.9.49，P1）----------
  // jsEls：DSH journal seq（信封 js 字段）→ 已渲染元素。surfaceOp replace 折叠的映射基础——
  // journal seq 空间与 relay 本地 seq 不同，折叠区间 [startSeq,endSeq] 是 journal seq
  let jsEls = [];
  let lastTodoEl = null; // todo/write latest-wins：新卡直接替换旧卡
  const cmdEls = new Map(); // commandId → 横幅行（run 建、done 原地更新）
  function regJsEl(js, el) {
    if (typeof js !== "number" || !el) return;
    if (jsEls.length > 500) jsEls = jsEls.filter((r) => r.el.isConnected); // 防长会话无限增长
    jsEls.push({ js, el });
  }
  // 压缩折叠（0.9.49）：compaction 摘要落在紧随其后的 user/message 的 surfaceOp:{op:'replace',startSeq,endSeq}
  // 上——删除区间内已渲染元素并插「历史已压缩」标记；不实现此折叠压缩后历史会重复
  function applySurfaceOp(ev) {
    const op = ev.surfaceOp;
    if (!op || op === "append" || op?.op !== "replace") return;
    const inRange = jsEls.filter((r) => r.js >= op.startSeq && r.js <= op.endSeq && r.el.isConnected);
    if (!inRange.length) return;
    const marker = document.createElement("div");
    marker.className = "step compacted";
    marker.textContent = "— 此前历史已压缩 —";
    inRange[0].el.before(marker);
    for (const r of inRange) r.el.remove();
    jsEls = jsEls.filter((r) => !(r.js >= op.startSeq && r.js <= op.endSeq));
  }
  // 会话切换/新会话清空消息流时同步重置登记态（jsEls 里的旧元素已离场，残留只会白占内存）
  function resetNativeRenderState() {
    jsEls = [];
    lastTodoEl = null;
    cmdEls.clear();
  }
  // todo/write 清单卡（latest-wins）：整列表快照直接换新卡，完成数进标题
  function addTodoCard(todos) {
    if (!Array.isArray(todos) || !todos.length) return null;
    if (lastTodoEl?.isConnected) lastTodoEl.remove();
    const div = document.createElement("div");
    div.className = "step todo-card";
    const title = document.createElement("div");
    title.className = "todo-title";
    title.textContent = `待办清单（${todos.filter((t) => t?.status === "completed").length}/${todos.length}）`;
    div.appendChild(title);
    for (const t of todos) {
      const row = document.createElement("div");
      row.className = `todo-item ${t?.status === "completed" || t?.status === "in_progress" ? t.status : "pending"}`;
      row.textContent = `${t?.status === "completed" ? "✓" : t?.status === "in_progress" ? "▸" : "○"} ${String(t?.content ?? "")}`;
      div.appendChild(row);
    }
    stepsEl.appendChild(div);
    stepsEl.scrollTop = stepsEl.scrollHeight;
    lastTodoEl = div;
    return div;
  }
  // 命令横幅行：command/run 建行，command/done 原地更新结果（按 commandId 配对，与 tool/call↔result 同构）
  function addCmdLine(type, nd) {
    const id = String(nd?.commandId ?? "");
    if (!id) return null;
    let el = cmdEls.get(id);
    if (type === "command/run") {
      if (el?.isConnected) return el; // 重复 run 忽略
      el = document.createElement("div");
      el.className = "step cmd-line";
      el.textContent = `⌘ /${String(nd.name ?? "")}${nd.args ? ` ${String(nd.args)}` : ""}`;
      stepsEl.appendChild(el);
      cmdEls.set(id, el);
      stepsEl.scrollTop = stepsEl.scrollHeight;
      return el;
    }
    if (!el?.isConnected) return null;
    const text = String(nd.text ?? "").replace(/\s+/g, " ").trim();
    el.textContent = `${el.textContent}${text ? ` — ${nd.kind === "error" ? "失败" : "完成"}：${text}` : nd.kind === "error" ? " — 失败" : " — 完成"}`;
    el.classList.toggle("err-line", nd.kind === "error");
    return el;
  }
  // 灰色系统提示行（llm/retry 等运维事件）：低调单行，不进回合交付
  function addSysLine(text) {
    const div = document.createElement("div");
    div.className = "step notice";
    div.textContent = text;
    stepsEl.appendChild(div);
    parkLiveLine(); // 占位行压回流末尾续跳（0.10.28：全程不灭）
    stepsEl.scrollTop = stepsEl.scrollHeight;
    return div;
  }
  // 过程行内联图片识别（0.9.47）：工具输出的 ![alt](<本地图>) 与 DSH [说明]<本地图.扩展名> 标记。
  // 图片随过程行以纯文本打印是「DSH web 有图、面板只有 raw 文本」差评的直接来源
  const STEP_IMG_MD_RE = /!\[[^\]]*\]\(\s*<?[^()\s]+>?[^()]*\)/;
  const STEP_IMG_DSH_RE = /\[[^\]]*\]<[^<>]+\.(?:png|jpe?g|gif|webp|bmp|avif|svg)>/i;
  function extractStepImages(text) {
    // 无图片特征原样返回 null（纯文本路径零开销）；[说明]<图片路径> 改写为标准 md 图片，
    // 仅认图片扩展名防误伤普通 <url> 引用；![alt](<path>) 本就是合法 md 不需要改写
    if (!STEP_IMG_MD_RE.test(text) && !STEP_IMG_DSH_RE.test(text)) return null;
    return text.replace(/\[([^\]]*)\]<([^<>]+\.(?:png|jpe?g|gif|webp|bmp|avif|svg))>/gi, (_m, d, p) => `![${d || "图"}](${p})`);
  }
  // 深度求索占位行（0.10.13）：续聊提交成功但首个可见事件未到时显示，原地刷新用时；
  // 任何可见渲染（addStep）或回合收尾（collapseProcess）到达即让位——思考/工具/回答/报错全走 addStep，单一钩子覆盖
  let liveLine = null;
  let liveT0 = 0;
  function ensureLiveLine() {
    killLiveLine();
    liveT0 = Date.now();
    liveLine = document.createElement("div");
    liveLine.className = "step live";
    stepsEl.appendChild(liveLine);
    stepsEl.scrollTop = stepsEl.scrollHeight;
    tickLiveLine();
    liveLine._timer = setInterval(tickLiveLine, 1000);
  }
  function tickLiveLine() {
    if (liveLine) {
      const s = Math.max(1, Math.round((Date.now() - liveT0) / 1000));
      liveLine.textContent = `🤿 深度求索中，用时 ${s < 60 ? `${s} 秒` : `${Math.floor(s / 60)}分${s % 60}秒`} …`;
    }
  }
  function killLiveLine() {
    if (!liveLine) return;
    clearInterval(liveLine._timer);
    liveLine.remove();
    liveLine = null;
  }
  // 求索占位行全程不灭（0.10.28 用户反馈：执行中任何时刻都要有「活着」的动态行，防长工具静默期
  // ——如 browser_* 120s 超时重试——被误读为页面卡死）。新内容入流后把占位行挪回流末尾续跳，回合终态才清除
  function parkLiveLine() {
    if (!liveLine) return;
    stepsEl.appendChild(liveLine);
    stepsEl.scrollTop = stepsEl.scrollHeight;
  }
  function addStep(text, isError = false, md = false) {
    if (!isError && /^(思考：|模型推理中…)/.test(text)) {
      // 每段思考独立成块（0.10.26 用户反馈：不要全攒进同一块里滚雪球，要一段一段独立往下排）
      const det = document.createElement("details");
      det.className = "think";
      det.open = true; // 思考默认展开（0.10.17）：实时可读；回合结束折进折叠条后随折叠条收起，无叠卷影响
      const sum = document.createElement("summary");
      sum.textContent = "思考";
      const body = document.createElement("div");
      body.className = "think-body";
      const line = document.createElement("div");
      line.textContent = text.replace(/^思考[：:]\s*/, "");
      body.appendChild(line);
      det.append(sum, body);
      stepsEl.appendChild(det); // 思考块实时入流（0.9.43）：与执行行按到达顺序混排，执行中即可展开看
      parkLiveLine(); // 占位行压回流末尾续跳（0.10.28：全程不灭）
      stepsEl.scrollTop = stepsEl.scrollHeight;
      curThink = det;
      return curThink; // 回传块元素供折叠登记（0.9.49）
    }
    curThink = null;
    const div = document.createElement("div");
    const procMd = md === "proc"; // 过程 md（0.9.47）：走渲染管线显示图片，但保持过程行折叠语义、不占回合交付位
    div.className = isError === "warn" ? "step warn" : isError ? "step err" : md && !procMd ? "step md" : "step";
    stepsEl.appendChild(div); // 过程行执行中实时逐条可见（0.9.41），终态由 collapseProcess 收进折叠条
    parkLiveLine(); // 占位行压回流末尾续跳（0.10.28：全程不灭）
    if (md) {
      // md 回复一旦平铺就永久保持平铺（0.8.14 回退 0.7.73 的中间结果归档：
      // 复合信息场景——先文字回答、中间跑工具/思考、再续内容——旧答案被误折进
      // 「执行过程」折叠条，用户明确要求答案不折叠；折叠条只装过程行
      if (!procMd) {
        if (turnMdEl?.isConnected) {
          turnMdEl.nextElementSibling?.classList.contains("act-bar") &&
            turnMdEl.nextElementSibling.remove(); // 旧 md 的复制/用时条作废（用时是整回合口径，条只留最后一段下方）
        }
        turnMdEl = div;
      }
      // 首选：DSH 原版渲染核心（按需加载 core 产物）；失败/不可用降级 marked 轻量管线
      renderAnswerInto(div, text);
    } else {
        // 过程行内联图片（0.9.47）：含图片标记的过程行走 md 管线渲染真实图片（可折叠），
        // 不再打印 raw markdown；「回复：」是 DSH 流式 echo（残缺片段），保持文本——
        // 完整图片由被顶掉的中间 answer 落过程步骤兜底（见 pollLoop 回合交付缓冲）
        const withImgs = /^回复：/.test(text) ? null : extractStepImages(text);
        if (withImgs != null) {
          prewriteMdImages(withImgs)
            .catch(() => withImgs)
            .then((t) =>
              renderMdCore(div, t).catch(() => {
                if (div.isConnected && !div.textContent.trim()) renderMdLegacy(div, t, "渲染流程异常");
              }),
            )
            .finally(() => rewriteLocalImgs(div).catch(() => {}));
        } else div.textContent = text;
      }
    stepsEl.scrollTop = stepsEl.scrollHeight;
    return div; // 0.9.49：回传元素供 native 渲染登记
  }
  // 最终回答 md 渲染（addStep 与适配器流式收尾共用；流式预览用 marked，落定走渲染核心）
  function renderAnswerInto(div, text) {
    invalidateStreamPreview(div); // 取消仍在途的流式预览异步渲染，避免回写覆盖渲染核心结果
    return prewriteMdImages(text)
      .catch(() => text)
      .then((t) =>
        renderMdCore(div, t)
          .catch((e) => {
            // 渲染流程自身异常（理论上内部已兜底，此处防漏网之鱼静默丢内容）
            console.warn("[dsh-assistant] 渲染流程异常，降级 marked：", e);
            if (div.isConnected && !div.textContent.trim()) renderMdLegacy(div, t, "渲染流程异常");
          })
          .finally(() => rewriteLocalImgs(div).catch(() => {})),
      );
  }
  // 统一标准流协议（0.11.25）：流式预览按事件自身 stream.id 原位覆盖（delta）并在 final/abort 收尾
  let streamAnsEl = null;
  let streamAnsLast = "";
  let streamAnsTimer = 0;
  let streamAnsRec = null;
  let streamThinkEl = null; // 无 stream 元数据的旧式增量兼容
  const streamPreviewEls = new Map(); // stream.id → { kind: "think" | "text", el, last }
  // 流式正文预览异步渲染令牌（按元素）：同一元素只允许最后一次异步结果落地，收尾/核心重排时失效旧任务
  let streamPreviewRenderSeq = 0;
  const streamPreviewTokens = new WeakMap();
  function invalidateStreamPreview(el) {
    if (!el) return;
    streamPreviewTokens.set(el, ++streamPreviewRenderSeq);
  }
  // 流式阶段同样展示 Markdown 图片/本地链接：先预改写本地路径与 /img 地址，再走 marked 轻量渲染，
  // 渲染后补图片失败兜底与纯文本图片路径（收尾仍由 flushEnvelopeAnswer 走 DSH 渲染核心重排）
  function renderStreamAnswerPreview(target, text) {
    if (!target) return;
    const my = ++streamPreviewRenderSeq;
    streamPreviewTokens.set(target, my);
    prewriteMdImages(text)
      .catch(() => text)
      .then((t) => {
        if (streamPreviewTokens.get(target) !== my || !target.isConnected) return;
        renderMdLegacy(target, t);
        rewriteLocalImgs(target).catch(() => {});
        appendAnswerPathImages(target, text);
        if (target.isConnected) stepsEl.scrollTop = stepsEl.scrollHeight;
      });
  }
  function upsertThinkPreview(streamId, text, { final: isFinal = false, ev } = {}) {
    let rec = streamId ? streamPreviewEls.get(streamId) : null;
    let el = rec?.el?.isConnected ? rec.el : null;
    if (!el && !streamId && streamThinkEl?.isConnected) el = streamThinkEl;
    if (!el) {
      el = addStep("思考：" + text);
      if (streamId) streamPreviewEls.set(streamId, { kind: "think", el });
      else streamThinkEl = el;
    } else {
      const lineEl = el.querySelector(".think-body > div") || el.querySelector(".think-body");
      if (lineEl && lineEl.textContent !== text) lineEl.textContent = text;
      curThink = el;
      parkLiveLine();
      stepsEl.scrollTop = stepsEl.scrollHeight;
    }
    if (isFinal) {
      if (streamId) streamPreviewEls.delete(streamId);
      else streamThinkEl = null;
      regJsEl(ev?.js, el);
    }
    return el;
  }
  function updateStreamAnswer(text, streamId = "") {
    let rec = streamId ? streamPreviewEls.get(streamId) : null;
    if (!rec || !rec.el?.isConnected) {
      curThink = null;
      if (!streamId && streamAnsEl?.isConnected) {
        rec = streamAnsRec || { kind: "text", el: streamAnsEl, last: streamAnsLast };
      } else {
        if (turnMdEl?.isConnected && turnMdEl !== streamAnsEl) {
          turnMdEl.nextElementSibling?.classList.contains("act-bar") &&
            turnMdEl.nextElementSibling.remove();
        }
        const div = document.createElement("div");
        div.className = "step md";
        stepsEl.appendChild(div);
        parkLiveLine();
        turnMdEl = div;
        rec = { kind: "text", el: div, last: "" };
        if (streamId) streamPreviewEls.set(streamId, rec);
      }
    }
    streamAnsEl = rec.el;
    streamAnsRec = rec;
    if (rec.last === text) return;
    rec.last = text;
    streamAnsLast = text;
    if (streamAnsTimer) return;
    streamAnsTimer = setTimeout(() => {
      streamAnsTimer = 0;
      const target = streamAnsRec?.el || streamAnsEl;
      if (!target?.isConnected) return;
      renderStreamAnswerPreview(target, streamAnsRec?.last ?? streamAnsLast); // 流式阶段 marked 轻量刷新（含图片/链接），收尾再走渲染核心
    }, 60);
  }
  function finalizeTextPreview(streamId, text, ev) {
    const rec = streamId ? streamPreviewEls.get(streamId) : null;
    if (!rec?.el?.isConnected) return null;
    streamPreviewEls.delete(streamId);
    if (streamAnsTimer) clearTimeout(streamAnsTimer);
    streamAnsTimer = 0;
    const changed = rec.last !== text;
    rec.last = text;
    streamAnsLast = text;
    streamAnsEl = rec.el;
    streamAnsRec = rec;
    turnMdEl = rec.el;
    // 0.13.1（缺陷 #14）：回放同步连跑时 delta 的 60ms 防抖预览常被 final 的 clearTimeout 掐灭，
    // changed=false 又不重绘，节点会以空白 .step.md 留在流里（表现为折叠条与最终回答之间的空行）。
    // final 收尾时若节点仍无任何内容，必须补渲染最终文本
    if (changed || !rec.el.hasChildNodes()) {
      renderStreamAnswerPreview(rec.el, text); // 先冻结最终文本预览，回合收口时 flushEnvelopeAnswer 再走渲染核心重排
    }
    regJsEl(ev?.js, rec.el);
    return rec.el;
  }
  function abortStreamPreview(streamId) {
    const rec = streamId ? streamPreviewEls.get(streamId) : null;
    if (!rec) return;
    streamPreviewEls.delete(streamId);
    invalidateStreamPreview(rec.el);
    if (rec.el?.isConnected) rec.el.remove();
    if (streamAnsEl === rec.el) {
      streamAnsEl = null;
      streamAnsRec = null;
      streamAnsLast = "";
      if (turnMdEl === rec.el) turnMdEl = null;
    }
    if (streamThinkEl === rec.el) streamThinkEl = null;
  }
  function clearStreamAnswer(keepEl = null) {
    if (streamAnsTimer) clearTimeout(streamAnsTimer);
    streamAnsTimer = 0;
    const prevAns = streamAnsEl;
    invalidateStreamPreview(prevAns);
    // 0.13.1（缺陷 #14）：清理未收尾/被顶替的空白 .step.md 预览节点（keepEl 为 flush 即将复用的回答元素）
    for (const el of stepsEl.querySelectorAll(".step.md")) {
      if (el === keepEl || el.closest(".proc-box")) continue;
      if (!el.hasChildNodes() && !streamPreviewTokens.has(el)) el.remove();
    }
    if (prevAns && prevAns !== keepEl && !prevAns.hasChildNodes()) prevAns.remove();
    streamAnsEl = null;
    streamAnsLast = "";
    streamAnsRec = null;
    streamThinkEl = null;
    streamPreviewEls.clear();
  }

  // DSH 渲染核心渲染一步骤（异步等待 core 就绪；div 先入列保证步骤顺序）。
  // React 渲染是异步调度的，且后台标签页 rAF 会被冻结——所以用 setTimeout 多轮复查
  // （2s 内每 200ms 一次），内容迟迟不出或事后被清都兜底降级，绝不静默丢内容
  async function renderMdCore(div, text) {
    const core = coreApi ?? (await loadCore());
    if (!div.isConnected) {
      console.log("[dsh-assistant] 渲染目标已离场（新会话清空？），跳过渲染");
      return;
    }
    // 降级重绘后的图片管线补挂（0.10.56）：核心崩溃卸载会把 md 内联图连同 flush 时挂的
    // .ans-imgs（纯文本路径补渲染的稳定 /file 副本）一起清掉，renderMdLegacy 只还原文字——
    // 用户实测「图一闪而过后面就没了」。重绘后必须重跑 rewriteLocalImgs（本地图改写+错误兜底）
    // 与 appendAnswerPathImages（重建 ans-imgs；内部按 basename 对账，与重绘出的 md 图不重复）
    const reattachImgs = () => {
      rewriteLocalImgs(div).catch(() => {});
      appendAnswerPathImages(div, text);
    };
    if (core) {
      try {
        core.renderDshMd(div, text, (specText) => buildGenuiFrame(specText));
        let deadline = Date.now() + 2000;
        const hardCap = Date.now() + 600000; // 后台冻结保护绝对上限：最迟 10 分钟后强制收敛，防泄漏
        while (div.isConnected && !div.textContent.trim() && Date.now() < deadline && Date.now() < hardCap) {
          // 后台标签页 rAF 被浏览器冻结，核心画不出来不是核心的错——冻结期间不计时效，回前台再给满 2s
          if (document.hidden) deadline = Date.now() + 2000;
          await new Promise((r) => setTimeout(r, 200));
        }
        if (!div.isConnected) {
          console.warn("[dsh-assistant] 渲染中目标离场（2s 内被移出文档），内容丢弃。", {
            textLen: text.length,
          });
          return;
        }
        if (!div.textContent.trim()) {
          console.warn("[dsh-assistant] 渲染核心 2s 未产出内容，降级 marked。诊断：", {
            children: div.children.length,
            htmlLen: div.innerHTML.length,
          });
          renderMdLegacy(div, text, "核心2s未产出");
          appendRenderNote(div, "已用兼容排版显示", true);
          reattachImgs();
        } else {
          // 内容出现过又消失（React 迟到崩溃/卸载）：半秒后复查补绘
          await new Promise((r) => setTimeout(r, 500));
          if (div.isConnected && !div.textContent.trim()) {
            console.warn("[dsh-assistant] 渲染核心内容事后丢失，降级重绘。诊断：", {
              children: div.children.length,
              htmlLen: div.innerHTML.length,
            });
            renderMdLegacy(div, text, "内容事后丢失");
            appendRenderNote(div, "已重新排版显示", true);
            reattachImgs();
          }
        }
        verifyVisible(div, "core");
        stepsEl.scrollTop = stepsEl.scrollHeight;
        return;
      } catch (e) {
        lastCoreErr = e; // 核心加载成功但渲染抛错：原因同样透传诊断面板
        console.warn("[dsh-assistant] DSH 渲染失败，降级 marked：", e);
        if (!div.isConnected) return;
        appendRenderNote(div, `DSH 渲染异常：${String(e?.message ?? e).slice(0, 120)}`);
      }
    }
    renderMdLegacy(
      div,
      text,
      core ? `核心渲染异常：${String(lastCoreErr?.message ?? lastCoreErr ?? "").slice(0, 80)}` : `核心不可用：${String(lastCoreErr?.message ?? lastCoreErr ?? "").slice(0, 80)}`,
    );
    reattachImgs();
    await new Promise((r) => setTimeout(r, 200));
    if (div.isConnected && !div.textContent.trim()) {
      // marked 也产出为空：直接显示原文，内容绝不消失
      div.textContent = text;
      appendRenderNote(div, "已显示原文内容", true);
    }
    verifyVisible(div, "legacy");
  }
  function appendRenderNote(div, msg, neutral = false) {
    // neutral=true 用于良性的兜底排版路径：用户视角这不是异常，不挂 ⚠ 黄条（避免误读成报错）
    const note = document.createElement("div");
    note.className = "render-note" + (neutral ? " render-note-neutral" : "");
    note.textContent = neutral ? msg : `⚠ ${msg}`;
    div.appendChild(note);
  }
  // 本地相对路径图片兜底：img 相对 src 是相对网页 URL 解析的，而模型写的是相对 DSH agent
  // 工作区的路径 → 直接加载必碎。渲染完成后统一改写成 relay /file 端点（按 taskId 定位
  // 工作区返回文件）/img 缓存端点（relay 已改写的 /img?u=… 补 base+token）；失败再兜占位，避免碎图标
  function hookImgFallback(img, src) {
    // /img 缓存端点失败先回退原始 URL（浏览器直拉，带用户登录 cookie，不受服务器出网限制
    // ——server 部署的 relay 可能拉不通外网/自身公网域名），仍失败才换占位提示
    const showTip = () => {
      if (!img.isConnected) return;
      const tip = document.createElement("div");
      tip.className = "img-fallback";
      if (/^https?:/i.test(src)) {
        // 外链图挂掉不给留一大块空白（0.10.44 用户反馈「渲染没了」即 127.0.0.1:8899 已关的
        // DSH 临时预览图占住整屏空白）：折叠成蓝色链接 chip，点击新窗口打开原地址
        const a = document.createElement("a");
        a.href = src;
        a.target = "_blank";
        a.rel = "noopener";
        a.textContent = `⚠ 图片加载失败，点击打开原地址`;
        tip.appendChild(a);
      } else {
        tip.textContent = `⚠ 图片加载失败：${img.getAttribute("alt") || src}`;
      }
      img.replaceWith(tip);
    };
    img.onerror = () => {
      img.onerror = null;
      if (!img.isConnected) return;
      if (!img.dataset.origTried && /\/img\?u=/.test(src)) {
        img.dataset.origTried = "1";
        try {
          const u = new URL(src, location.href).searchParams.get("u");
          if (u && /^https?:/i.test(u)) {
            img.onerror = showTip;
            img.src = u; // 回退原始 URL：浏览器直拉
            return;
          }
        } catch {}
      }
      showTip();
    };
    // 双保险兜底（0.10.45/46）：①渲染管线是渲染后再异步挂钩子，挂钩前已 error 完成的图
    // （complete&&naturalWidth===0）onerror 不再触发；②连接挂起的图（如已关闭的
    // 127.0.0.1:8899 临时预览服务）complete 长期 false，onerror 迟迟不来——两者都会让
    // 碎图长期占一大块空白（用户反馈「渲染没了」）。error 监听 + 25 秒定时检查，加载成功即撤。
    // relay 代理图（/file /img /attachment）失败先自动重试一次再放弃（远程代理偶发 502，重试即活）
    const giveUp = () => {
      if (!img.isConnected) return;
      const tip = document.createElement("div");
      tip.className = "img-fallback";
      if (/^https?:/i.test(src)) {
        // 外链图挂掉不给留一大块空白：折叠成蓝色链接 chip，点击新窗口打开原地址
        const a = document.createElement("a");
        a.href = src;
        a.target = "_blank";
        a.rel = "noopener";
        a.textContent = `⚠ 图片加载失败，点击打开原地址`;
        tip.appendChild(a);
      } else {
        tip.textContent = `⚠ 图片加载失败：${img.getAttribute("alt") || src}`;
      }
      img.replaceWith(tip);
    };
    const failOnce = () => {
      img.onerror = null;
      if (!img.isConnected) return;
      if (!img.dataset.retryTried && /\/(?:file|img|attachment)\?/.test(src)) {
        img.dataset.retryTried = "1";
        img.addEventListener("error", giveUp, { once: true });
        img.src = src + (src.includes("?") ? "&" : "?") + "_r=" + Date.now(); // 代理瞬断重试
        return;
      }
      giveUp();
    };
    img.addEventListener("error", failOnce, { once: true });
    const t = setTimeout(() => {
      if (img.isConnected && (!img.complete || img.naturalWidth === 0)) failOnce();
    }, 25000);
    img.addEventListener("load", () => clearTimeout(t), { once: true });
    if (img.complete && img.naturalWidth === 0) failOnce();
  }
  // 渲染前 md 文本预处理：把本地图/本地链接 src 预改写为 relay 绝对地址。DSH 渲染核心只对 http(s)
  // 绝对地址输出 <img>/<a>，相对路径/无协议 src（含 relay 改写的 /img /file）只渲染成 alt 文字
  // 占位 span——必须在渲染前补全协议，否则面板里图片「根本不展示」、产物链接变纯文本（0.10.11 链接同修）。
  // 跳过代码段；http(s) 保持原样；改写后的绝对地址会让渲染后 rewriteLocalImgs 的补 token/兜底逻辑自然跳过改写分支
  async function prewriteMdImages(text) {
    if (!/!?\[[^\]]*\]\([^()]+\)/.test(String(text))) return text;
    const cfg = await readCfg();
    const target = cfg.relayTarget;
    if (!target?.ready) return text; // relay 未配置：不把本地相对路径改写为 relay 地址
    const base = target.baseURL;
    const token = target.token ? `&token=${encodeURIComponent(target.token)}` : "";
    const abs = (src) => {
      if (/^(https?:|data:|blob:)/i.test(src)) return null;
      if (/^\/img\?/.test(src)) return `${base}${src}${token}`;
      if (activeTaskId) return `${base}/file?taskId=${activeTaskId}&p=${encodeURIComponent(src)}${token}`;
      return null;
    };
    return String(text)
      .split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g) // 奇数位为代码段，不处理
      .map((seg, i) =>
        i % 2
          ? seg
          : seg.replace(/(!?\[[^\]]*\]\()<?([^()\s]+?)>?(\))/g, (m, pre, src, post) => {
              // 图片 ![…](…) 与链接 […](…) 一遍处理；量词必须惰性（0.10.10 修）——
              // 贪婪 [^()\s]+ 会把右尖括号吃进 src 且 <? 先吃左尖括号，尾部 > 被编码进 p 参数，
              // 服务端按原路径找不到文件。本地文档链接 → /file 下载（端点按扩展名白名单放行）
              const clean = src.replace(/^</, "").replace(/>$/, "");
              const a = abs(clean);
              return a ? pre + a + post : m;
            }),
      )
      .join("");
  }
  async function rewriteLocalImgs(div) {
    if (!div.isConnected) return;
    const cfg = await readCfg();
    const target = cfg.relayTarget;
    if (!target?.ready) return; // relay 未配置：不对本地图片拼接 relay 地址（避免向 relay 发请求）
    const base = target.baseURL;
    const tk = target.token ? `&token=${encodeURIComponent(target.token)}` : "";
    for (const img of div.querySelectorAll("img")) {
      const src = img.getAttribute("src") ?? "";
      // md 内联图统一 eager：渲染核心默认 lazy，图在视口外（回放后未滚动到）时永不发起加载
      //（折叠条图片 0.9.47 踩过同一坑，最终回答区同样存在，0.10.50 统一改 eager）
      if (img.loading === "lazy") img.loading = "eager";
      if (!src || /^(https?:|data:|blob:)/i.test(src)) {
        if (/^https?:/i.test(src) && !img.dataset.errHooked) {
          img.dataset.errHooked = "1";
          hookImgFallback(img, src);
        }
        continue;
      }
      if (img.dataset.localRewritten) continue;
      img.dataset.localRewritten = "1";
      // relay 图片缓存端点（md 下发前已改写为 /img?u=…）：补 relay base 与 token 直取缓存
      if (/^\/img\?/.test(src)) {
        img.src = `${base}${src}${tk}`;
        hookImgFallback(img, src);
        continue;
      }
      if (!activeTaskId) continue; // 任务工作区相对路径需要 taskId 定位，无任务时不改写
      img.src = `${base}/file?taskId=${activeTaskId}&p=${encodeURIComponent(src)}${tk}`;
      hookImgFallback(img, src);
    }
    // 改写产物链接统一新窗口打开（0.10.11）：面板是独立文档，当前页跳转会整个替换掉面板
    for (const a of div.querySelectorAll("a[href]")) {
      if (/\/file\?|\/attachment\?/.test(a.getAttribute("href") ?? "")) {
        a.target = "_blank";
        a.rel = "noopener";
      }
    }
  }
  // 内容已提交进 DOM 但视觉高度为 0（样式层不可见，控制台无任何报错）：直接在面板上标注并吐诊断，
  // 避免这种「内容在但看不见」的情况只能靠用户肉眼看空白排查
  function verifyVisible(div, source) {
    if (!div.isConnected || !div.textContent.trim() || div.offsetHeight > 0) return;
    // 面板最小化（display:none）或步骤收进折叠条时高度必然为 0，属正常不可见，不算渲染事故
    if (panel.hidden || div.closest("details:not([open])")) return;
    const first = div.firstElementChild;
    const cs = first ? getComputedStyle(first) : null;
    const diag = {
      source,
      children: div.children.length,
      textLen: div.textContent.length,
      offsetHeight: div.offsetHeight,
      firstChildStyle: cs
        ? {
            display: cs.display,
            visibility: cs.visibility,
            opacity: cs.opacity,
            color: cs.color,
            fontSize: cs.fontSize,
            height: cs.height,
          }
        : null,
    };
    console.warn("[dsh-assistant] 内容已渲染但视觉高度为 0（疑似样式不可见）。诊断：", diag);
    appendRenderNote(div, "内容已渲染但不可见（高度 0），请把控制台 [dsh-assistant] 诊断发我");
  }

  // 回合耗时 = 回合首尾 journal 事件 time 差（0.10.13 改：不再用本地时钟 Date.now()−提交时刻，
  // 刷新/切会话回放也能算对）；无时间数据返回空串，折叠条显示「已完成（N 步）」
  const toMs = (t) => (typeof t === "number" ? t : Date.parse(t) || 0);
  function fmtElapsed() {
    if (!(turnFirstTs > 0 && turnLastTs >= turnFirstTs)) return "";
    const s = (turnLastTs - turnFirstTs) / 1000;
    return s < 60 ? `${Math.max(1, Math.round(s))} 秒` : `${Math.floor(s / 60)} 分 ${Math.round(s % 60)} 秒`;
  }

  // 回合结束后把过程步骤与思考块收进折叠条，最终回复独立可见（0.9.39 恢复并按用户要求 done 时默认收起；
  // 0.9.36 曾改平铺）。0.9.41 起过程行、0.9.43 起思考块均执行中实时可见，此处按 DOM 原顺序（时间序）扫拢收条。
  // 已有折叠条则归并，保持整回合只有一个大折叠
  function collapseProcess() {
    // 注意：此处不清 live 占位行——user/message 回显也会走 collapseProcess（收上一回合），会误杀新回合占位行；
    // 占位行由 addStep（任何可见渲染）与回合终态 done 分支负责清除
    const items = [...stepsEl.children].filter(
      (el) =>
        (el.classList.contains("step") &&
          !el.classList.contains("md") &&
          !el.classList.contains("me") &&
          !el.classList.contains("live") &&
          !el.classList.contains("deliv")) || // 占位行不是过程行：user/message 回显紧跟提交到达，此处把它扫进折叠条会秒杀「深度求索中」（0.10.15 实测）；deliv 文件卡行常驻回答下方不折叠（0.10.24）
        el.classList.contains("think") ||
        el.classList.contains("tstep"),
    );
    if (!items.length) return;
    // 折叠条锚点 = 第一行过程行之前最近的用户气泡（这些行所属回合的起点）。
    // 不能取全局最后一条气泡：新回合气泡已入列时（上一回合快答、追问紧随其后），
    // addUserBubble 落气泡后才收场，旧回合的折叠条会错插到新消息下面（0.10.14 实测）
    let anchor = items[0].previousElementSibling;
    while (anchor && !(anchor.classList.contains("step") && anchor.classList.contains("me")))
      anchor = anchor.previousElementSibling;
    if (!anchor) anchor = [...stepsEl.querySelectorAll(".step.me")].pop() ?? null; // 兜底：行前无气泡（游离系统行）走原插入头部逻辑
    // 气泡下可能挂着开始时间行：折叠条查找/落位都要越过它
    const meTime = anchor?.nextElementSibling?.classList.contains("me-time") ? anchor.nextElementSibling : null;
    const afterMe = meTime ?? anchor;
    // 本轮自己的折叠条（紧跟本轮用户气泡）存在则归并，否则新建——保证每回合各一条折叠条，多轮回放/续聊时序都不乱
    let det = afterMe?.nextElementSibling;
    det = det?.classList.contains("proc-box") ? det : null;
    if (det) {
      // 已有折叠条（结果落地时建过）：归并后到的收尾行，计数同步刷新
      const body = det.querySelector(".proc-body");
      for (const el of items) body.appendChild(el);
      body.querySelectorAll(".done-hide").forEach((el) => el.classList.remove("done-hide")); // 执行中隐藏的已完成工具行在折叠条内恢复可见
      det.querySelector("summary").textContent = det.dataset.dur
        ? `已完成，用时 ${det.dataset.dur}（${body.children.length} 步）`
        : `已完成（${body.children.length} 步）`;
      retriggerProcImgs(body);
      return;
    }
    det = document.createElement("details");
    det.className = "proc-box"; // 不设 open：done 时折叠面板默认关闭，过程行不与答案混排（0.9.39）
    const durTxt = fmtElapsed(); // 回合耗时上折叠条摘要（DSH「已完成，用时 X」样式）
    if (durTxt) det.dataset.dur = durTxt; // 归并路径复用，避免两处计时漂移
    const sum = document.createElement("summary");
    sum.textContent = durTxt ? `已完成，用时 ${durTxt}（${items.length} 步）` : `已完成（${items.length} 步）`;
    const body = document.createElement("div");
    body.className = "proc-body";
    det.append(sum, body);
    det.addEventListener("toggle", () => retriggerProcImgs(body)); // 展开折叠条时补载未完成的图
    afterMe ? afterMe.after(det) : stepsEl.insertBefore(det, stepsEl.firstChild);
    for (const el of items) body.appendChild(el);
    body.querySelectorAll(".done-hide").forEach((el) => el.classList.remove("done-hide")); // 执行中隐藏的已完成工具行在折叠条内恢复可见
    retriggerProcImgs(body);
    // md 渲染管线（prewriteMdImages）异步插 img，可能晚于本次收条——延迟补一次重触发
    setTimeout(() => retriggerProcImgs(body), 800);
  }

  // 折叠归档会移动步骤 DOM，可能打断 <img> 进行中的加载且中断后不重发；且 md 渲染的图默认
  // loading=lazy，收进收起态折叠条后视口判定永不满足、图片一直不加载（0.9.47）——改为 eager 并重触发
  function retriggerProcImgs(body) {
    for (const im of body.querySelectorAll("img")) {
      if (!im.complete && im.loading !== "eager") {
        im.loading = "eager";
        const s = im.src;
        im.src = "";
        im.src = s;
      }
    }
  }

  // 同构信封渲染（0.10.0 单轨）：pollLoop 与 replayEvents 共用同一分发——
  // task.events 就是 DSH SSE 同构信封数组，回放与增量消费走完全相同的渲染路径
  let envAnswer = null; // 回合交付缓冲（0.9.40 语义沿袭）：执行中不渲染，回合边界只交付最后一条
  let envAnswerJs = null; // 缓冲回答所属事件的 journal seq：交付落地时登记，压缩折叠可定位
  let envAnswerSid = ""; // 缓冲回答所属流的稳定 id（0.13.2 缺陷 #15：final 与自身 delta 同一流不得再折进过程行）
  const toolCallNames = new Map(); // callId → 工具名（tool/call 登记，tool/result 报错行标注归属工具）
  const toolCallRows = new Map(); // callId → 调用行元素（tool/call 创建，tool/result 原地改状态）
  // 本回合产物文件（0.10.24 登记，0.10.27 收窄为「已创建」+ present 显式交付）：用户明确不要「已编辑」
  // 中间文件列表，仅产物；回答落地时（flushEnvelopeAnswer）由 finalizeTurnEnd 插在最终回答段之后
  const turnDelivs = new Map();
  const textOfBlocks = (content) =>
    (Array.isArray(content) ? content : [])
      .filter((b) => b?.type === "text")
      .map((b) => b?.text ?? "")
      .join("")
      .trim();
  // 回答纯文本里的本地图路径自动补渲染（0.10.47）：模型把生成图挂到 127.0.0.1:8899 这类
  // DSH 临时预览服务的 URL 上发 markdown 图（服务时有时无 → 面板图渲染不出来），同时只用
  // 纯文本提到落盘路径「文件：C:\...png (1680×1120, PNG...)」。把回答里的本地图路径扫出来，
  // 经 /file 代理补渲染内联图——路径是稳定的，不依赖临时预览服务存活
  // 「文件：」可选前缀；盘符前加 (?<![A-Za-z]) 防止从 http: 的 p: 处截获在线图 URL（实测
  // `http://host/tos/a.webp` 会被捕成垃圾路径 `p://host/tos/a.webp` 而错发 /file 请求，0.10.50）
  const ANSWER_IMG_PATH_RE = /(?:文件[:：]\s*)?(?<![A-Za-z])([A-Za-z]:[\\/][^\s,，;；)）\]]+\.(?:png|jpe?g|gif|webp|bmp|avif|svg))/gi;
  // markdown 内联图（0.10.51，0.10.53 重排）：渲染核心对 md 图（http 外链、/img?u=、本地路径）一律
  // 输出 alt 文字占位 span（探针实证，URL 丢失、永不产 img）。这里确定性兜底，扫描顺序：
  //   ① 纯文本盘符路径优先收（走 /file 直读磁盘——DSH 临时预览服务时有时无，这条才是稳定源）
  //   ② md 图后扫，按「资源 basename」对账：文本里已有同名盘符路径的 md 图直接跳过（一份图只出一张，
  //      且落在稳定源上）；远程实测教训：`![缩略图](http://127.0.0.1:8899/x.png)` 预览服务死亡时
  //      /img 代拉 404、浏览器直连服务机回环地址也必死，唯一稳定源就是同回答里的盘符路径（0.10.53）
  const ANSWER_MD_IMG_RE = /!\[([^\]]*)\]\(\s*<?([^()\s]+?)>?\s*\)/g;
  // md 图资源 basename：/img?u=、/file?p= 取参数原文，http(s) 取 pathname，盘符取末段（均解码）
  const mdImgResBn = (u) => {
    let raw = u;
    const pm = /^[\\/](?:img|file)\?[^\s]*?(?:^|[&?])(?:u|p)=([^&\s]+)/i.exec(u);
    if (pm) raw = pm[1];
    else if (/^https?:\/\//i.test(u)) {
      try {
        raw = new URL(u).pathname;
      } catch {
        /* 保底用原文 */
      }
    }
    try {
      raw = decodeURIComponent(raw);
    } catch {
      /* 已是明文 */
    }
    return (raw.split(/[\\/]/).pop() ?? "").toLowerCase();
  };
  function appendAnswerPathImages(mdEl, text) {
    if (!mdEl || !mdEl.isConnected) return;
    const imgs = [...mdEl.querySelectorAll("img")];
    const rendered = (s) =>
      imgs.some((i) => {
        let raw = `${i.getAttribute("src") || ""} ${i.getAttribute("alt") || ""}`;
        try {
          raw = decodeURIComponent(raw); // relay /file?p= 为 URL 编码路径，解码后才能按 basename 对账（中文文件名）
        } catch {}
        return raw.toLowerCase().includes(s);
      });
    const found = []; // { u, drive, idn, bn }：u=src 载体，drive=盘符路径，idn=去重身份，bn=资源 basename（供 alt 与对账）
    const addImg = (u, drive, idn, bn) => {
      if (found.some((q) => q.idn === idn || (bn && q.bn === bn))) return;
      found.push({ u, drive, idn, bn });
    };
    // ① 纯文本盘符路径优先：稳定源先占位，md 图按 basename 对账让位
    for (const m of String(text ?? "").matchAll(ANSWER_IMG_PATH_RE)) {
      const p = m[1].replace(/\\\\/g, "\\"); // md 语法内的路径是 \\ 转义形态，与 md 图同口径还原（0.10.53）
      const bn = p.split(/[\\/]/).pop().toLowerCase();
      if (rendered(bn)) continue;
      if (found.some((q) => q.idn === p.toLowerCase())) continue;
      addImg(p, true, `txt:${p.toLowerCase()}`, bn); // idn 加前缀：不同盘符路径同 basename 不互吞
    }
    // ② md 图：与已收图按资源 basename 对账，同名跳过（0.10.53）
    for (const m of String(text ?? "").matchAll(ANSWER_MD_IMG_RE)) {
      const u = m[2];
      if (/^https?:\/\/|^\/(?:img|file)\?/i.test(u)) {
        // /img?u= 形态身份必须用完整 URL：路径段恒为 "img"，两条不同外链会互判重复
        if (!rendered(u.toLowerCase())) addImg(u, false, u.toLowerCase(), mdImgResBn(u));
      } else if (/^[A-Za-z]:[\\/]/.test(u)) {
        const p = u.replace(/\\\\/g, "\\"); // markdown 转义还原：md 里写 D:\\gen\\x.png 实指 D:\gen\x.png
        const bn = p.split(/[\\/]/).pop().toLowerCase();
        if (!rendered(bn)) addImg(p, true, `md:${p.toLowerCase()}`, bn);
      }
    }
    if (!found.length) return;
    const wrap = document.createElement("div");
    wrap.className = "ans-imgs";
    const bar = mdEl.querySelector(".act-bar");
    if (bar) mdEl.insertBefore(wrap, bar);
    else mdEl.appendChild(wrap);
    for (const q of found) {
      const img = document.createElement("img");
      img.alt = q.bn || q.idn; // 资源 basename（0.10.53：/img?u= 形态不再显示垃圾 alt「img」）
      // 不用 lazy：追加发生在回放滚动到底之后（readCfg 异步），图落在视口外时 lazy 永不发起加载，
      // 25s 兜底定时还可能把它误判成挂起连接——E2E T5 实测踩坑（0.10.48）
      readCfg().then((cfg) => {
        const target = cfg.relayTarget;
        if (!target?.ready) return; // relay 未配置：不向 relay 拉取图片
        const base = target.baseURL;
        const tk = target.token ? `&token=${encodeURIComponent(target.token)}` : "";
        const src = /^https?:\/\//i.test(q.u)
          ? `${base}/img?u=${encodeURIComponent(q.u)}${tk}`
          : /^\/(?:img|file)\?/i.test(q.u)
            ? `${base}${q.u}${tk}`
            : `${base}/file?taskId=${activeTaskId}&p=${encodeURIComponent(q.u)}${tk}`;
        img.src = src;
        hookImgFallback(img, src);
      });
      wrap.appendChild(img);
    }
  }
  function flushEnvelopeAnswer(beforeUser) {
    const ansJs = envAnswerJs; // 回答与文件卡行共用同一 journal seq 登记
    let mdEl = null;
    if (envAnswer) {
      if (streamAnsEl?.isConnected) {
        // 适配器流式回答的最终落定：复用流式元素，走渲染核心重排（不产生第二段回答）
        mdEl = streamAnsEl;
        clearStreamAnswer(mdEl);
        mdEl.replaceChildren(); // 清掉 marked 流式预览，避免渲染核心追加后正文重复
        const ansText = envAnswer;
        // 等渲染核心落定后再补纯文本图片路径：避免核心已渲染的 md 图与兜底图重复
        renderAnswerInto(mdEl, ansText).then(() => appendAnswerPathImages(mdEl, ansText));
      } else {
        mdEl = addStep(envAnswer, false, true); // 回合交付：最后一条回答作为最终回复
        appendAnswerPathImages(mdEl, envAnswer); // 纯文本提到的本地图路径补内联渲染（异步落，不影响 md 本体）
      }
      regJsEl(ansJs, mdEl);
      envAnswer = null;
      envAnswerJs = null;
      envAnswerSid = "";
    }
    clearStreamAnswer();
    const files = turnDelivs.size ? [...turnDelivs.values()] : null;
    turnDelivs.clear();
    // 执行中不收场（0.10.28）：回合进行中到达的 user/message 只可能是本回合回显或 DSH 注入（系统提示词/
    // background job 通知），此前无条件 collapseProcess 会把当前回合刚落的过程行折成「已完成（1 步）」幽灵条
    // 插在气泡上方（实测每次新任务必现）。已结束回合在 done 终态已收过；回放时 isRunning=false 照旧逐回合收
    if (beforeUser && !isRunning) collapseProcess();
    // 文件行与操作条统一延迟稳定落位（0.10.27）：渲染核心异步产出，立即挂会插在晚到的最终回答段之前
    finalizeTurnEnd(mdEl, files);
    return { mdEl, files };
  }
  // 回合尾收尾落位：操作条挂到最后一条平铺回答段、文件卡行插其后。渲染核心（React+动态加载）异步产出，
  // done 瞬间最终段可能还是空壳或尚未入列（远程实测操作条/文件行被插进回答中间、时间也取了挂条时刻），
  // 故等「内容非空 + 400ms 无新增平铺段」再落位，最长等 3s 兜底直接放
  let turnEndTimer = null;
  // 最近一次显式交付的文件（0.10.57 定稿）：用户口径——文件列表只有一份，内容 = DSH 最后一个回答后面
  // 那张文件卡（deliverables/presented 的最新一次）。历史回合的文件不出（不逐回合出卡、不累积、不合并），
  // 新回合有交付就整体替换，并与 DSH 该回合文件卡逐项一致
  let pendingDelivFiles = null;
  let pendingDelivTurn = -1; // 这批文件所属的回合号（turn/start 计数）：收口时用来认领它自己回合的那段回答
  let pendingDelivTarget = null; // 这批文件要挂的那段回答（被新一轮收口抢先时据此落位）
  let turnNo = 0; // 回合号：每个 turn/start 递增（回放与 live 同口径）
  let sawTurnStart = false; // 事件流里没出现过 turn/start（旧记录）：退化为按用户消息计回合
  // 文件行插在某段回答后面（0.11.6：每轮交付的文件都留在所属回合的回答下面；同一回合再次交付整体替换）
  function insertDelivRow(target, files) {
    if (!target?.isConnected || !files?.length) return;
    const nxt = target.nextElementSibling;
    if (nxt?.classList.contains("deliv")) nxt.remove();
    const row = addDelivRow(files);
    if (row) target.after(row);
  }
  function finalizeTurnEnd(mdEl, files) {
    if (!mdEl && !files?.length) return; // 空收口（回放后首拍重复 done/兜底拍）：不打断在途落位（0.10.27 实测回放落位被此处 clearTimeout 误杀）
    const mdTurn = turnNo; // 这次收口所属的回合号（调用时机早于回合计数递增）
    clearTimeout(turnEndTimer);
    // 上一轮的文件还没落位就又来了一轮收口（回放时各轮在同一拍内连续收口）：先把它们 synchronous 落到
    // 自己回合的回答后面，不能被新一轮的文件整体替换掉（0.11.6：每轮交付的文件都保留）
    if (pendingDelivFiles?.length) {
      const staleFiles = pendingDelivFiles;
      const staleTarget = pendingDelivTarget;
      pendingDelivFiles = null;
      if (staleTarget?.isConnected) insertDelivRow(staleTarget, staleFiles);
    }
    if (files?.length) {
      pendingDelivFiles = files; // 整体替换：只保留最近一次 present 的文件
      pendingDelivTurn = turnNo;
    }
    if (!mdEl && !pendingDelivFiles?.length) return;
    const t0 = Date.now();
    const placeNow = (target) => {
      stepsEl.querySelectorAll(".step.md > .act-bar").forEach((b) => b.remove()); // 操作条只留最后一段（旧条作废语义不变）
      attachActionBarTo(target);
      insertDelivRow(target, pendingDelivFiles);
      pendingDelivFiles = null;
    };
    const step = () => {
      if (mdEl && !mdEl.isConnected) { pendingDelivFiles = null; return; } // 会话已切换/元素离场，放弃本次落位
      const mds = [...stepsEl.querySelectorAll(".step.md")].filter((el) => !el.closest(".proc-box"));
      let target = mdEl && mds.includes(mdEl) ? mdEl : mds[mds.length - 1];
      // 在途文件属于更早的回合（那一轮收口时没等到落位）：挂回它自己回合的回答后面，不挂到新回合的回答下面
      if (pendingDelivFiles?.length && mdEl && target === mdEl && pendingDelivTurn !== mdTurn) {
        const i = mds.indexOf(mdEl);
        target = i > 0 ? mds[i - 1] : null;
      }
      if (!target) { pendingDelivFiles = null; return; }
      pendingDelivTarget = target;
      if (!target.textContent.trim()) {
        if (Date.now() - t0 < 3000) turnEndTimer = setTimeout(step, 250);
        return;
      }
      turnEndTimer = setTimeout(() => {
        const mds2 = [...stepsEl.querySelectorAll(".step.md")].filter((el) => !el.closest(".proc-box"));
        if (mds2.length !== mds.length && Date.now() - t0 < 3000) return step(); // 又有新段入列，继续等稳定
        if (!target.isConnected) { pendingDelivFiles = null; return; }
        placeNow(target);
      }, 400);
    };
    step();
  }
  function renderEnvelope(ev, opts = {}) {
    const nd = ev.data ?? {};
    const ts = toMs(ev.time);
    // 回合末事件时间（user/message 是新回合起点，不能并入上一回合末——否则无 done 收尾、折叠发生在
    // 下一条 user/message 的回合会把「等待下一条消息」的间隔算进用时）
    if (ev.type !== "user/message" && ts > turnLastTs) turnLastTs = ts;
    if (ev.type === "turn/start") {
      turnNo++; // 回合计数：文件行只落在交付它的那个回合下面
      sawTurnStart = true;
    }
    if (ev.type === "user/message") {
      // 提问卡回答（选项气泡，0.11.45）：发生在同一回合内 agent 等回答的中间交互，不是新回合边界——
      // 不能提前 flushEnvelopeAnswer/finalizeTurnEnd（否则中间回答提前收尾、交付文件行错挂到中间，
      // 最终回答被拆到折叠条后面），也不重置回合首末时间/回合号。气泡本体保留，按 DSH 问题与回答样式渲染
      const qr = questionReplyOf(nd);
      if (qr) {
        streamThinkEl = null;
        regJsEl(ev.js, addQuestionReplyBubble(qr, ts));
        applySurfaceOp(ev);
        return;
      }
      streamThinkEl = null; // 新回合：思考块重新起段
      flushEnvelopeAnswer(true); // 上一回合交付先落地（collapseProcess 用旧首末时间算耗时），再开新回合气泡
      if (!sawTurnStart) turnNo++; // 无 turn/start 的事件流：用户消息即回合边界
      turnFirstTs = turnLastTs = ts; // 新回合起点
      turnAnsTs = 0; // 新回合：回答完成时刻清零（防止串上一回合）
      // DSH 会往对话注入 user 角色的合成消息（后台作业通知「background job pwsh-xxx finished…」等，喂给 LLM 用），
      // DSH 原生对话页不显示它们；面板也不能画成用户气泡——合成消息一律降级为灰色系统行，信息不丢、观感对齐 DSH。
      // 0.10.22 教训：0.10.21 用「白名单 kind=user/panel-task」判定真人，漏了续聊回显 panel-chat、提问卡回复
      // question-reply、审批卡回复 approval-reply（relay pushUserMsg 共 4 种 panel 系 kind）→ 续聊回显全被降级
      // 成灰行、用户气泡消失，折叠条锚点跟着错位把后续行全吞进旧条。改为按 role 判定的黑名单：仅 role=user 的
      // user/message 画气泡（relay 4 种回显与 DSH journal 真人消息 role 都是 user），其余一律降级灰行
      // role 必须 === "user" 才画气泡：缺 role 的合成注入（journal 落盘的压缩 checkpoint，data 只有 content）
      // 同样降级。两个特例仍按合成处理（DSH 原生对话页都不显示）：
      // ① background job 前缀 —— DSH 后台作业通知（role=user 的 user 角色合成消息）；
      // ② checkpoint 固定文案前缀 —— /compact 压缩摘要，live 轮询信封 data={content,source,role:"user",id}
      //    （role=user 在顶层，与真人无异），journal 落盘却剥成 data={content}，只能靠固定文案识别（实测抓包）
      // ③ 审批策略变更回执 —— 用户在输入区切换审批模式时 DSH 注入的合成消息（role=user），纯 UI 状态回执
      //    非对话内容，DSH 原生对话页也不显示（0.10.29 用户反馈：黑底气泡突兀，整条不渲染）
      const srcRole = nd?.message?.role ?? nd?.role;
      const firstText = (Array.isArray(nd?.message?.content) ? nd.message.content : Array.isArray(nd?.content) ? nd.content : []).find((b) => b?.type === "text")?.text ?? "";
      const synthetic =
        String(srcRole ?? "") !== "user" ||
        /^background job /i.test(firstText.trim()) ||
        /^This is an automatically generated checkpoint condensing\b/i.test(firstText.trim()) ||
        /^The user changed the approval policy\b/i.test(firstText.trim());
      if (synthetic) {
        const t = firstText.trim();
        // 审批策略变更回执整条不渲染（连灰行都不要，用户明确「不要行不行」）
        if (t && !/^The user changed the approval policy\b/i.test(t)) regJsEl(ev.js, addSysLine(t.slice(0, 4000)));
      } else {
        regJsEl(ev.js, addUserBubbleNative(nd));
      }
      applySurfaceOp(ev); // 压缩 replace 标记常与摘要 user/message 同信封：渲染后立即折叠被替换区间
    } else if (ev.type === "assistant/message") {
      if (ts > turnAnsTs) turnAnsTs = ts;
      // 统一标准流协议（0.11.25）：按事件自身 stream 元数据决定增量/终态/放弃，不再依赖调用方 incremental
      const stream = ev.stream && typeof ev.stream === "object" ? ev.stream : null;
      const phase = String(stream?.phase || "");
      if (phase === STREAM_PHASES.ABORT) {
        abortStreamPreview(String(stream?.id || ""));
        return;
      }
      const isDelta = phase === STREAM_PHASES.DELTA;
      const isFinal = phase === STREAM_PHASES.FINAL;
      const legacyIncremental = !stream && !!opts.incremental;
      // content 块按序消费：reasoning 块进思考折叠块，text 块走回合交付缓冲
      const blocks = Array.isArray(nd.message?.content) ? nd.message.content : [];
      blocks.forEach((b, bi) => {
        if (/reason|think/i.test(String(b?.type ?? ""))) {
          const rt = String(b?.text ?? b?.reasoning ?? "").trim().replace(/^思考[：:]\s*/, "");
          // 原生风格：思考块收成可展开的「思考」行（与 DSH web 折叠条内一致）。
          // 不截断（0.10.31 用户反馈：面板思考只有 DSH 的一半）——此前 slice(0,2000) 把长思考拦腰砍断，
          // relay 侧本就完整透传，DOM 渲染整段文本没有压力，与 DSH web 全量显示对齐
          if (!rt) return;
          const sid = stream ? streamBlockId(stream, bi, "reasoning") : "";
          if (isDelta || isFinal) {
            // delta 原位覆盖；final 用最终文本收尾同一思考块（无预览则新建，不重复出第二块）
            upsertThinkPreview(sid, rt, { final: isFinal, ev });
          } else if (legacyIncremental) {
            upsertThinkPreview("", rt, { final: false, ev });
          } else {
            regJsEl(ev.js, addStep("思考：" + rt));
          }
        } else if (b?.type === "text") {
          const t = String(b?.text ?? "").trim();
          if (!t) return;
          const sid = stream ? streamBlockId(stream, bi, "text") : "";
          // 0.13.2（缺陷 #15）：final 到达时 envAnswer 往往已是同一流的 delta 文本（含本地图 markdown
          // 的报告会命中 STEP_IMG_MD_RE），会把报告自身再 addStep 进过程行、折进 proc-box 且可见回答位
          // 无报告无图。仅当被顶掉的是另一条消息的回答时才落过程行兜底
          const sameStream = !!sid && sid === envAnswerSid;
          if (!isDelta && envAnswer && !sameStream && envAnswer !== t && STEP_IMG_MD_RE.test(envAnswer)) {
            addStep(envAnswer, false, "proc");
          }
          envAnswer = t;
          envAnswerJs = ev.js;
          envAnswerSid = sid;
          if (isDelta) {
            // delta：累积正文立即增量覆盖渲染当前回答区
            updateStreamAnswer(t, sid);
          } else if (isFinal) {
            // final：有流式预览则复用原元素走渲染核心重排，否则保持回合交付缓冲
            finalizeTextPreview(sid, t, ev);
          } else if (legacyIncremental) {
            updateStreamAnswer(t, "");
          }
        }
      });
    } else if (ev.type === "system/message") {
      // DSH 系统提示词（source.kind=system-prompt，约 6000 字）喂给模型用，DSH 原生对话页不显示：
      // 整条不渲染（此前被当作灰行折进折叠条，全文可在 DOM 复制；回放旧会话时还多出一条无归属折叠条）
      if (nd.message?.source?.kind === "system-prompt") return;
      // relay 合成通知行（已创建会话/停止/失败等）：灰色低调行，DSH journal 的 system/message 同款渲染
      const t = textOfBlocks(nd.message?.content ?? nd.content);
      if (t) regJsEl(ev.js, addSysLine(t));
    } else if (ev.type === "tool/call") {
      let a = "";
      try {
        a = JSON.stringify(JSON.parse(nd.arguments ?? "{}"));
      } catch {
        a = String(nd.arguments ?? "");
      }
      toolCallNames.set(nd.callId, String(nd.name ?? "?")); // 登记 callId→工具名（result 报错行标注用）
      // 原生 DSH 风格（0.10.12）：工具行收敛为图标+短语，不展示原始参数（照 DSH web 折叠条样式）；
      // 原始调用信息留在 title 供悬停排查
      const tname = String(nd.name ?? "?");
      const isSearch = /^(glob|grep|find|search|ls|dir|list)$/i.test(tname);
      const isCmd = /^(pwsh|bash|sh|zsh|shell|cmd|powershell|terminal|execute_command|run_command)$/i.test(tname);
      const isRead = /^(read|read_file|readfile|office_read|view|cat|open|analyze)$/i.test(tname);
      const phrase = isSearch ? "已搜索代码" : isCmd ? "执行了命令" : isRead ? "已完成分析" : "已调用工具";
      const iconOf = (p) => (p === "已搜索代码" ? "🔍" : p === "执行了命令" ? "⚙" : p === "已完成分析" ? "⊘" : "✨");
      // 一调用一行（0.10.19，对齐 DSH 轨迹逐条时序）：每个 tool/call 独立一行「⚙ 运行命令 · 描述 · 运行中」，
      // tool/result 回来原地改状态（运行中→已完成）。0.10.12 曾把相邻调用合并进单条可展开折叠行，
      // 观感是藏在滚动盒子里，弃用。原始参数留在 title 供悬停排查
      let desc = "";
      try {
        const pargs = JSON.parse(a);
        desc = String(pargs?.description ?? pargs?.cmd ?? pargs?.command ?? "").split("\n")[0].slice(0, 120);
        // 读取类工具行显示目标文件路径（0.10.32 用户反馈对齐 DSH「读取 · 路径」样式）：
        // read 的参数是文件路径不在 desc 提取清单里，此前整行只剩「⊘ read」，完成后还统一挂「已完成」毫无信息量
        if (isRead) {
          const rp = String(pargs?.path ?? pargs?.file_path ?? pargs?.filePath ?? pargs?.file ?? pargs?.target ?? "").trim();
          if (rp) desc = rp.slice(0, 160);
        }
      } catch {}
      const row = document.createElement("div");
      row.className = "step"; // 平铺过程行（同灰调），回合结束随 collapseProcess 折进折叠条
      row.textContent = `${iconOf(phrase)} ${isCmd ? "运行命令" : tname}${desc ? " · " + desc : ""}`;
      row.title = `执行：${tname}${a && a !== "{}" ? ` ${a.slice(0, 800)}` : ""}`;
      const st = document.createElement("span");
      st.className = "tstat";
      st.textContent = " · 运行中";
      row.appendChild(st);
      toolCallRows.set(String(nd.callId ?? ""), { row, st, isRead }); // result 按 callId 原地更新状态
      stepsEl.appendChild(row);
      parkLiveLine(); // 占位行压回流末尾续跳（0.10.28：全程不灭）
      regJsEl(ev.js, row);
    } else if (ev.type === "tool/result") {
      // 呼应的调用行原地改状态（运行中 → 已完成）；callId 对不上的孤儿行由「运行中」字样自证，无害
      const cid = String(nd.callId ?? nd.message?.toolCallId ?? nd.message?.source?.callId ?? "");
      const call = toolCallRows.get(cid);
      if (call) {
        // 已完成的工具行执行中直接隐藏（0.10.28 用户反馈：过程里「xxx · 已完成」小字不要刷屏）；
        // 回合结束 collapseProcess 收进折叠条时恢复显示（折叠条默认收起，展开可见全量过程）
        if (nd.error) call.st.textContent = " · 出错";
        else if (call.isRead) {
          call.st.textContent = ""; // 读取行完成后路径即信息本体，不再追加「已完成」（0.10.32）
          call.row.classList.add("done-hide"); // 与其他工具行同策略：执行中隐藏，折叠条展开可见
        }
        else {
          call.st.textContent = " · 已完成"; // 折叠条展开时状态字必须正确（执行中该行被 done-hide 隐藏）
          call.row.classList.add("done-hide");
        }
        toolCallRows.delete(cid);
      }
      // 产物口径（0.10.54 收窄）：文件列表只收「显式交付」（deliverables/presented，见下方分支）。
      // write/edit 等 create/编辑登记全部移除——远程实测用户口径：构建脚本（make_pptx.py、make_slide.ps1
      // 这类中间文件）即使本轮 create 也不算产物，DSH「已编辑 N 个文件」的对不起入列表，仅 present 的交付文件
      if (nd.error) {
        // 报错行带工具名 + 原因：优先取 content 首个 text 块（DSH 把完整原因写在 content，error 对象只有 name/code）
        const callId = nd.message?.toolCallId ?? nd.message?.source?.callId;
        const tool = toolCallNames.get(String(callId ?? ""));
        const errBlocks = Array.isArray(nd.message?.content) ? nd.message.content : [];
        const firstText = errBlocks.find((b) => b?.type === "text")?.text ?? "";
        const et =
          typeof nd.error === "string"
            ? nd.error
            : String(
                firstText.trim() ||
                  nd.error?.message ||
                  nd.error?.code ||
                  nd.error?.name ||
                  JSON.stringify(nd.error),
              ).replace(/^Error:\s*/i, "");
        regJsEl(ev.js, addStep(`工具出错${tool ? `（${tool}）` : ""}：${et.split("\n")[0].slice(0, 240)}`, true));
      } else if (typeof nd.message === "string") {
        // relay 合成结果（字符串）：走 proc md 管线
        const msg = nd.message.trim();
        if (msg) regJsEl(ev.js, addStep(msg.slice(0, 4000), false, "proc"));
      } else if (nd.message && typeof nd.message === "object") {
        // DSH journal 同构结果（0.10.2 修：此前只认字符串，对象整条静默丢弃——文本与缩略图全不渲染）：
        // text 块走 proc md 管线，image/file 附件块渲染为链接 chip（缩略图点开新窗口看原图）；
        // chip 按相邻 text 块命名（如 office_render 的 "Page N: ..." → chip 标「Page N」），无名时序号兜底
        const blocks = Array.isArray(nd.message.content) ? nd.message.content : [];
        let lastPage = "";
        let imgIdx = 0;
        const atts = [];
        for (const b of blocks) {
          if (b?.attachment?.attachmentId) {
            imgIdx += 1;
            const m = lastPage.match(/Page\s*\d+/i);
            atts.push({
              kind: b.type === "file" ? "file" : "image",
              ...b.attachment,
              name: b.attachment.name || (m ? m[0] : `图片${imgIdx}`),
            });
          } else if (b?.type === "text" && String(b.text ?? "").trim()) {
            lastPage = String(b.text);
          }
        }
        if (atts.length) {
          // 原生风格（0.10.12）：结果行不展示纯文本（"No files found" 等），只渲染附件 chip（缩略图等）；
          // text 仍参与 chip 命名（上方 lastPage 逻辑）
          const el = addStep("", false, "proc");
          const row = document.createElement("div");
          row.className = "att-row";
          for (const att of atts) row.appendChild(attChipEl(att));
          el.appendChild(row);
          regJsEl(ev.js, el);
        }
      }
    } else if (ev.type === "deliverables/presented") {
      // present 显式交付与 write/edit 产出同路缓冲（0.10.24）：回合尾与产出文件合并渲染一张文件卡行，
      // 时序对齐 DSH 原生「回答下方文件卡」；立即渲染会被 collapseProcess 折进折叠条看不到
      for (const f of Array.isArray(nd.files) ? nd.files : []) {
        if (!f) continue;
        const p = String(f.path ?? "");
        if (!p) continue;
        turnDelivs.set(p, { path: p, op: "", name: f.name, desc: f.description, att: f.attachment ?? null });
      }
    } else if (ev.type === "todo/write") {
      // 清单卡 latest-wins：新卡直接覆盖旧卡（与官方 todo toolview 同语义）
      regJsEl(ev.js, addTodoCard(nd.todos));
    } else if (ev.type === "command/run" || ev.type === "command/done") {
      regJsEl(ev.js, addCmdLine(ev.type, nd));
    } else if (ev.type === "llm/retry") {
      const fail =
        typeof nd.failure === "string"
          ? nd.failure
          : String(nd.failure?.message ?? nd.failure?.code ?? JSON.stringify(nd.failure ?? ""));
      regJsEl(
        ev.js,
        addSysLine(
          `模型请求重试（第 ${nd.retry ?? "?"}${nd.maxRetries ? `/${nd.maxRetries}` : ""} 次，${nd.delayMs ?? 0}ms 后）：${fail.slice(0, 160)}`,
        ),
      );
    } else if (ev.type === "llm/retry-started") {
      regJsEl(ev.js, addSysLine(`重试请求已发出（第 ${nd.retry ?? "?"} 次）`));
    } else if (ev.type === "adapter/error") {
      // 适配器错误信封：红字步骤行，随事件流记录便于切回回放
      const t =
        textOfBlocks(nd.message?.content ?? nd.content) ||
        String(nd.message ?? nd.error?.message ?? nd.error ?? "请求失败").trim();
      if (t) regJsEl(ev.js, addStep(t, true));
    }
    // session/title / image/offload / plan/mode：元数据不渲染；
    // approval/*：审批卡走快照通道（task.approval），信封仅留档防未来双卡；
    // turn/start|end、step/start|end：状态文案/回合耗时由快照 statusText 与面板本地计时驱动，不重复渲染
    else if (ev.surfaceOp) applySurfaceOp(ev); // 非 surface 消息携带 replace（罕见）也照常折叠
  }

  // 回放事件流（0.10.0 单轨口径，taskGone 重挂/会话切换共用）：与增量消费同一条 renderEnvelope 路径，
  // 回答交付、过程折叠条、压缩 replace 折叠语义与 live 完全一致
  function replayEvents(events, opts = {}) {
    for (const ev of events ?? []) renderEnvelope(ev, opts.incremental ? { incremental: true } : {});
    if (opts.live) return; // 运行中会话：最后一轮保持流式态，后续事件继续增量刷新同一回答区
    flushEnvelopeAnswer(false);
    collapseProcess(); // 收尾兜底：最后一轮可能没有回答结尾
  }

  // 降级统计埋点：legacy 备胎触发次数 + 最近原因（localStorage 持久，诊断面板展示）。
  // 目的：为「是否彻底移除 marked 备胎」的决策积累真实触发率数据
  const LEGACY_STAT_KEY = "dsh-assistant-legacy-stat";
  function readLegacyStat() {
    try {
      const s = JSON.parse(localStorage.getItem(LEGACY_STAT_KEY) || "{}");
      return { count: s.count || 0, lastReason: s.lastReason || "", lastAt: s.lastAt || "" };
    } catch {
      return { count: 0, lastReason: "", lastAt: "" };
    }
  }
  function bumpLegacyStat(reason) {
    try {
      const s = readLegacyStat();
      s.count += 1;
      s.lastReason = String(reason).slice(0, 120);
      s.lastAt = new Date().toLocaleString();
      localStorage.setItem(LEGACY_STAT_KEY, JSON.stringify(s));
    } catch {
      /* localStorage 不可用（隐私模式等）不影响渲染本身 */
    }
  }
  // marked 轻量渲染（DSH 管线失败时的 fallback）
  function renderMdLegacy(div, text, reason) {
    bumpLegacyStat(reason || "未知原因");
    try {
      div.innerHTML = renderMd(text);
    } catch (e) {
      console.warn("[dsh-assistant] marked 渲染失败，显示原文：", e);
      div.textContent = text;
      return;
    }
    // ```dsh-ui 围栏 → GenUI sandbox iframe 渲染（解析失败保留代码块）
    for (const pre of [...div.querySelectorAll("pre code.language-dsh-ui")].map((c) => c.closest("pre"))) {
      if (!pre) continue;
      const frame = buildGenuiFrame(pre.textContent);
      if (frame) pre.replaceWith(frame);
    }
    // 普通围栏代码：语法着色 + 右上角语言标签（对齐 DSH web UI；hljs 失败/缺失时保留纯色代码块）
    for (const pre of div.querySelectorAll("pre")) {
      const code = pre.querySelector("code");
      if (!code) continue;
      try {
        globalThis.hljs?.highlightElement(code);
      } catch {
        /* 高亮失败不影响渲染 */
      }
      const m = /language-([\w#+-]+)/.exec(code.className);
      if (m) {
        const tag = document.createElement("span");
        tag.className = "lang";
        tag.textContent = m[1];
        pre.appendChild(tag);
      }
    }
  }

  // ---------- 回合回复操作条：复制 + 用量与时间（对齐 DSH web UI）----------
  function flashTip(tip, text) {
    tip.textContent = text;
    tip.hidden = false;
    setTimeout(() => {
      tip.hidden = true;
    }, 2000);
  }
  // 操作条挂到指定回答段下方（由 finalizeTurnEnd 等内容稳定后调用，不再自带重试）；
  // 已有操作条不重复挂（面板刷新重放事件时也只挂一次）
  function attachActionBarTo(target) {
    if (!target?.isConnected) return;
    if (target.querySelector(".act-bar")) return;
    const text = target.textContent; // 挂条前取纯文本供复制
    const bar = document.createElement("div");
    bar.className = "act-bar";
    const tip = document.createElement("span");
    tip.className = "tip";
    tip.hidden = true;
    const copyBtn = document.createElement("button");
    copyBtn.title = "复制";
    copyBtn.setAttribute("aria-label", "复制");
    copyBtn.innerHTML =
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
    copyBtn.addEventListener("click", async () => {
      await copyText(text);
      flashTip(tip, "已复制");
    });
    const doneAtEl = document.createElement("span");
    doneAtEl.className = "meta"; // 复制 icon 右侧：回答完成时刻（DSH 同款）
    // 完成时刻取本回合最后一条 assistant 消息时间（0.10.27：取挂条墙钟晚挂/重放偏差数分钟；取 turn/end 又因
    // 比最后消息晚 ~20ms，跨分钟边界会显示成下一分钟——远程实测 16:04 vs DSH 原生 16:03）
    doneAtEl.textContent = new Date(turnAnsTs || turnLastTs || Date.now()).toTimeString().slice(0, 5);
    const sp = document.createElement("span");
    sp.className = "sp";
    bar.append(copyBtn, tip, doneAtEl, sp); // 用时在折叠条摘要（DSH「已完成，用时 X」样式），不展示用量
    target.appendChild(bar);
    stepsEl.scrollTop = stepsEl.scrollHeight;
  }

  // ---------- relay 目标解析（native 用设置里的 baseURL/token；v48 等代理型用插件内置远端地址）----------
  function normModeId(id) {
    return String(id || "native");
  }
  function relayModeForSessionId(sid) {
    if (!sid) return "";
    const e = loadSessionList().find((s) => s.sessionId === sid);
    return e ? normModeId(e.adapterId || "native") : "";
  }
  function relayModeForTaskId(tid) {
    if (!tid) return "";
    const e = loadSessionList().find((s) => s.taskId === tid);
    return e ? normModeId(e.adapterId || "native") : "";
  }
  // 当前上下文对应的模式：活跃会话 > 活跃任务 > 全局选中的模式
  function resolveRelayModeId(cfg) {
    return (
      relayModeForSessionId(activeSessionId) ||
      relayModeForTaskId(activeTaskId) ||
      normModeId(cfg?.adapterId || currentAdapterId || "native")
    );
  }
  // 按模式解析 relay 地址/token：代理型取插件内置 relayProxy（不可被设置覆盖）；其余回落 native 设置
  async function relayTargetForMode(modeId, cfg) {
    const id = normModeId(modeId);
    if (isRelayProxyAdapterId(id)) {
      let adapter = null;
      try {
        adapter = await loadAdapter(id);
      } catch (e) {
        return { modeId: id, baseURL: "", token: "", ready: false, hint: `适配器 ${id} 加载失败：${String(e?.message ?? e)}` };
      }
      const proxy = adapter?.relayProxy;
      const baseURL = String(proxy?.baseURL ?? "").trim().replace(/\/+$/, "");
      const token = String(proxy?.token ?? "").trim();
      const ready = !!baseURL && !!token;
      return {
        modeId: id,
        baseURL,
        token,
        ready,
        hint: ready ? "" : `模式 ${id} 未配置内置 relay 地址或 token`,
      };
    }
    const baseURL = String(cfg?.baseURL ?? "").trim().replace(/\/+$/, "");
    const token = String(cfg?.apiKey ?? "");
    const ready = missingRelayFields(cfg).length === 0;
    return { modeId: "native", baseURL, token, ready, hint: ready ? "" : nativeConfigHint(cfg) };
  }

  // 配置优先级：前端 JS 配置（plugins/native/config.js、data-*/mountPanel(init)、扩展 config.js）> 覆盖层（扩展=chrome.storage / 页面=localStorage）> 内置默认值
  // 前端 JS 配置了哪一项，该项即锁定只读并以配置值为准（不再有 editable 开关）
  async function readCfg() {
    if (!isExt) await loadPluginManifest(); // 先保证插件清单就绪，避免已保存的适配器 id 在清单未到时误回落 native
    const nativeCfg = await loadNativeConfig(); // plugins/native/config.js（可选）：原生模式默认配置
    const o = await cfgOverrides();
    const zip = isExt ? globalThis.DEFAULTS : null; // zip 注入 config.js 先于本脚本加载
    const cfg = { ...DEFAULTS, ...nativeCfg, ...INIT }; // init 含 script 标签 data-* 自动挂载传入的 token/baseURL，必须参与合并
    if (zip?.baseURL) cfg.baseURL = zip.baseURL;
    if (zip?.apiKey) cfg.apiKey = zip.apiKey; // zip 注入的 token 权威，storage 残留值不得覆盖
    if (zip?.aiLevel) cfg.aiLevel = zip.aiLevel;
    if (zip?.customPrompt) cfg.customPrompt = zip.customPrompt;
    if (zip?.workspace) cfg.workspace = zip.workspace;
    const pick = (v) => (typeof v === "string" ? v.trim() : "");
    const sameURL = (a, b) => pick(a).replace(/\/+$/, "") === pick(b).replace(/\/+$/, "");
    // 前端 JS 显式配置了哪些项：nativeCfg / mountPanel(init) 有非空值即锁定；
    // 扩展 config.js 自带默认 baseURL/aiLevel，只有与内置默认不同（或注入了非空 token）才算显式配置
    const lock = {
      baseURL:
        !!pick(nativeCfg?.baseURL) ||
        !!pick(INIT.baseURL) ||
        (!!pick(zip?.baseURL) && !sameURL(zip.baseURL, DEFAULTS.baseURL)),
      token:
        !!pick(nativeCfg?.apiKey ?? nativeCfg?.token) ||
        !!pick(INIT.apiKey ?? INIT.token) ||
        !!pick(zip?.apiKey),
      workspace: !!pick(nativeCfg?.workspace) || !!pick(INIT.workspace) || !!pick(zip?.workspace),
      aiLevel: !!pick(nativeCfg?.aiLevel) || !!pick(INIT.aiLevel) || (!!pick(zip?.aiLevel) && pick(zip.aiLevel) !== "dsh"),
      adapterId: !!pick(nativeCfg?.adapterId) || !!pick(INIT.adapterId),
    };
    // 前端 JS 显式配置的适配器参数逐项锁定（nativeCfg / mountPanel 全局配置或 data-*）
    const adapterSettingLock = {};
    for (const src of [nativeCfg?.relaySettings, INIT.relaySettings]) {
      if (src && typeof src === "object" && !Array.isArray(src)) for (const k of Object.keys(src)) adapterSettingLock[k] = true;
    }
    // 未锁定的项允许覆盖层切换（留空回落 init/默认值）；锁定的项忽略本机覆盖
    if (!lock.baseURL) cfg.baseURL = o.baseURL || cfg.baseURL;
    if (!lock.token) cfg.apiKey = o.token || cfg.apiKey;
    cfg.customPrompt = o.customPrompt || cfg.customPrompt;
    // 旧档位名迁移：read/browser/browserFx→page；页面版封顶 L4 且档位名必须合法（all/L5 等非法值→dsh）
    if (!lock.aiLevel) cfg.aiLevel = { read: "page", browser: "page", browserFx: "page" }[o.aiLevel] || o.aiLevel || cfg.aiLevel;
    if (!isExt && (cfg.aiLevel === "all" || !["none", "page", "site", "dsh", "dshonly"].includes(cfg.aiLevel)))
      cfg.aiLevel = "dsh";
    lock.relaySettings = adapterSettingLock;
    cfg.lockedFields = lock;
    if (!lock.workspace) cfg.workspace = o.workspace || cfg.workspace;
    cfg.workspaceRaw = cfg.workspace; // 保留原始串（含 JSON 映射串）供设置面板回显；下面命中映射时 workspace 会被置空
    // data-workspace 传 JSON「路由→目录」映射时改挂 workspaceMap（多模块多工作空间）；解析失败 warn 后回退单路径
    const wsParsed = parseWorkspaceMap(cfg.workspace);
    if (wsParsed.map) {
      cfg.workspaceMap = wsParsed.map;
      cfg.workspace = ""; // JSON 串不是合法路径，不能当单路径回退值
    } else if (wsParsed.invalid) console.warn("[dsh-assistant] data-workspace JSON 解析失败，按单路径处理");
    // data-transport 已随 0.10.13 删 SSE 通道失效：面板恒为纯长轮询，该属性保留读取但不再分流
    // 页面版无 panelBase（非 currentScript 挂载）时兜底用 relay 地址所在目录
    if (!isExt && !panelBase) panelBase = cfg.baseURL;
    // relay 模式：未登记/扩展版回落 native；relaySettings 覆盖层与默认值合并
    const knownAdapterIds = new Set(["native", ...adapterManifest.map((a) => a.id)]);
    const rawAdapterId = String((lock.adapterId ? cfg.adapterId : o.adapterId || cfg.adapterId) || "native").trim() || "native";
    cfg.adapterId = !isExt && knownAdapterIds.has(rawAdapterId) ? rawAdapterId : "native";
    cfg.relaySettings = { ...(cfg.relaySettings && typeof cfg.relaySettings === "object" ? cfg.relaySettings : {}) };
    for (const [k, v] of Object.entries(o.relaySettings && typeof o.relaySettings === "object" ? o.relaySettings : {})) {
      if (!adapterSettingLock[k]) cfg.relaySettings[k] = v;
    }
    currentAdapterId = cfg.adapterId;
    // 当前上下文（活跃会话/任务所属模式，否则全局所选模式）的有效 relay 配置
    cfg.relayModeId = resolveRelayModeId(cfg);
    cfg.relayTarget = await relayTargetForMode(cfg.relayModeId, cfg);
    nativeRelayReady = cfg.relayTarget.ready;
    return cfg;
  }
  // 扩展版经 background SW 发起普通 REST：页面源对 127.0.0.1 的请求在 HTTP 非安全上下文会被 Chrome LNA 拦截
  function extRestFetch(url, init) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(
          { type: "relay-fetch", url, method: init.method, headers: init.headers, body: init.body },
          (res) => {
            const le = chrome.runtime.lastError;
            if (le) return reject(new TypeError(`Failed to fetch: ${le.message || "扩展后台无响应"}`));
            if (!res) return reject(new TypeError("Failed to fetch: 扩展后台无响应"));
            if (res.error) return reject(new TypeError(`Failed to fetch: ${res.error}`));
            const nullBody = res.status === 204 || res.status === 205 || res.status === 304;
            resolve(
              new Response(nullBody ? null : res.body ?? "", {
                status: res.status,
                statusText: res.statusText || "",
                headers: res.contentType ? { "content-type": res.contentType } : {},
              }),
            );
          },
        );
      } catch (e) {
        reject(new TypeError(`Failed to fetch: ${String(e?.message ?? e)}`));
      }
    });
  }

  // 扩展版经 background Port 读取 SSE：SW fetch 后逐块回传字符串，这里组装成标准 Response 流交给现有解析逻辑
  function extSseFetch(url, { headers, signal } = {}) {
    return new Promise((resolve, reject) => {
      let port;
      try {
        port = chrome.runtime.connect({ name: "dsh-relay-sse" });
      } catch (e) {
        reject(new TypeError(`Failed to fetch: ${String(e?.message ?? e)}`));
        return;
      }
      let settled = false; // 是否已 resolve 出 Response
      let finished = false; // 流已收尾/已中断
      let portClosed = false; // Port 只需断开一次
      let ctrl = null;
      const enc = new TextEncoder();
      const closePort = (sendAbort) => {
        if (portClosed) return;
        portClosed = true;
        try {
          if (sendAbort) port.postMessage({ type: "abort" });
        } catch {}
        try {
          port.disconnect();
        } catch {}
      };
      const stop = (sendAbort) => {
        finished = true;
        closePort(sendAbort);
      };
      const stream = new ReadableStream({
        start(c) {
          ctrl = c;
        },
        cancel() {
          stop(true);
        },
      });
      port.onMessage.addListener((m) => {
        if (!m || typeof m !== "object") return;
        if (m.type === "open") {
          if (settled) return;
          settled = true;
          const nullBody = m.status === 204 || m.status === 205 || m.status === 304;
          const respHeaders = m.contentType ? { "content-type": m.contentType } : {};
          if (m.status >= 200 && m.status < 300 && !nullBody && m.body === undefined) {
            resolve(new Response(stream, { status: m.status, statusText: m.statusText || "", headers: respHeaders }));
          } else {
            // HTTP 错误响应按真实 Response 回传（调用方需读 404/403 等业务语义与 error 详情）
            finished = true;
            try {
              ctrl?.close();
            } catch {}
            closePort(false);
            resolve(new Response(nullBody ? null : m.body ?? "", { status: m.status, statusText: m.statusText || "", headers: respHeaders }));
          }
          return;
        }
        if (m.type === "chunk") {
          if (!finished && m.data) {
            try {
              ctrl?.enqueue(enc.encode(m.data));
            } catch {}
          }
          return;
        }
        if (m.type === "end") {
          if (!finished) {
            finished = true;
            try {
              ctrl?.close();
            } catch {}
          }
          closePort(false);
          return;
        }
        if (m.type === "error") {
          if (!settled) {
            settled = true;
            finished = true;
            reject(new TypeError(`Failed to fetch: ${m.message || "network error"}`));
          } else if (!finished) {
            finished = true;
            try {
              ctrl?.error(new TypeError(`Failed to fetch: ${m.message || "network error"}`));
            } catch {}
          }
          closePort(false);
        }
      });
      port.onDisconnect.addListener(() => {
        if (!settled) {
          settled = true;
          finished = true;
          reject(new TypeError("Failed to fetch: 扩展后台连接已断开"));
        } else if (!finished) {
          finished = true;
          try {
            ctrl?.close();
          } catch {}
        }
      });
      const onAbort = () => {
        if (!settled) {
          settled = true;
          finished = true;
          reject(new TypeError("Aborted"));
        } else if (!finished) {
          finished = true;
          try {
            ctrl?.close();
          } catch {}
        }
        closePort(true); // finished 已置位，直接发 abort 并断开（stop 会早退）
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      try {
        port.postMessage({ type: "start", url, headers: headers || {} });
      } catch (e) {
        stop(false);
        if (!settled) {
          settled = true;
          reject(new TypeError(`Failed to fetch: ${String(e?.message ?? e)}`));
        }
      }
    });
  }

  async function rawFetch(path, opts = {}) {
    const { relayMode, stream: wantStream, ...fetchOpts } = opts;
    const cfg = await readCfg();
    const target =
      relayMode && normModeId(relayMode) !== cfg.relayModeId
        ? await relayTargetForMode(relayMode, cfg)
        : cfg.relayTarget;
    relayBase = target.baseURL || cfg.baseURL; // GenUI iframe runtime 地址引用；页面版 core 加载 URL 也基于此
    void loadCore(); // 预取渲染核心（不阻塞；失败静默降级 marked）
    // relay 未配置时统一拦截（兜底：未配置不得访问 relay）
    if (!target.ready) throw new Error(target.hint || nativeConfigHint(cfg) || "原生模式未配置");
    // 注意：登记簿拉取（mergeRemoteSessions）绝不能挂在这里——api 是全请求出口，
    // 而 mergeRemoteSessions 内部也调 api，挂这里 = 无限互递归，页面秒吃数 GB 内存后 OOM（0.8.12~0.8.14 实际事故）。
    // 已移至 mountPanel 末尾启动段一次性调用。
    const url = `${target.baseURL}${path}`;
    const headers = {
      ...(target.token
        ? { authorization: `Bearer ${target.token}`, "x-relay-token": target.token }
        : {}), // token 留空 = 代理鉴权模式：凭据由后端代理统一注入，前端不暴露口令；x-relay-token 供 relay 在代理改写 Authorization 时仍校验显式口令
      ...(fetchOpts.body ? { "content-type": "application/json" } : {}),
    };
    // 扩展版：所有 relay 请求下沉到 background SW 发出（不受页面源 CORS/CSP/LNA 限制）
    if (isExt) {
      return wantStream
        ? extSseFetch(url, { headers, signal: fetchOpts.signal })
        : extRestFetch(url, { method: fetchOpts.method || "GET", headers, body: fetchOpts.body });
    }
    return fetch(url, {
      ...fetchOpts,
      cache: "no-store", // 长轮询/结果回传绝不吃缓存：旧快照 command 重投会造成 410 死循环（0.10.29 实测）
      headers,
    });
  }
  async function api(path, opts = {}) {
    const r = await rawFetch(path, opts);
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data?.error?.message || `HTTP ${r.status}`);
    return data;
  }

  // tabKey：每标签页唯一且跨导航稳定（http 内网页面非安全上下文，randomUUID 可能缺失）
  let tabKey = sessionStorage.getItem("dshAiTabKey");
  if (!tabKey)
    sessionStorage.setItem(
      "dshAiTabKey",
      (tabKey = crypto.randomUUID?.() ?? `t${Date.now()}-${Math.random().toString(36).slice(2)}`),
    );

  const pageKey = () => location.host + location.pathname; // 经验 key，去 query 防单据 id 碎片化
  const siteId = siteOrigin(); // 站点标识（origin）：配置覆盖与会话列表按站点隔离（RM/IPM 不同域不串用）

  // 会话归属标识（0.11.3）：存 localStorage 的随机串，标在本浏览器新建的会话上。会话列表默认只显示
  // 「本工作区 + 本浏览器新建」的会话；没有归属的旧会话照常显示（否则升级后历史会话全部消失）
  const OWNER_KEY = "dshAiOwner";
  const ownerId =
    (() => {
      try { return localStorage.getItem(OWNER_KEY); } catch { return ""; }
    })() ||
    (() => {
      const id = crypto.randomUUID?.() ?? `o${Date.now()}-${Math.random().toString(36).slice(2)}`;
      try { localStorage.setItem(OWNER_KEY, id); } catch {}
      return id;
    })();
  const isOwnSession = (s) => !s.owner || s.owner === ownerId;

  // ---------- 页面命令执行器 ----------
  let pc = null;
  async function ensureController() {
    if (!pc) {
      // page-agent 注入：扩展版走 web_accessible_resources（构建期 IS_EXT 折叠保留此分支）
      if (IS_EXT) await import(chrome.runtime.getURL("vendor/page-agent.js"));
      // 页面版与面板同域同世界，相对路径动态 import（构建期内联；复用 extension/vendor 唯一副本）
      else await import("../../extension/vendor/page-agent.js");
      pc = new window.PageController({ highlightLabelOpacity: 0 });
    }
    return pc;
  }
  // 适配器模式页面只读：抓当前页面内容（与 browser_get_state 同款页面树），失败降级 innerText
  const PAGE_CONTEXT_MAX = 30000;
  async function capturePageContext() {
    const base = { url: location.href, title: document.title || "" };
    try {
      const c = await ensureController();
      const st = await c.getBrowserState();
      const text = [st.header, st.content, st.footer].filter(Boolean).join("\n").trim();
      if (text) return { url: st.url || base.url, title: st.title || base.title, text: text.slice(0, PAGE_CONTEXT_MAX) };
    } catch (e) {
      console.warn("[dsh-assistant] 页面树抓取失败，降级 innerText：", e);
    }
    let text = "";
    try {
      text = String(document.body?.innerText ?? "").trim();
    } catch {}
    return { ...base, text: text.slice(0, PAGE_CONTEXT_MAX) };
  }
  const wrap = (r) => ({ ok: !!r?.success, message: String(r?.message ?? "") });

  function normText(s) {
    return (s || "").replace(/\s+/g, "");
  }
  // 按标签找输入框：label[for] → label 包裹 → UI 库表单项容器
  function findInputByLabel(label) {
    const target = normText(label);
    let loose = null;
    for (const lb of document.querySelectorAll("label")) {
      const text = normText(lb.textContent);
      if (text !== target && !(loose === null && text && text.includes(target))) continue;
      const input =
        (lb.htmlFor && document.getElementById(lb.htmlFor)) ||
        lb.querySelector("input,textarea") ||
        lb.parentElement?.querySelector("input,textarea");
      if (input) {
        if (text === target) return input;
        loose = input;
      }
    }
    if (loose) return loose;
    for (const item of document.querySelectorAll(
      '.el-form-item,.ant-form-item,[class*="form-item"],[class*="FormItem"]',
    )) {
      const lt = item.querySelector('label,[class*="label"]');
      if (lt && normText(lt.textContent) === target) return item.querySelector("input,textarea");
    }
    return null;
  }
  // 日期/下拉等只读组件拒绝直填，指引走点击路径
  function fillByLabel(label, value) {
    const input = findInputByLabel(label);
    if (!input)
      return {
        ok: false,
        message: `未找到标签为"${label}"的输入框，请改用 browser_get_state 后按索引操作`,
      };
    if (
      input.tagName === "INPUT" &&
      (input.readOnly ||
        input.closest(
          ".el-date-editor,.el-select,.el-autocomplete,.el-cascader,.el-dropdown,[class*=datepicker],[class*=date-picker],[class*=DatePicker],[class*=select],[class*=dropdown]",
        ))
    )
      return {
        ok: false,
        message: `"${label}" 是日期/下拉选择类组件（只读），直接填写赋不上值：请先用 browser_click 点击该字段展开面板/选项列表，再点击具体选项或日期格子（日期面板可用翻页箭头切换年月）`,
      };
    // 原型 setter 绕过 Vue/React 劫持，再派发事件触发框架响应
    const proto = input.tagName === "TEXTAREA" ? HTMLTextAreaElement : HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(proto.prototype, "value").set;
    input.focus();
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    input.blur();
    return { ok: true, message: `已填写"${label}" = "${value}"` };
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // 收集可见下拉选项（限定 scope 避免多个面板串扰）：精确匹配优先，其次包含
  function findOptionIn(scope, target) {
    let loose = null;
    for (const el of scope.querySelectorAll(
      '.el-select-dropdown__item,.el-cascader-node,.el-dropdown-menu__item,.ant-select-item,.ant-dropdown-menu-item,li[class*="option"],[class*="select-item"]',
    )) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const t = normText(el.textContent);
      if (!t || t.length > 40) continue;
      if (t === target) return el;
      if (loose === null && t.includes(target)) loose = el;
    }
    return loose;
  }
  // 打开中的下拉浮层选择器（Element Plus 隐藏面板 aria-hidden=true；antd hidden class）
  const OPEN_POPPER = '.el-popper[aria-hidden="false"], .ant-select-dropdown:not(.ant-select-dropdown-hidden)';
  // 优先当前激活面板（Element Plus 隐藏面板 aria-hidden=true；antd hidden class），找不到再全局兜底
  function findDropdownOption(text) {
    const target = normText(text);
    const active = document.querySelectorAll(OPEN_POPPER);
    for (const scope of active) {
      const hit = findOptionIn(scope, target);
      if (hit) return hit;
    }
    return findOptionIn(document, target);
  }
  // 组件库无关兜底：点开后「新出现/新可见」元素里找文本匹配的选项行（任何库的下拉都是点击后浮层出现）
  function findNewOption(before, text) {
    const target = normText(text);
    let best = null;
    let loose = null;
    for (const el of document.querySelectorAll("body *")) {
      if (before.has(el)) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const t = normText(el.textContent);
      if (!t || t.length > 40) continue;
      if (t === target) {
        // 父子同文本取最深（避免命中面板容器）
        if (!best || best.contains(el)) best = el;
      } else if (!loose && t.includes(target)) loose = el;
    }
    return best ?? loose;
  }
  function clickOption(el) {
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"])
      el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
  }
  // 兜底：面板第一个可见选项（优先激活面板类名行，未知库取新增可见叶子）
  function pickFirstOption(before) {
    const active = document.querySelectorAll(OPEN_POPPER);
    const sel =
      '.el-select-dropdown__item,.el-cascader-node,.el-dropdown-menu__item,.ant-select-item,.ant-dropdown-menu-item,li[class*="option"]';
    for (const scope of active.length ? active : [document]) {
      for (const el of scope.querySelectorAll(sel)) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) return el;
      }
    }
    if (!before) return null;
    for (const el of document.querySelectorAll("body *")) {
      if (before.has(el) || ![...el.children].every((c) => !normText(c.textContent))) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && normText(el.textContent)) return el;
    }
    return null;
  }
  // 下拉点选同样过高危确认（行操作菜单「删除」项可经 browser_select 触达）；返回拒绝结果或 null
  async function confirmOptionClick(el) {
    if (el && isDangerClick(el) && !(await askDangerConfirm(el)))
      return {
        ok: false,
        message: "用户拒绝了该高危操作，禁止重试；如确需执行请先向用户说明理由",
      };
    return null;
  }

  // 下拉一步到位：原生 select 直选；自定义下拉（el-select/antd 等）点开面板按文本点选
  // 残留浮层收口：上轮失败的旧面板不关，下轮 get_state 会让面板选项占索引（漂移）且两面板并存匹配串台
  function closeLeftoverPoppers() {
    const active = document.querySelector(
      OPEN_POPPER + ", .el-picker-panel, .el-cascader__dropdown",
    );
    if (!active) return false;
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"])
      document.body.dispatchEvent(
        new MouseEvent(type, { bubbles: true, cancelable: true, view: window }),
      );
    return true;
  }
  async function selectByText(index, text) {
    const label = `（index ${index}）`;
    if (text == null || String(text).trim() === "")
      return { ok: false, message: `browser_select${label} 的 text 为空，禁止盲选` };
    const c = await ensureController();
    const native = wrap(await c.selectOption(index, String(text)));
    if (native.ok) return native;
    let denied = await confirmOptionClick(c.selectorMap.get(index)?.ref); // 打开面板的点击也可能落在删除按钮上
    if (denied) return denied;
    // 点开前先收掉残留面板（上一轮失败留下的），防两面板并存让索引漂移、选项匹配串台
    if (closeLeftoverPoppers()) await sleep(250);
    // 点开前快照：点开后新出现的浮层 = 面板（类名识别不到的组件库也能找到选项）
    const before = new Set();
    for (const el of document.querySelectorAll("body *")) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) before.add(el);
    }
    const open = wrap(await c.clickElement(index));
    if (!open.ok) return { ok: false, message: `打开下拉失败${label}：${open.message}` };
    await sleep(400);
    const opt = findDropdownOption(text) ?? findNewOption(before, text);
    if (!opt) {
      // 匹配不到就默认选第一个，字段不留空；模型可在后续步骤改选
      const fallback = pickFirstOption(before);
      if (!fallback)
        return {
          ok: false,
          message: `下拉面板中未找到「${text}」且无可见选项${label}，请 browser_click 该字段后重试`,
        };
      denied = await confirmOptionClick(fallback);
      if (denied) return denied;
      clickOption(fallback);
      await sleep(300);
      const picked = normText(fallback.textContent).slice(0, 40);
      return {
        ok: true,
        message: `未找到「${text}」，已默认选第一个「${picked}」；如需其他值请重新 browser_select 指定`,
      };
    }
    denied = await confirmOptionClick(opt);
    if (denied) return denied;
    clickOption(opt);
    await sleep(300);
    return { ok: true, message: `已选择「${text}」` };
  }

  // 推断输入框所属字段的标签文本（label[for] → aria-label → placeholder → 表单容器 label → 表格表头/左格）
  function fieldLabel(el) {
    if (!el) return "";
    const grab = (n) => (n?.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 30);
    if (el.id) {
      const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (l) return grab(l);
    }
    const aria = el.getAttribute("aria-label");
    if (aria) return aria.trim().slice(0, 30);
    const ph = el.getAttribute("placeholder");
    if (ph) return ph.trim().slice(0, 30);
    const item = el.closest(".el-form-item,[class*=form-item],[class*=FormItem]");
    const lb = item?.querySelector(".el-form-item__label,label,[class*=label]");
    if (lb && !lb.contains(el)) return grab(lb);
    const td = el.closest("td");
    if (td) {
      const tr = td.parentElement;
      const idx = [...tr.children].indexOf(td);
      const head = tr.closest("table")?.querySelectorAll("thead th")[idx];
      if (head) return grab(head);
      return grab(td.previousElementSibling);
    }
    return "";
  }

  // 高危操作点击二次确认：命中删除/支付/发送/提交等不可逆语义的元素先在面板弹确认卡，用户点「确认执行」才放行
  const DANGER_RE =
    /删除|移除|清空|销毁|作废|注销|撤销|卸载|格式化|支付|付款|转账|汇款|退款|结算|提交订单|确认收货|提交|发送|发布|递交|delete|remove|destroy|purge|pay|payment|checkout|transfer|refund|submit|send|publish/i;
  function isDangerClick(el) {
    if (!el) return false;
    const attrs = ["title", "aria-label", "class", "data-action"]
      .map((a) => el.getAttribute(a) || "")
      .join(" ");
    return DANGER_RE.test(`${el.textContent || ""} ${attrs}`);
  }
  function askDangerConfirm(el) {
    return new Promise((resolve) => {
      const label = (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 50) || "(无文本)";
      const tip = document.createElement("div");
      tip.className = "ct";
      tip.textContent = `即将执行高危操作「${label}」（删除/支付/发送类，可能不可逆），确认执行？`;
      const ok = document.createElement("button");
      ok.className = "qsub";
      ok.textContent = "确认执行";
      const no = document.createElement("button");
      no.className = "qopt";
      no.textContent = "取消";
      let tick;
      const done = (v) => {
        clearInterval(tick);
        cboxEl.hidden = true;
        cboxEl.replaceChildren();
        resolve(v);
      };
      ok.addEventListener("click", () => done(true));
      no.addEventListener("click", () => done(false));
      cboxEl.replaceChildren(tip, ok, no);
      cboxEl.hidden = false;
      cboxEl.scrollIntoView({ block: "nearest" });
      setStatus("等待高危操作确认");
      tick = setInterval(() => cancelRequested && done(false), 500); // 手动停止视为取消
    });
  }

  // 禁导航档位（L2 及以下）的 execute_js 静态拦截：导航/新开窗口/注入 iframe 一律拒绝
  const NAV_JS_RE =
    /(?:window\s*\.\s*open\s*\(|location\s*(?:\.\s*(?:href|pathname|search|hash)\b)?\s*=(?!=)|location\s*\.\s*(?:assign|replace)\s*\(|<iframe\b|createElement\s*\(\s*['"`]iframe['"`]|history\s*\.\s*(?:pushState|replaceState|go|back|forward)\s*\()/i;
  // 禁导航档位点击前预检：指向其他页面或新标签页的链接直接拒绝（非链接交给主世界钩子兜底）
  function noNavClickReason(el) {
    const a = el?.closest?.("a[href]");
    if (!a) return "";
    const target = String(a.getAttribute("target") || "").toLowerCase();
    if (target && target !== "_self")
      return "智能等级限制：当前档位禁止导航，该链接会在新标签页/新窗口打开，已拦截。请仅基于当前页面完成任务。";
    const raw = String(a.getAttribute("href") || "").trim();
    if (!raw || /^(?:#|javascript:)/i.test(raw)) return "";
    try {
      const u = new URL(a.href, location.href);
      if (u.origin !== location.origin || u.pathname !== location.pathname || u.search !== location.search)
        return "智能等级限制：当前档位禁止导航，该链接指向其他页面，已拦截。请仅基于当前页面完成任务。";
    } catch {
      /* 非法 URL 交给浏览器默认行为/主世界钩子处理 */
    }
    return "";
  }
  async function withNavGuard(noNav, fn) {
    if (!noNav) {
      setNavGuard(false);
      return fn();
    }
    // 禁导航档位整段任务期间保持开启：跨世界点击事件/页面异步回调可能在本条命令返回后才触发
    const already = navGuardOn;
    setNavGuard(true);
    if (!already) await new Promise((r) => setTimeout(r, 0)); // 等主世界钩子收到开启指令再执行命令
    return fn();
  }

  async function runTool(tool, args) {
    const c = await ensureController();
    const cfg = await readCfg();
    // 面板侧按档位白名单再兜底一次（relay 已硬拦截顶层工具；这里补 batch 嵌套等运行时旁路）
    const lvlDef = AI_LEVELS[cfg.aiLevel];
    if (lvlDef?.allow && BROWSER_TOOLS.includes(tool) && !lvlDef.allow.browser.includes(tool))
      return {
        ok: false,
        message: lvlDef.deny ? lvlDef.deny(tool) : `智能等级限制：当前档位不允许 ${tool}`,
      };
    const noNav = !!lvlDef?.allow && !lvlDef.allow.browser.includes("browser_navigate");
    switch (tool) {
      case "browser_get_state": {
        const st = await c.getBrowserState();
        return { ok: true, message: `${st.header}\n\n${st.content}\n\n${st.footer}` };
      }
      case "browser_click": {
        const refEl = c.selectorMap.get(args.index)?.ref;
        const denied = await confirmOptionClick(refEl);
        if (denied) return denied;
        if (noNav) {
          const blocked = noNavClickReason(refEl);
          if (blocked) return { ok: false, message: blocked };
        }
        return withNavGuard(noNav, async () => wrap(await c.clickElement(args.index)));
      }
      case "browser_input": {
        const r = wrap(await c.inputText(args.index, args.text));
        if (r.ok) {
          // 回显字段标签：让模型每步都能发现「值填进了不相干字段」并自行纠正
          const el = c.selectorMap.get(args.index)?.ref;
          const label = fieldLabel(el);
          if (label)
            r.message = `已填入 index:${args.index}（该处标签:「${label}」）= ${String(args.text).slice(0, 40)}。若标签与你要填的字段不符，立即用 browser_input 重新填正确位置`;
        }
        return r;
      }
      case "browser_select":
        return selectByText(args.index, args.text);
      case "browser_scroll": {
        const dir = ["up", "down", "left", "right"].includes(args.direction)
          ? args.direction
          : "down";
        const px = Number(args.amount) > 0 ? Number(args.amount) : undefined;
        return wrap(
          dir === "left" || dir === "right"
            ? await c.scrollHorizontally({ right: dir === "right", pixels: px })
            : await c.scroll({ down: dir === "down", pixels: px }),
        );
      }
      case "browser_fill_by_label":
        return fillByLabel(args.label, args.text);
      case "browser_execute_js": {
        if (noNav && NAV_JS_RE.test(String(args.code ?? "")))
          return {
            ok: false,
            message:
              "智能等级限制：当前档位禁止导航（检测到 window.open / location 跳转 / iframe 注入 / history 导航代码，已拦截）。请仅基于当前页面完成任务。",
          };
        const r = wrap(await withNavGuard(noNav, () => c.executeJavascript(args.code)));
        if (!r.ok && /unsafe-eval|Content Security Policy|Refused to evaluate/i.test(r.message)) {
          // 页面 CSP 拦 eval：扩展版走 debugger 兜底（background Runtime.evaluate 不受 CSP 限制）
          if (isExt) {
            const bg = await new Promise((res) =>
              chrome.runtime.sendMessage({ type: "dsh-exec-js", code: args.code }, (v) =>
                res(v ?? { ok: false, message: "❌ background 无响应" }),
              ),
            );
            return bg;
          }
          return {
            ok: false,
            message: `${r.message}（页面版无 debugger 兜底：请宿主页面 CSP 放开 unsafe-eval，或避免 browser_execute_js）`,
          };
        }
        return r;
      }
      case "browser_navigate": {
        const raw = String(args?.url ?? "").trim();
        let target;
        try {
          target = new URL(raw);
        } catch {
          return { ok: false, message: `URL 无效：${raw.slice(0, 100)}（必须是 http/https 绝对地址）` };
        }
        if (!/^https?:$/.test(target.protocol))
          return { ok: false, message: "URL 必须是 http/https 绝对地址" };
        // 同域含子域校验（L3/L4；L5 all 导航不限域）：站点键 = hostname 末两段（IP 与单段主机名原样）
        const siteKey = (h) => {
          h = String(h ?? "").toLowerCase();
          return /^\d+\.\d+\.\d+\.\d+$/.test(h) || !h.includes(".")
            ? h
            : h.split(".").slice(-2).join(".");
        };
        if (cfg.aiLevel !== "all" && siteKey(target.hostname) !== siteKey(location.hostname))
          return {
            ok: false,
            message: `智能等级限制：仅允许同域（含子域）导航，目标 ${target.hostname} 与当前站点 ${location.hostname} 不同域，已拦截。`,
          };
        // 断点续传：命令回传才 settle，导航后新页面 loader 重轮询会再次收到本命令，
        // 此时目标已是当前页 → 直接回成功，模型即可继续操作新页面
        if (target.href === location.href)
          return { ok: true, message: `已导航到 ${target.href}，新页面已就绪` };
        setTimeout(() => {
          location.href = target.href;
        }, 50); // 略等结果回传 fetch 发出再跳转
        return { ok: true, message: `正在导航到 ${target.href}，新页面就绪后继续操作` };
      }
      default:
        return { ok: false, message: `未知命令：${tool}` };
    }
  }

  // ---------- 原生弹窗拦截（dialog-hook.js 主世界钩子，任务期启用） ----------
  const dialogLog = [];
  const navBlockLog = [];
  window.addEventListener("message", (e) => {
    if (e.data?.__dshDialog) dialogLog.push(e.data.__dshDialog);
    if (e.data?.__dshNavBlock) navBlockLog.push(e.data.__dshNavBlock);
    // GenUI iframe 内容高度自适应
    if (e.data?.type === "genui-height" && typeof e.data.h === "number") {
      const f = [...stepsEl.querySelectorAll("iframe.genui-frame")].find(
        (x) => x.contentWindow === e.source,
      );
      if (f) f.style.height = `${Math.min(Math.max(e.data.h, 60), 2400)}px`;
    }
  });
  let navGuardOn = false;
  let localOpenSaved = null;
  function openPanelWindow(url, target = "_blank") {
    const fn = localOpenSaved ? localOpenSaved.__dshOrig || localOpenSaved : window.open;
    return fn.call(window, url, target);
  }
  function setNavGuard(on) {
    if (navGuardOn === on) return;
    navGuardOn = on;
    window.postMessage({ __dshNavGuardCtl: { mode: on ? "on" : "off" } }, "*");
    // 本世界 window.open 兜底：扩展版 content script 隔离世界里的 eval 不经过主世界钩子
    if (on) {
      if (!localOpenSaved) {
        localOpenSaved = window.open;
        window.open = function (...args) {
          navBlockLog.push({ type: "window.open", url: String(args[0] ?? "").slice(0, 500) });
          return null;
        };
      }
    } else if (localOpenSaved) {
      window.open = localOpenSaved;
      localOpenSaved = null;
    }
  }
  const setDialogHook = (mode) => {
    window.postMessage({ __dshDialogCtl: { mode } }, "*");
    if (mode === "off") setNavGuard(false); // 任务收尾/切会话时恢复页面导航
  };
  // 取走本轮命令期间累积的弹窗记录，转成结果附注
  function drainDialogs(mark) {
    const lines = dialogLog.splice(mark).map((d) => {
      const ans =
        d.type === "alert"
          ? "已关闭"
          : d.type === "confirm"
            ? d.cancelled
              ? "已自动取消（高危操作护栏不放行）"
              : "已自动确认"
            : "已填默认值提交";
      return `${d.type}「${String(d.text).slice(0, 120)}」→ ${ans}`;
    });
    return lines.length ? `\n⚠️ 拦截到原生弹窗：${lines.join("；")}` : "";
  }
  // 禁导航档位拦截记录（dialog-hook 主世界钩子/本地 window.open 兜底捕获）
  function drainNavBlocks(mark) {
    const lines = navBlockLog.splice(mark).map((d) => {
      const url = String(d.url ?? "");
      return d.type === "window.open"
        ? `window.open(${url.slice(0, 120)})`
        : `点击链接跳转 ${url.slice(0, 120)}`;
    });
    return lines.length ? `\n⚠️ 禁导航已拦截：${lines.join("；")}` : "";
  }

  // 命令结果缓存（0.9.18）：命令投递是至少一次语义（回传才结算，重连/对账的快照会重发未结算命令），
  // 页面侧按 commandId 去重——重复投递不再执行（点击/提交类命令防重复触发真副作用），
  // 直接回传缓存结果：命令未结算则正常结算，已结算（404/410）则由 result POST 的 catch 静默丢弃。
  // sessionStorage 存活跨页面导航（tabKey 同源）；隐私模式不可用时退化为不去重，行为同旧版
  const CMD_CACHE_KEY = "dshAiCmdCache";
  const CMD_CACHE_CAP = 50; // 只留最近 N 条：命令都是回合内短生命周期，防长会话无限膨胀
  function cmdCacheGet(id) {
    try {
      const m = JSON.parse(sessionStorage.getItem(CMD_CACHE_KEY) || "{}");
      return m[id]?.value ?? null;
    } catch {
      return null;
    }
  }
  function cmdCacheSet(id, value) {
    try {
      const m = JSON.parse(sessionStorage.getItem(CMD_CACHE_KEY) || "{}");
      m[id] = { value, at: Date.now() };
      const entries = Object.entries(m);
      if (entries.length > CMD_CACHE_CAP)
        for (const [k] of entries.sort((a, b) => a[1].at - b[1].at).slice(0, entries.length - CMD_CACHE_CAP))
          delete m[k];
      sessionStorage.setItem(CMD_CACHE_KEY, JSON.stringify(m));
    } catch {
      /* 忽略：存不下就不去重 */
    }
  }

  async function executeCommand(cmd) {
    const mark = dialogLog.length;
    const navMark = navBlockLog.length;
    const r = await executeCommandInner(cmd);
    await new Promise((r) => setTimeout(r, 0)); // 等主世界 postMessage 拦截记录投递完再取走
    const note = drainDialogs(mark) + drainNavBlocks(navMark);
    return note ? { ...r, message: r.message + note } : r;
  }

  async function executeCommandInner(cmd) {
    try {
      if (cmd.tool !== "browser_batch") return await runTool(cmd.tool, cmd.args ?? {});
      const steps = Array.isArray(cmd.args?.steps) ? cmd.args.steps : [];
      if (!steps.length) return { ok: false, message: "browser_batch：steps 为空" };
      const results = [];
      const succeeded = []; // 成功步骤原文：relay 存剧本用（剔除失败步）
      const epoch = cmdEpoch;
      for (const [i, s] of steps.entries()) {
        if (cancelRequested || epoch !== cmdEpoch) // 手动停止，或用户已切到其他会话（后台会话不碰页面）
          return {
            ok: false,
            succeededSteps: succeeded,
            message:
              epoch !== cmdEpoch
                ? `用户已切换到其他会话，后台会话不能操作页面（第 ${i + 1} 步起共 ${steps.length - i} 步未执行）`
                : `已手动停止（第 ${i + 1} 步起共 ${steps.length - i} 步未执行）`,
          };
        const r = await runTool(s?.tool, s?.args ?? {});
        results.push(`第${i + 1}步 ${s?.tool}：${r.ok ? "成功" : `失败（${r.message}）`}`);
        if (r.ok) succeeded.push(s);
        if (!r.ok && cmd.args?.stopOnError)
          return {
            ok: false,
            succeededSteps: succeeded,
            message: `批量在第 ${i + 1} 步失败后停止（${steps.length - i - 1} 步未执行）：\n${results.join("\n")}`,
          };
      }
      const fails = results.filter((r) => r.includes("失败"));
      return {
        ok: !fails.length,
        succeededSteps: succeeded,
        message: fails.length
          ? `批量完成 ${steps.length} 步，其中 ${fails.length} 步失败：\n${results.join("\n")}`
          : `批量完成全部 ${steps.length} 步`,
      };
    } catch (e) {
      return { ok: false, message: String(e?.message ?? e) };
    }
  }

  // ---------- 任务轮询与提交 ----------
  let activeTaskId = 0;
  let activeSessionId = "";
  // ---------- 适配器模式（relay模式非原生）：本地会话状态、流→信封转换与运行循环 ----------
  const adapterSessions = new Map(); // sessionId -> { sessionId, taskId, adapterId, messages, events, seq, running, abort, promise }
  const ADAPTER_CHATS_KEY = "dshAiAdapterChats";
  const ADAPTER_ACTIVE_KEY = "dshAiActiveAdapter"; // 当前活跃适配器会话：刷新后自动恢复
  const ADAPTER_UNLOAD_KEY = "dshAiAdapterUnload"; // 页面刷新/关闭时仍在运行的适配器会话（下次恢复提示中断）
  const ADAPTER_EVENT_CAP = 400; // 本机持久化事件上限（防止长会话撑爆 localStorage）
  const ADAPTER_HISTORY_CAP = 60;
  function activeAdapterSession() {
    return activeSessionId ? adapterSessions.get(activeSessionId) || null : null;
  }
  // 适配器生命周期钩子上下文：活跃适配器会话优先，否则当前所选模式；session 为快照供插件判断会话是否就绪
  adapterLifecycleProvider = async () => {
    const cfg = await readCfg();
    const active = activeAdapterSession();
    const adapterId = active?.adapterId || cfg.adapterId;
    if (!isChatAdapterId(adapterId)) return null;
    const session = active
      ? {
          sessionId: active.sessionId,
          taskId: active.taskId,
          adapterId: active.adapterId,
          running: !!active.running,
          messageCount: active.messages?.length || 0,
          eventCount: active.events?.length || 0,
        }
      : null;
    return {
      adapterId,
      settings: cfg.relaySettings || {},
      session,
    };
  };
  function readAdapterChatStore() {
    try {
      const o = JSON.parse(localStorage.getItem(ADAPTER_CHATS_KEY) || "{}");
      return o && typeof o === "object" && !Array.isArray(o) ? o : {};
    } catch {
      return {};
    }
  }
  function saveAdapterChat(sess) {
    try {
      const all = readAdapterChatStore();
      all[sess.sessionId] = {
        adapterId: sess.adapterId,
        aiLevel: sess.aiLevel || "",
        running: !!sess.running,
        messages: sess.messages.slice(-ADAPTER_HISTORY_CAP),
        events: sess.events.slice(-ADAPTER_EVENT_CAP),
      };
      localStorage.setItem(ADAPTER_CHATS_KEY, JSON.stringify(all));
    } catch {
      /* 存储满/隐私模式：仅本页内存保留 */
    }
  }
  // 取出并清除某个会话的「刷新时仍在运行」标记
  function takeAdapterUnloadMark(sid) {
    if (!sid) return false;
    try {
      const list = JSON.parse(sessionStorage.getItem(ADAPTER_UNLOAD_KEY) || "[]");
      if (!Array.isArray(list) || !list.includes(sid)) return false;
      const rest = list.filter((x) => x !== sid);
      if (rest.length) sessionStorage.setItem(ADAPTER_UNLOAD_KEY, JSON.stringify(rest));
      else sessionStorage.removeItem(ADAPTER_UNLOAD_KEY);
      return true;
    } catch {
      return false;
    }
  }
  function restoreAdapterSession(entry) {
    const exist = adapterSessions.get(entry.sessionId);
    if (exist) return exist;
    const saved = readAdapterChatStore()[entry.sessionId];
    const adapterId = entry.adapterId || saved?.adapterId || "native";
    if (!isChatAdapterId(adapterId) || !saved) return null;
    const events = Array.isArray(saved.events) ? saved.events : [];
    const wasRunning =
      !!saved.running || takeAdapterUnloadMark(entry.sessionId); // 刷新前回合仍在运行：本地请求已随页面销毁中断，供恢复时提示
    const sess = {
      sessionId: entry.sessionId,
      taskId: entry.taskId || `adapter:${entry.sessionId}`,
      adapterId,
      aiLevel: entry.aiLevel || saved.aiLevel || "",
      messages: Array.isArray(saved.messages) ? saved.messages : [],
      events,
      seq: events.reduce((m, e) => Math.max(m, Number(e?.seq) || 0), 0),
      running: false,
      interrupted: wasRunning,
      abort: null,
      promise: null,
    };
    adapterSessions.set(sess.sessionId, sess);
    return sess;
  }
  const lastSeqByTask = new Map(); // 各任务已处理事件序号（0.8.31）：推送断连重连/接管时据此断点续传，不重不漏
  let cancelRequested = false; // 本地停止标志：中断 batch 循环、跳过后续命令执行
  // 当前回合首/末 journal 事件 time（epoch ms，lib 侧 ev.time ?? Date.now()）；fmtElapsed 据此算回合耗时
  let turnFirstTs = 0;
  let turnLastTs = 0;
  let turnAnsTs = 0; // 本回合最后一条 assistant/message 时间：操作条完成时刻以它为准（对齐 DSH 原生消息完成时刻；turn/end 晚 ~20ms，跨分钟边界时会差 1 分钟）
  // 清除 get_state 留下的元素索引标注框（vendor 只在路由变化时清理，任务结束需主动清）
  function clearHighlights() {
    try {
      for (const f of window._highlightCleanupFunctions || []) typeof f === "function" && f();
      window._highlightCleanupFunctions = [];
      document.querySelectorAll(".playwright-highlight-container").forEach((n) => n.remove());
    } catch {
      /* 清理失败不影响任务收尾 */
    }
  }
  // 任务收尾共享重置：停止标志/输入态/弹窗钩子/高亮残留/提问卡一次清干净
  function resetTask() {
    hideRelayRetry();
    killLiveLine(); // 清求索占位行：切会话/新开时旧循环虽停，占位行 DOM 会残留（0.10.28 全程不灭后必须显式清）
    clearStreamAnswer(); // 流式回答预览态随会话切换/新开一并清空
    envAnswer = null; // 回合交付缓冲随会话切换/新开清空，避免上一会话未落定回答被 flush 到新会话
    envAnswerJs = null;
    envAnswerSid = "";
    turnDelivs.clear();
    curThink = null;
    activeTaskId = 0;
    cancelRequested = false;
    chatMode = false;
    answeredApprovals.clear(); // 新任务不再受上一任务已答审批影响（同工具同理由的新审批须正常弹卡）
    pendingDelivFiles = null; // 切会话/新开：上个会话未落位的交付文件不带到新会话（0.10.51）
    pendingDelivTurn = -1;
    pendingDelivTarget = null;
    turnNo = 0; // 回合计数按会话事件流各自从 0 起：新会话有没有 turn/start 要重新判定
    sawTurnStart = false;
    sessionStorage.removeItem("dshAiTask");
    sessionStorage.removeItem(ADAPTER_ACTIVE_KEY);
    setRunning(false);
    setDialogHook("off");
    clearHighlights();
    closeLeftoverPoppers(); // 顺手收掉残留下拉浮层
    hideQuestion();
    qCallId = ""; // 提问卡游标随会话清空：切回仍在等待回答的会话时，同一 callId 的卡要能重新画出
    hideApproval();
    approvalKey = "";
  }
  // 事件游标失效时的消息流重建（0.11.24）：清空已渲染内容与回合级状态，保留任务/会话绑定与 chatMode，
  // 供 pollLoop 把游标归零后从服务端全量快照重放（不清 DOM 会与残留元素重复渲染同一批事件）
  function resetFlowForResync() {
    killLiveLine();
    clearStreamAnswer();
    envAnswer = null;
    envAnswerJs = null;
    envAnswerSid = "";
    turnDelivs.clear();
    curThink = null;
    turnNo = 0;
    sawTurnStart = false;
    turnFirstTs = turnLastTs = turnAnsTs = 0;
    toolCallRows.clear();
    toolCallNames.clear();
    pendingDelivFiles = null;
    pendingDelivTurn = -1;
    pendingDelivTarget = null;
    hideQuestion();
    qCallId = "";
    hideApproval();
    approvalKey = "";
    if (coreApi) for (const el of stepsEl.children) coreApi.unmountDshRd(el);
    stepsEl.replaceChildren();
    resetNativeRenderState();
  }
  // 切走当前会话（多会话并行）：回合不再停止，在后台继续执行；登记为后台会话跟踪状态
  function leaveActiveSession() {
    cmdEpoch++;
    if (activeSessionId && !stopBtn.hidden) {
      if (adapterSessions.has(activeSessionId)) {
        // 适配器会话在本地继续跑：不走 relay 轮询，由回合结束时自行清理标记与提示
        bgSess.set(activeSessionId, { q: false, a: false, told: true });
        saveBg();
      } else {
        bgSess.set(activeSessionId, { q: false, a: false, told: false });
        startBgWatch();
      }
    }
    stashPending(activeSessionId);
    renderPending();
  }
  // 会话未结束也可切换：先自动停掉进行中的回合（等同点停止，pending 命令由 relay 收敛、会话保留可切回续聊）
  async function stopRunningTurn() {
    const adSess = activeAdapterSession();
    if (adSess?.running) {
      // 适配器会话：AbortController 中断请求并等待循环收尾，随后可立即提交新回合
      cancelRequested = true;
      try {
        adSess.abort?.abort();
      } catch {}
      try {
        await adSess.promise;
      } catch {}
      return;
    }
    if (activeTaskId && !stopBtn.hidden) {
      try {
        await api("/task/cancel", { method: "POST", body: JSON.stringify({ taskId: activeTaskId }) });
      } catch {
        /* 停止失败不阻断切换：旧任务若仍 running，relay 守卫会兜底提示 */
      }
    }
  }
  function finishTask(d) {
    resetTask();
    const label = d.status === "done" ? "完成" : d.status === "cancelled" ? "已停止" : "失败";
    setStatus(d.statusText || label); // 状态栏只放状态词
    // 已停止=用户主动取消非致命，走告警黄；真正失败才是错误红
    addStep(d.statusText || label, d.status === "cancelled" ? "warn" : d.status !== "done");
    if (d.status === "done") finalizeTurnEnd(null, null); // 任务模式收尾：操作条稳定落位（回答段由状态分支 flush）
  }
  function halt(e) {
    resetTask();
    // 附错误堆栈首帧（bundle 内列号可直接定位出错调用点）；面板加载即打印版本号，排查「改动没生效」
    const frame = String(e.stack ?? "")
      .split("\n")
      .filter((l) => /\bat /.test(l))[0]
      ?.trim()
      .slice(0, 200);
    addStep(`出错：${e.message}${frame ? `\n↳ ${frame}` : ""}`, true);
    setStatus(`出错：${e.message}${netHint(e.message) ? `（${netHint(e.message)}）` : ""}`);
  }
  // 网络类错误的排查提示：relay 在本机才提示「本地 DSH 未启动」；远程部署（域名/局域网）时这句话有误导
  function netHint(message) {
    if (!/fetch|network|Failed/i.test(message)) return "";
    const local = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])([:/]|$)/i.test(relayBase);
    return local ? "请确认本地 DSH 已启动，127.0.0.1:9916" : "网络或 relay 连接异常，请检查网络后重试";
  }
  // 发送失败（请求未到达 relay / 被网关拦截等）：会话本体仍有效，保留绑定（taskId/sessionId/会话模式），
  // 下一条消息仍走同一会话续聊。此前走 halt() → resetTask() 清掉绑定，下一条消息会新建会话并与旧会话回合混在同一视图
  function sendFailed(e) {
    killLiveLine();
    cancelRequested = false;
    setRunning(false);
    setDialogHook("off");
    const msg = `发送失败：${e.message}`;
    addStep(msg, true);
    setStatus(`${msg}（会话已保留，可重新发送${netHint(e.message) ? `；${netHint(e.message)}` : ""}）`);
  }
  // relay 重启会清空内存里的任务记录：面板侧旧 taskId 失效属非致命。
  // DSH 侧会话本体仍在——凭 sessionId 自动重挂即可无损恢复对话；重挂失败才降级解绑（告警黄）引导走历史会话
  const TASK_GONE_RE = /不存在或已清理/;
  const TAB_MISMATCH_RE = /tabKey 不匹配/; // 轮询 403：会话已被别的标签页接管（面板自动接管回来）
  async function taskGone() {
    const sid =
      activeSessionId ||
      (loadSessionList().find((x) => x.taskId === activeTaskId) || {}).sessionId || ""; // 刷新后内存 sessionId 为空，从会话列表反查
    if (sid) {
      try {
        const cfgNow = await readCfg().catch(() => ({}));
        const d = await api(
          `/task/${activeTaskId}/history?sessionId=${encodeURIComponent(sid)}&tab=${encodeURIComponent(tabKey)}&aiLevel=${encodeURIComponent(cfgNow.aiLevel || "")}`,
        );
        activeSessionId = sid;
        activeTaskId = d.taskId; // 重挂得到新 taskId
        sessionStorage.setItem("dshAiTask", String(d.taskId));
        const entry = loadSessionList().find((x) => x.sessionId === sid);
        if (entry) saveSessionEntry({ ...entry, taskId: d.taskId }); // 回写会话列表，下次重启反查仍有效
        chatMode = true; // 重挂会话一律会话模式，可继续输入
        replayEvents(d.events);
        const running = d.status === "running"; // 重挂时 DSH 回合可能仍在跑：按真实状态恢复，不熄火（0.8.5）
        addStep(
          running
            ? `检测到 relay 重启，已自动重挂会话（新任务 ${d.taskId}），DSH 回合仍在执行中，继续跟随`
            : `检测到 relay 重启，已自动重挂会话（新任务 ${d.taskId}，历史 ${d.events?.length ?? 0} 条已恢复）`,
          "warn",
        );
        setStatus(d.statusText || (running ? "DSH agent 执行中（已重挂跟随）" : "对话中（可继续输入）"));
        setRunning(running);
        setDialogHook(running ? "on" : "off");
        pollLoop(d.taskId, d.seq); // 接管轮询（自增 pollGen 令旧循环失效），从重挂末尾续接不重不漏
        return;
      } catch {
        /* 重挂失败走下方解绑降级 */
      }
    }
    resetTask();
    addStep(
      "relay 已重启，原任务记录已清空（对话内容仍保留在 DSH 会话中）。可从「历史会话」切回继续，或直接重新发起任务",
      "warn",
    );
    setStatus("原任务已失效，可从历史会话恢复");
  }

  // ---------- 斜杠命令：/plan 计划模式、/compact 压缩（relay 转调 DSH 官方服务） ----------
  const menuEl = $(".menu");
  function closeMenu() {
    menuEl.hidden = true;
    menuEl.replaceChildren();
  }
  function showMenu(items) {
    menuEl.replaceChildren(
      ...items.map((it) => {
        if (it.head) {
          const h = document.createElement("div");
          h.className = "head";
          h.textContent = it.head;
          return h;
        }
        const b = document.createElement("button");
        const label = document.createElement("span");
        label.className = "l";
        label.textContent = it.label;
        const sub = document.createElement("span");
        sub.className = "g";
        sub.textContent = it.sub ?? "";
        b.append(label, sub);
        b.addEventListener("click", () => {
          closeMenu();
          it.onClick();
        });
        return b;
      }),
    );
    menuEl.hidden = false;
  }
  async function runSlash(body, desc) {
    // /compact 等命令要等 DSH 跑完（如压缩需一轮模型总结，几十秒），期间进执行态（按钮变停止）避免看起来「没反应、还能发消息」
    setStatus(`${desc}执行中`);
    setRunning(true);
    try {
      const r = await api(`/task/${activeTaskId}/command`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      addStep(r.message);
      setStatus(r.message);
    } catch (e) {
      addStep(`${desc}失败：${e.message}`, "warn"); // 命令失败不致命，会话仍可继续
      setStatus(`${desc}失败：${e.message}`);
    } finally {
      setRunning(false); // 命令只在任务空闲时提交（执行中 relay 409），此处复位不会掩盖真实 running 态
    }
  }
  // 面板命令菜单：输入 / 弹出（模型跟随 DSH 设置，不做 /model 切换；其他命令仍可手输透传）
  // 技能目录来自 DSH sessionSkillCatalog（按任务缓存）；调用 = 把 /技能名 作为回合文本提交（DSH 手势识别展开）
  let skillCache = null; // { taskId, list: [{name, description}] }，taskId=0 表示无任务（relay 用探测会话查）
  async function ensureSkills() {
    const key = activeTaskId || 0;
    if (skillCache?.taskId === key) return skillCache.list;
    try {
      const d = await api(key ? `/skills?taskId=${key}` : "/skills");
      skillCache = { taskId: key, list: d.skills ?? [] };
    } catch {
      skillCache = { taskId: key, list: [] };
    }
    return skillCache.list;
  }
  function showCommandMenu() {
    setStatus("选择命令");
    const runCmd = (cmd) => {
      inputEl.value = cmd;
      autoGrow();
      run();
    };
    const items = [
      { head: "命令" },
      { label: "压缩上下文", sub: "/compact", onClick: () => runCmd("/compact") },
    ];
    ensureSkills().then((skills) => {
      if (menuEl.hidden) return; // 菜单已被关掉（如用户继续输入）
      if (!skills.length) {
        setStatus("DSH 技能目录为空或获取失败");
        return;
      }
      showMenu([
        ...items,
        { head: "技能" },
        ...skills.map((s) => {
          const desc = s.description || "";
          return {
            label: s.name,
            sub: desc.slice(0, 15) + (desc.length > 15 ? "…" : ""),
            // 技能只回填输入框不立即发送：用户补一句话说明再手动发（/compact 等命令仍即时执行）
            onClick: () => {
              inputEl.value = `/${s.name} `;
              autoGrow();
              inputEl.focus();
              setStatus(`已填入技能「${s.name}」，补充说明后手动发送`);
            },
          };
        }),
      ]);
    });
    showMenu(items);
  }
  // ---------- 历史会话列表：面板发起过的会话存 localStorage，点开切换并回放历史 ----------
  const SESS_KEY = "dshAiSessions"; // [{sessionId, taskId, title, prompt, ts}]，taskId 可能因 relay 重启重挂后变化
  const SESS_CAP = 100;
  function loadSessionList() {
    try {
      const list = JSON.parse(localStorage.getItem(SESS_KEY));
      return Array.isArray(list) ? list.filter((s) => s?.sessionId) : [];
    } catch {
      return [];
    }
  }
  function saveSessionEntry(entry) {
    const prev = loadSessionList().find((s) => s.sessionId === entry.sessionId);
    if (!entry.owner) entry.owner = prev?.owner || ownerId; // 归属只在新建时定：已有会话被别人续聊/改设置不转移归属
    if (!entry.site && prev?.site) entry.site = prev.site; // 站点归属保持原值
    else if (!entry.site && !prev) entry.site = siteId; // 新建会话固定归属当前站点（RM/IPM 不同域不串场）
    if (prev && entry.adapterId === undefined) entry.adapterId = prev.adapterId; // 会话归属模式只在新建时定，切换全局模式不改变已有会话
    if (prev && entry.aiLevel === undefined) entry.aiLevel = prev.aiLevel; // 适配器会话档位随会话保存
    const list = loadSessionList().filter((s) => s.sessionId !== entry.sessionId);
    list.unshift(entry);
    localStorage.setItem(SESS_KEY, JSON.stringify(list.slice(0, SESS_CAP)));
    // 聊天适配器会话仅本机保存，不上报 relay（方式4 不装 relay 也能用）
    // native 与 relay 代理型（v48 等）按所属模式分别上报到各自 relay 登记簿
    const entryMode = normModeId(entry.adapterId || "native");
    if (!isChatAdapterId(entryMode)) syncSessions(entryMode); // 上报 relay 登记簿，跨浏览器/跨机器共享会话入口（0.8.12）
  }
  // ---------- 会话登记簿同步：relay 侧持久化，localStorage 仅作本机缓存 ----------
  let sessSyncTimer = 0;
  let sessSyncDels = []; // 待同步的删除 id（跨机删除最终一致：他机离线期间的旧列表下次合并可能复活，可接受）
  function syncSessions(modeId) {
    clearTimeout(sessSyncTimer);
    sessSyncTimer = setTimeout(async () => {
      const cfg = await readCfg();
      const mode = normModeId(modeId || cfg.adapterId || "native");
      if (isChatAdapterId(mode)) return;
      const target = await relayTargetForMode(mode, cfg);
      if (!target.ready) return;
      const dels = sessSyncDels;
      sessSyncDels = [];
      const sessions = loadSessionList().filter(
        (s) => normModeId(s.adapterId || "native") === mode && s.site === siteId,
      );
      api("/sessions-registry", {
        method: "POST",
        body: JSON.stringify({ sessions, dels }),
        relayMode: mode,
      }).catch(() => {}); // 旧 relay 无此端点/代理模式失败 → 静默留在本机
    }, 400);
  }
  let sessMergeInFlight = false; // 每次打开会话抽屉重拉一次登记簿（0.8.22 抽屉拉取；0.9.9 起启动不再拉——
  // 整页刷新高频的报表平台每次导航都白拉一遍，他机会话更新点开抽屉即见，常驻场景由抽屉重拉覆盖）
  let sessMergeAgain = false; // 在途期间再次触发（如连续点加载更多）：本轮结束后按最新 limit 重拉
  async function mergeRemoteSessions() {
    if (sessMergeInFlight) {
      sessMergeAgain = true;
      return;
    }
    // 配置了工作区时服务端过滤下发（0.9.7 可选 ?ws=）：减包体/减跨区暴露；不带参数回全量（旧 relay 兼容，
    // 服务端不认参数也照常全量）。全量仅进本地缓存，展示层始终按本机工作区过滤（0.10.48，空工作区=未分组组）
    // owner（0.11.3）：同时只下发本浏览器新建的会话 + 无归属的旧会话
    const cfg = await readCfg();
    const mode = normModeId(cfg.adapterId || "native");
    if (isChatAdapterId(mode)) return; // 聊天适配器无 relay 登记簿
    const target = await relayTargetForMode(mode, cfg);
    if (!target.ready) return; // relay 未配置：不拉取登记簿
    sessMergeInFlight = true;
    try {
      const ws = String(resolveWs(cfg) || "").trim();
      const q = new URLSearchParams({ owner: ownerId, limit: String(sessLimit) });
      if (ws) q.set("ws", ws);
      if (siteId) q.set("site", siteId); // 站点严格过滤：服务端只下发当前站点条目（无 site 旧条目不下发）
      const d = await api(`/sessions-registry?${q}`, { relayMode: mode });
      sessRemoteTotal = Number.isFinite(Number(d?.total)) ? Number(d.total) : 0;
      if (!Array.isArray(d?.sessions)) return;
      const byId = new Map(loadSessionList().map((s) => [s.sessionId, s]));
      let changed = false;
      for (const r of d.sessions) {
        if (!r?.sessionId) continue;
        // 代理型会话在登记簿里可能无 adapterId：合并时归属到当前模式，保证列表按模式隔离仍能显示
        const incoming = mode === "native" ? r : { ...r, adapterId: r.adapterId || mode };
        const cur = byId.get(r.sessionId);
        if (!cur || (incoming.ts ?? 0) > (cur.ts ?? 0)) {
          byId.set(r.sessionId, incoming);
          changed = true;
        }
      }
      if (changed) {
        const merged = [...byId.values()]
          .sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0))
          .slice(0, SESS_CAP);
        localStorage.setItem(SESS_KEY, JSON.stringify(merged));
      }
      renderSessions(); // 抽屉开着就即时刷新；关闭态重绘无害
    } catch {
      /* 拉取失败静默：本机缓存兜底 */
    } finally {
      sessMergeInFlight = false;
      if (sessMergeAgain) {
        sessMergeAgain = false;
        void mergeRemoteSessions();
      }
    }
  }
  function fmtTime(ts) {
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }
  function hideSessions() {
    sessboxEl.classList.remove("show");
  }
  // ---------- 后台会话跟踪（多会话并行）----------
  // 切走的会话回合在 relay 侧继续执行（仅限不碰页面的任务）。这里按 5s 一拍批量查状态：
  // 回合结束/出现提问/审批时提醒一次，会话列表按钮亮圆点、列表行显示标记；全部空闲后停止查询
  const BG_KEY = "dshAiBgSessions"; // 页面刷新后恢复跟踪
  const bgSess = new Map(); // sessionId → { q, a, told }（只记回合未结束的后台会话）
  let bgTimer = 0;
  let bgBusy = false;
  function saveBg() {
    try {
      sessionStorage.setItem(BG_KEY, JSON.stringify([...bgSess.keys()]));
    } catch {}
    $(".sessions .dot").classList.toggle("show", bgSess.size > 0);
  }
  function bgLabel(sessionId) {
    return (loadSessionList().find((s) => s.sessionId === sessionId)?.title || "").slice(0, 16) || `…${sessionId.slice(-6)}`;
  }
  // 是否还有需要 relay 轮询跟踪的后台会话（聊天适配器会话在本地运行，不走 relay 状态查询）
  function hasRelayBgSession(entries) {
    const map = entries || new Map(loadSessionList().map((s) => [s.sessionId, s]));
    for (const sid of bgSess.keys()) {
      const s = map.get(sid);
      if (!isChatAdapterId(normModeId(s?.adapterId || "native"))) return true;
    }
    return false;
  }
  function startBgWatch() {
    if (!hasRelayBgSession()) return;
    if (!bgTimer) bgTimer = setInterval(() => refreshBg(false), 5000);
    void refreshBg(false);
  }
  async function refreshBg(all) {
    if (bgBusy || !bgSess.size) return;
    const cfg = await readCfg();
    bgBusy = true;
    const ids = new Set(bgSess.keys());
    if (all) for (const s of loadSessionList()) if (s.sessionId && s.site === siteId) ids.add(s.sessionId); // 抽屉打开：整列表对账一次
    try {
      // 按会话所属模式分组查询：native 与 v48 等代理型分别请求各自 relay
      const groups = new Map();
      const entries = new Map(loadSessionList().filter((s) => s.site === siteId).map((s) => [s.sessionId, s]));
      for (const sessionId of ids) {
        const s = entries.get(sessionId);
        const mode = normModeId(s?.adapterId || cfg.adapterId || "native");
        if (isChatAdapterId(mode)) continue; // 聊天适配器会话不参与 relay 后台状态查询
        if (!groups.has(mode)) groups.set(mode, []);
        groups.get(mode).push(sessionId);
      }
      const statuses = {};
      for (const [mode, gids] of groups) {
        const target = await relayTargetForMode(mode, cfg);
        if (!target.ready) continue;
        try {
          const d = await api(`/sessions-status?ids=${encodeURIComponent(gids.join(","))}`, { relayMode: mode });
          Object.assign(statuses, d?.statuses || {});
        } catch (e) {
          if (/HTTP 404/.test(String(e?.message ?? ""))) bgSess.clear(); // 旧 relay 无此接口：放弃跟踪
        }
      }
      for (const sessionId of ids) {
        if (sessionId === activeSessionId) continue; // 当前显示的会话不算后台会话
        const s = entries.get(sessionId);
        if (isChatAdapterId(normModeId(s?.adapterId || cfg.adapterId || "native"))) continue; // 适配器后台由本地回合维护，不由 relay 对账清理
        const st = statuses[sessionId];
        if (st?.status === "running") {
          const rec = bgSess.get(sessionId) || { q: false, a: false, told: true }; // 整列表对账新发现的执行中会话：不重复提醒
          bgSess.set(sessionId, rec);
          rec.q = !!st.question;
          rec.a = !!st.approval;
          if (!rec.told && (rec.q || rec.a)) {
            rec.told = true;
            setStatus(`后台会话「${bgLabel(sessionId)}」等待${rec.q ? "回答" : "审批"}，请在会话列表点开处理`);
          }
        } else if (bgSess.delete(sessionId)) {
          // 回合已结束（已完成/已停止/已失败）或 relay 已无记录：结束跟踪并提醒
          setStatus(`后台会话「${bgLabel(sessionId)}」${st?.statusText || "回合已结束"}，可在会话列表点开查看`);
        }
      }
    } finally {
      bgBusy = false;
    }
    saveBg();
    if (!hasRelayBgSession() && bgTimer) {
      clearInterval(bgTimer);
      bgTimer = 0;
    }
    if (sessboxEl.classList.contains("show")) renderSessions();
  }
  // 当前页面应使用的会话工作区：workspaceMap 按路由命中目录，否则单路径配置（空=不分组）
  function resolveWs(cfg) {
    return cfg.workspaceMap
      ? (matchRoute(cfg.workspaceMap, normalizeLoc(location.pathname, location.hash)) ?? cfg.workspace)
      : cfg.workspace;
  }
  let sessRenderSeq = 0; // 渲染序号：renderSessions 已异步化（readCfg 取当前工作区），防两轮渲染交错重复追加
  let sessFilter = ""; // 会话列表筛选关键词（标题 / sessionId）
  const SESS_PAGE = 20; // 会话列表每次加载条数（点一次「加载更多」+20 并重新请求登记簿）
  let sessLimit = SESS_PAGE; // 当前请求/展示条数（limit）
  let sessRemoteTotal = 0; // 登记簿当前筛选条件下的总条数（决定是否还有更多）
  async function renderSessions() {
    // 仅重绘列表（抽屉保持打开）；开合由 toggleSessions 负责——删除后调它会因「已打开」而误收抽屉
    const seq = ++sessRenderSeq;
    const cfg = await readCfg();
    if (seq !== sessRenderSeq) return; // 期间又触发了新一轮渲染：本轮放弃
    sessListEl.replaceChildren();
    const ws = String(resolveWs(cfg) || "").trim();
    // 工作空间隔离（0.9.4，0.10.48 收紧）：始终按本机工作区过滤——配置了只显示同工作区；
    // 未配置 = DSH 默认「未分组」组（ws 为空/无标记的旧条目都归这组），不再回全量（全量共享登记簿
    // 会把其他工作空间的会话全部列出来，实测串场）。无字段旧条目 (s.ws||"") 归一为空组
    // 再叠加归属过滤（0.11.3）：只显示本浏览器新建的会话，无归属的旧会话照常显示
    // 并按当前接入模式隔离（0.11.22）：原生只列原生会话，适配器只列对应适配器会话，切换后不混入
    const curMode = cfg.adapterId || "native";
    const q = sessFilter.trim().toLowerCase();
    const list = loadSessionList().filter(
      (s) =>
        s.site === siteId && // 站点隔离（0.11.43）：不同域名业务系统会话列表互不串场
        (s.ws || "") === ws &&
        isOwnSession(s) &&
        (s.adapterId && s.adapterId !== "native" ? s.adapterId : "native") === curMode &&
        (!q || `${s.title || ""}\n${s.sessionId || ""}`.toLowerCase().includes(q)),
    );
    if (!list.length) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = q
        ? "没有匹配的会话"
        : ws
          ? "当前工作空间暂无历史会话"
          : "暂无历史会话（发起任务后自动记录）";
      sessListEl.appendChild(empty);
    }
    for (const entry of list.slice(0, sessLimit)) {
      const row = document.createElement("div");
      row.className = "srow";
      const title = document.createElement("span");
      title.className = "s-title";
      title.textContent = (entry.title || "").slice(0, 10) || "(无标题)"; // 行内仍显示前 10 字符
      title.title = entry.title || "";
      const id = document.createElement("span");
      id.className = "s-id";
      id.textContent = entry.sessionId;
      id.title = entry.sessionId;
      const time = document.createElement("span");
      time.className = "s-time";
      time.textContent = fmtTime(entry.ts);
      const bg = bgSess.get(entry.sessionId); // 后台会话标记：等待回答/审批 > 执行中
      if (bg) {
        const badge = document.createElement("span");
        badge.className = `s-badge${bg.q || bg.a ? " wait" : ""}`;
        badge.textContent = bg.q ? "待回答" : bg.a ? "待审批" : "执行中";
        badge.title = "该会话在后台运行（不能操作页面）；点开切回即可回答或继续操作页面";
        row.append(badge);
      }
      const del = document.createElement("button");
      del.className = "s-del";
      del.textContent = "✕";
      del.title = "删除该会话记录（仅移除面板记录，不影响 DSH 侧会话）";
      del.addEventListener("click", (e) => {
        e.stopPropagation(); // 不触发行的切换/回放
        const list = loadSessionList().filter((s) => s.sessionId !== entry.sessionId);
        localStorage.setItem(SESS_KEY, JSON.stringify(list));
        sessSyncDels.push(entry.sessionId);
        syncSessions(); // 删除也要跨端生效（0.8.12）
        renderSessions(); // 重渲染列表（抽屉保持打开，含空态提示）
      });
      row.append(title, id, time, del);
      row.addEventListener("click", () => loadSession(entry));
      sessListEl.appendChild(row);
    }
    if (list.length > sessLimit || sessRemoteTotal > sessLimit) {
      const more = document.createElement("button");
      more.type = "button";
      more.className = "s-more";
      more.textContent = "加载更多";
      more.addEventListener("click", () => {
        sessLimit += SESS_PAGE;
        void renderSessions();
        void mergeRemoteSessions(); // 按新的 limit 重新请求 /sessions-registry
      });
      sessListEl.appendChild(more);
    }
  }
  function toggleSessions() {
    if (sessboxEl.classList.contains("show")) return hideSessions();
    setboxEl.classList.remove("show"); // 与设置抽屉互斥（同一停靠位）
    sessLimit = SESS_PAGE; // 每次打开恢复默认 20 条
    sessRemoteTotal = 0;
    renderSessions();
    void mergeRemoteSessions(); // 打开即刷新登记簿（在途防重；完成后自动重绘），列表始终以最新为准
    void refreshBg(true); // 打开即刷新各会话执行/待回答标记
    sessboxEl.style.width = panel.getBoundingClientRect().width + "px"; // 宽度对齐面板（面板可拖宽）
    sessboxEl.classList.add("show"); // 右侧抽屉：从右滑入盖住面板（收回向右）
  }
  // 切换到历史会话：拉取历史回放（relay 会按 sessionId 重挂被清理的记录），此后与 live 会话无异（可续聊/可操作页面）
  // 多会话并行：被切走的会话回合不再停止，在后台继续执行（仅限不碰页面的任务，页面命令由 relay 拒绝）
  async function loadSession(entry) {
    leaveActiveSession(); // 旧回合登记为后台会话；其待发送队列按会话暂存
    bumpPollGen(); // 停掉当前任务轮询（仅停止面板侧跟随，relay 侧回合照常执行）
    resetTask();
    if (coreApi) for (const el of stepsEl.children) coreApi.unmountDshRd(el);
    stepsEl.replaceChildren();
    resetNativeRenderState(); // 消息流清空同步重置 native 渲染登记（jsEls/todo 卡/命令横幅）
    hideSessions();
    setStatus("正在加载会话历史…");
    // 适配器会话：本地回放事件流（不请求 relay 历史；后台运行中则继续跟随）
    if (isChatAdapterId(entry.adapterId)) {
      const sess = restoreAdapterSession(entry);
      if (!sess) {
        setStatus("适配器会话本地记录已失效，请新开会话");
        addStep("该适配器会话的本地记录已过期或被清理，请新开会话继续", "warn");
        return;
      }
      activeTaskId = sess.taskId;
      activeSessionId = sess.sessionId;
      chatMode = true;
      sessionStorage.setItem(ADAPTER_ACTIVE_KEY, sess.sessionId);
      bgSess.delete(activeSessionId);
      restorePending(activeSessionId);
      saveBg();
      const interrupted = !!sess.interrupted;
      if (interrupted) {
        sess.interrupted = false;
        sess.running = false;
        saveAdapterChat(sess); // 刷新前回合已随页面销毁中断，清掉持久化 running 标记防重复提示
      }
      replayEvents(sess.events, { incremental: !!sess.running, live: !!sess.running });
      // 运行中会话不插系统行（会卡在流式回答中间打断观感），仅用状态栏提示
      if (!sess.running)
        addStep(`已切换到会话 ${sess.sessionId}（共 ${sess.events.length} 条记录）${interrupted ? "，上一回合因页面刷新中断，可直接继续输入" : "，可直接继续输入"}`);
      setStatus(sess.running ? "执行中（适配器模式）" : "对话中（可继续输入）");
      setRunning(!!sess.running);
      setDialogHook(sess.running ? "on" : "off");
      hideSessions();
      if (sess.running) ensureLiveLine();
      return;
    }
    const cfg0 = await readCfg();
    const entryMode = normModeId(entry.adapterId || "native");
    const entryTarget = await relayTargetForMode(entryMode, cfg0);
    if (!entryTarget.ready) {
      hideSessions();
      const hint = entryTarget.hint || nativeConfigHint(cfg0) || "原生模式未配置";
      setStatus(hint);
      addStep(hint, true); // 状态栏默认隐藏，错误必须进消息流才可见
      return;
    }
    try {
      const d = await api(
        `/task/${entry.taskId}/history?sessionId=${encodeURIComponent(entry.sessionId)}&tab=${encodeURIComponent(tabKey)}&aiLevel=${encodeURIComponent(cfg0.aiLevel || "")}`,
        { relayMode: entryMode },
      );
      const rebound = entry.taskId !== d.taskId; // relay 重启后重挂，taskId 可能变化，需回写列表
      entry.taskId = d.taskId;
      if (rebound) saveSessionEntry(entry); // 未重挂不回写：每次切会话/启动认领都 POST 登记簿纯属浪费（0.9.9）
      activeTaskId = d.taskId;
      activeSessionId = entry.sessionId;
      bgSess.delete(activeSessionId); // 切回的会话由面板直接跟随，不再按后台会话跟踪
      restorePending(activeSessionId);
      saveBg();
      sessionStorage.setItem("dshAiTask", String(d.taskId));
      chatMode = true; // 历史会话一律会话模式：可继续输入
      const running = d.status === "running"; // 重挂探测可能判定 DSH 回合仍在跑：按真实状态恢复，不熄火（与 taskGone 重挂口径一致）
      // 运行中会话按 live 增量回放并保持流式态，后续增量继续刷新同一回答区；结束后再收口
      replayEvents(d.events, { incremental: running, live: running });
      if (!running)
        addStep(`已切换到会话 ${d.taskId}（共 ${d.events?.length ?? 0} 条记录），可直接继续输入`);
      setStatus(d.statusText || (running ? "DSH agent 执行中（已重挂跟随）" : "对话中（可继续输入）"));
      setRunning(running);
      setDialogHook(running ? "on" : "off");
      hideSessions(); // 加载成功滑回会话视图（回放内容已在下方就绪）
      if (running) ensureLiveLine();
      pollLoop(d.taskId, d.seq); // 从历史末尾续接轮询，不重不漏
    } catch (e) {
      hideSessions(); // 失败也要滑回，让错误信息可见
      // 死条目自清：DSH 重启/清理后旧 sessionId 回放 404，自动从列表（含登记簿）移除，避免反复点开空白（0.8.13）
      if (/会话不存在|已被 ?DSH 清理/.test(String(e?.message))) {
        const list = loadSessionList().filter((s) => s.sessionId !== entry.sessionId);
        localStorage.setItem(SESS_KEY, JSON.stringify(list));
        sessSyncDels.push(entry.sessionId);
        syncSessions();
        renderSessions();
        setStatus("该会话已被 DSH 清理，已从会话列表移除");
        return;
      }
      halt(e);
    }
  }
  sessSearchEl?.addEventListener("input", () => {
    sessFilter = sessSearchEl.value;
    sessLimit = SESS_PAGE; // 筛选后重新从 20 条起展示
    void renderSessions();
  });
  $(".sessions").addEventListener("click", toggleSessions);
  $(".newchat").addEventListener("click", newChat); // 头部「+」：新增会话（断开当前任务，下一条输入新建）
  sessboxEl.querySelector(".sback").addEventListener("click", hideSessions);

  // 抽屉吸顶位置上下拖动（会话/设置共用同一停靠位与记忆）：按住标题栏改 top（0 ~ 视口高-60）
  const SESS_TOP_KEY = "dshAiSessTop";
  const sessTopClamp = (t) => Math.min(Math.max(t, 0), window.innerHeight - 60); // 就地 clamp（clamp 定义在后方，此处引用会 TDZ）
  const drawers = [sessboxEl, setboxEl];
  try {
    const t = parseFloat(localStorage.getItem(SESS_TOP_KEY)); // null→NaN，恰好跳过无记忆场景
    if (Number.isFinite(t)) drawers.forEach((box) => (box.style.top = sessTopClamp(t) + "px"));
  } catch {}
  for (const box of drawers)
    box.querySelector(".shead").addEventListener("mousedown", (e) => {
      if (e.button !== 0 || e.target.closest(".sback")) return;
      e.preventDefault();
      const y0 = e.clientY;
      const t0 = box.getBoundingClientRect().top;
      const onMove = (ev) =>
        (box.style.top = sessTopClamp(Math.round(t0 + ev.clientY - y0)) + "px");
      const onUp = () => {
        window.removeEventListener("mousemove", onMove, true);
        window.removeEventListener("mouseup", onUp, true);
        try {
          localStorage.setItem(SESS_TOP_KEY, String(Math.round(parseFloat(box.style.top))));
        } catch {}
      };
      window.addEventListener("mousemove", onMove, true);
      window.addEventListener("mouseup", onUp, true);
    });

  // 「+」开新会话：断开当前任务绑定（终止轮询），下一条输入新建任务会话；旧会话仍可在 DSH web UI 回看
  async function newChat() {
    leaveActiveSession(); // 旧回合不停止，转后台继续执行（多会话并行）
    bumpPollGen(); // 旧轮询循环检测到代际变化自行退出并断开 SSE
    resetTask();
    clearAttach(); // 清掉未发送的粘贴附件（blob 预览一并释放）
    activeSessionId = ""; // 新会话：会话级配置一并回落全局
    if (coreApi) for (const el of stepsEl.children) coreApi.unmountDshRd(el); // 卸载 DSH 渲染的 React root
    stepsEl.replaceChildren();
    resetNativeRenderState(); // 消息流清空同步重置 native 渲染登记（jsEls/todo 卡/命令横幅）
    setStatus("空闲（输入即新任务）");
  }

  let pollGen = 0; // 轮询代际：新轮询启动后旧的自行退出（防双循环重复轮询）
  let activeSseAbort = null; // 当前原生 SSE 连接 AbortController：代际切换时立即断开旧流
  function bumpPollGen() {
    pollGen++;
    const ac = activeSseAbort;
    activeSseAbort = null;
    try {
      ac?.abort();
    } catch {}
  }
  let relayRetryBlocked = false; // 超过重试上限后显示遮罩：禁止 focus/online 自动重连，等待用户点击「重试」
  function showRelayRetry() {
    relayRetryBlocked = true;
    if (retryMaskEl) retryMaskEl.hidden = false;
  }
  function hideRelayRetry() {
    relayRetryBlocked = false;
    if (retryMaskEl) retryMaskEl.hidden = true;
  }
  function retryRelayNow() {
    const t = activeTaskId || Number(sessionStorage.getItem("dshAiTask")) || 0;
    hideRelayRetry();
    if (!t) {
      setStatus("请重新发起会话");
      return;
    }
    setStatus("正在重新连接…");
    const sid =
      activeSessionId || (loadSessionList().find((x) => x.taskId === t) || {}).sessionId || "";
    void pollLoop(t, lastSeqByTask.get(t) ?? 0, sid);
  }
  let liveLoopTask = 0; // 当前存活 pollLoop 正在服务的 taskId（0=无循环）。原生模式直接挂起在 SSE 流读取上，
  // 「循环已死」判定以 liveLoopTask 为准（visibility 对账/续聊重拉）
  async function pollLoop(taskId, startAfter = 0, reconSid = "") {
    const myGen = ++pollGen;
    liveLoopTask = taskId; // 存活标记：visibility 对账据此判断「循环已死」
    let after = startAfter;
    let wasRunning = null; // chat 模式运行态变化检测（避免每轮重复切 hook）
    let d = null; // 当前待处理快照（null=等待下一拍推送）
    let sseSource = null;
    try {
      while (true) {
        if (myGen !== pollGen) return;
        if (!d) {
          // 原生模式直连 SSE 事件流（含 404/403 错误语义、断线游标续传、退避重试与失败遮罩）
          if (!sseSource)
            sseSource = openNativeSseSource(taskId, myGen, () => lastSeqByTask.get(taskId) ?? 0);
          d = await sseSource.next();
          if (myGen !== pollGen) return;
          if (!d) continue; // 代际失效唤醒（新循环已接管），静默退出
        }
    // 逐事件帧：单个标准事件直接渲染并推进游标；状态/问题卡/审批卡/命令由后续快照帧驱动。
    // 先渲染事件再收敛状态，避免终态快照先到导致最终回答/结尾事件丢失。
    if (d.__streamEvent) {
      const ev = d.ev;
      if (ev && typeof ev.seq === "number" && ev.seq > after) {
        renderEnvelope(ev);
        after = Math.max(after, ev.seq);
        lastSeqByTask.set(taskId, after);
      }
      d = null;
      continue;
    }
    // 游标自愈（0.11.24）：relay 重启后 taskId 从 1 复用，面板内存 lastSeqByTask 可能大于新任务 seq——
    // 服务端按请求 after 过滤 events 会永远为空，但签名含 task.seq 持续变化所以 SSE 仍在推帧，
    // 表现「推送不停、思考/工具过程全不渲染」。以快照 seq 为权威：本地游标超前即归零重拉全量重建。
    if (typeof d.seq === "number" && d.seq < after) {
      console.warn(
        `[dsh-assistant] 任务 ${taskId} 本地事件游标超前（after=${after} > seq=${d.seq}），已重置游标并从 0 重放`,
      );
      after = 0;
      lastSeqByTask.set(taskId, 0);
      sseSource?.close();
      sseSource = null;
      resetFlowForResync();
      d = null;
      continue;
    }
    // 同构事件流（0.10.0 单轨）：events[] 即 DSH SSE 同构信封（journal 透传 + relay 合成），
    // 无 j:1 去重、无 native 双轨；旧 relay 兼容不再保留（面板与 relay 配套发版）
    const merged = [];
    for (const ev of d.events ?? []) if (ev.seq > after) merged.push(ev);
    merged.sort((a, b) => a.seq - b.seq);
    for (const ev of merged) {
      if (ev.seq <= after) continue; // seq 去重：SSE 重连补发/状态快照重叠事件，已渲染事件跳过（防首条气泡渲染 2 次）
      renderEnvelope(ev);
      after = Math.max(after, ev.seq);
    }
    lastSeqByTask.set(taskId, after); // 推送断连重连/接管续接点（0.8.31）
    if (d.statusText) {
      setStatus(d.statusText);
      // 回合终态（已完成/已停止/已失败/任务失败/会话模式回合结束）：先交付本回合回答，再把过程收进折叠条；新回合开始时重置
      const done = /已完成|已停止|已失败|任务失败|对话中（可继续输入）|对话中（上一回合异常）/.test(d.statusText);
          if (done) {
            killLiveLine(); // 回合终态：占位行让位（停止/失败等无 addStep 收尾的场景由此清除）
            flushEnvelopeAnswer(false); // 回合交付：最后一条回答作为最终回复
            collapseProcess(); // 终态清扫：过程行归入折叠条（置于回答之上），默认收起
            flushNextPending(); // 待发送队列：回合结束自动补发下一条
          }
        }
        if (d.command) {
          // 已请求停止：不再执行，回传占位结果（relay 侧 cancel 已 settle，此为兜底）后等终态；
          // 重复投递（至少一次语义）凭缓存去重：不重复执行，直接回传已缓存的结果
          const cached = cmdCacheGet(d.command.commandId);
          const value = cached
            ? cached
            : cancelRequested
              ? { ok: false, message: "任务已手动停止" }
              : await (async () => {
                  const v = await executeCommand(d.command);
                  cmdCacheSet(d.command.commandId, v);
                  return v;
                })();
          // 回传结果：404/410 属预期竞态（命令执行期间回合已收尾/命令已作废/被前一次重复回传结算），
          // relay 已 settle，静默丢弃即可——不红字报错、不中断轮询；
          // 网络类失败（断网/代理抖动，实测 0.9.45 断网续聊场景）短暂重试 2 次（1s/2s 退避），
          // 耗尽仍失败交给 relay 的 pending 命令重投 + cmdCache 去重兜底（至少一次语义）
          for (let ri = 0; ; ri++) {
            try {
              await api("/task/result", {
                method: "POST",
                body: JSON.stringify({ taskId, commandId: d.command.commandId, value }),
              });
              break;
            } catch (e) {
              const msg = String(e?.message ?? e);
              if (ri >= 2 || /404|410|已作废|任务不存在/.test(msg)) break;
              await new Promise((r) => setTimeout(r, 1000 * (ri + 1)));
            }
          }
          d = null;
          continue; // 等下一拍推送（命令结果回报后的新事件/新命令由 relay 主动推）
        }
        if (d.approval) showApproval(d.approval);
        else if (qboxEl.dataset.src !== "ask") hideApproval(); // 孤儿卡（SSE asks 通道渲染）不归任务管：不误收
        if (d.question) showQuestion(d.question);
        else if (!qboxEl.hidden && qboxEl.dataset.ap !== "1" && qboxEl.dataset.src !== "ask") hideQuestion();
        if (d.status === "chat") {
          // 会话模式：常驻不终态；回合中禁输入显示停止，空闲恢复输入（0.9.0 起空闲期推送零流量，无需退避/息轮）
          chatMode = true;
          const r = d.status === "running";
          if (wasRunning !== r) {
            wasRunning = r;
            setRunning(r);
            setDialogHook(r ? "on" : "off");
            if (!r) {
              finalizeTurnEnd(null, null); // 回合结束：操作条稳定落位（flush 时已带 mdEl/文件行登记，此处兜底无 flush 的拍）
              closeLeftoverPoppers(); // 顺手收掉回合残留下拉浮层（仅切换拍一次，不动用户手开的下拉）
            }
          }
          // 会话模式回合结束不走 finishTask/resetTask（任务常驻），空闲拍清索引标注（防切换拍漏清）
          if (!r) clearHighlights();
          d = null;
          if (!r) {
            // 「done 即停拍」（0.9.30）：快照 type=done（回合已结束）后不再发任何任务 poll——
            // ① 面板自己续聊：发送路径「无存活循环重拉 pollLoop」即刻恢复轮询（不等任何定时器）；
            // ② DSH web 侧续聊：回前台 visibilitychange 对账 wakeReconcile 兜住（可见空闲期不同步，知情取舍）；
            // ③ 任务 30 分钟懒清理后续聊 404：发送路径 history 重挂自愈（既有管线）
            return;
          }
          continue; // running 中：挂下一拍长轮询
        }
        if (d.status !== "running") {
          finishTask(d);
          return;
        }
        d = null; // running 非 chat：等下一拍推送
      }
    } catch (e) {
      // 任务记录随 relay 重启清空：恢复监听撞 404 属预期场景，优雅降级而非红错；
      // 仅当轮询的仍是当前绑定任务才降级（续聊自动重挂后旧循环已被新 pollLoop 接管，静默退出即可）
      if (e?.retryNeeded) {
        return; // SSE 源已显示失败遮罩：保留任务绑定，等待用户点击重试
      }
      if (TASK_GONE_RE.test(String(e?.message ?? e))) {
        if (taskId === activeTaskId) {
          // 对账模式（reconSid 非空，0.9.44）：空闲对账撞 404 = 任务被懒清理，静默转 history 重挂；
          // 非对账路径照旧 taskGone() 显式降级提示
          if (reconSid) void loadSession({ taskId, sessionId: reconSid });
          else taskGone();
        }
      } else if (TAB_MISMATCH_RE.test(String(e?.message ?? e)) && taskId === activeTaskId) {
        void takeOverTask(taskId); // 同一会话在别的标签页/浏览器被打开过：自动接管回本标签页，不再红字停住
      } else halt(e);
    } finally {
      sseSource?.close();
      // 仅当代际仍最新才清存活标记：同任务重入（续聊重拉/接管）时旧循环退出，标记属于新循环不能动
      if (myGen === pollGen && liveLoopTask === taskId) liveLoopTask = 0;
    }
  }
  // ---------- 适配器运行循环（P2）：驱动 adapter.buildRequest / parseStream，流式事件喂同一套信封渲染 ----------
  async function adapterStartNew(task, cfg) {
    const adapterId = cfg.adapterId;
    try {
      await loadAdapter(adapterId);
    } catch (e) {
      const msg = `适配器加载失败（${adapterId}）：${String(e?.message ?? e)}`;
      addStep(msg, true);
      setStatus(msg);
      return;
    }
    const sessionId = `ad-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const taskId = `adapter:${sessionId}`;
    const sess = {
      sessionId,
      taskId,
      adapterId,
      aiLevel: cfg.aiLevel || "",
      messages: [],
      events: [],
      seq: 0,
      running: false,
      abort: null,
      promise: null,
    };
    adapterSessions.set(sessionId, sess);
    bumpPollGen(); // 停掉可能存活的旧原生轮询循环并断开 SSE，避免抢渲染
    sessionStorage.removeItem("dshAiTask");
    sessionStorage.setItem(ADAPTER_ACTIVE_KEY, sessionId);
    activeTaskId = taskId;
    activeSessionId = sessionId;
    chatMode = true;
    saveSessionEntry({
      sessionId,
      taskId,
      title: task.slice(0, 200),
      ts: Date.now(),
      ws: cfg.workspace || "",
      adapterId,
      aiLevel: cfg.aiLevel || "",
    });
    cancelRequested = false;
    lastLocalSubmitAt = Date.now();
    // 不等待整轮完成：runSubmit 立即返回放开 submitting，流式在后台继续（停止/队列/切换按 sess.promise 协调）
    void adapterRunTurn(sess, task, { customPrompt: cfg.customPrompt });
  }
  // ---------- 适配器页面操作（P3）：档位/能力裁剪、写确认、指令执行 ----------
  const ADAPTER_MAX_STEPS = 10;
  const READONLY_PAGE_TOOLS = new Set(["browser_get_state", "browser_scroll"]);
  const KNOWN_PAGE_TOOLS = new Set(BROWSER_TOOLS);
  // 适配器会话档位钳制：dshonly/none → none（只读）；page → 有写能力才 page；site/dsh/all → 按能力取 site/page/none
  function adapterAiLevel(adapter, aiLevel) {
    const caps = adapter?.capabilities || {};
    const canWrite = caps.pageWrite === true;
    const canNav = caps.navigate === true;
    const lv = String(aiLevel || "dsh");
    if (lv === "dshonly" || lv === "none") return "none";
    if (lv === "page") return canWrite ? "page" : "none";
    if (canWrite) return canNav ? "site" : "page";
    return "none";
  }
  function adapterAllowedTools(adapter, level) {
    const caps = adapter?.capabilities || {};
    const def = AI_LEVELS[level];
    let list = Array.isArray(def?.allow?.browser) ? def.allow.browser.slice() : BROWSER_TOOLS.slice();
    list = list.filter((n) => KNOWN_PAGE_TOOLS.has(n) && n !== "ask_user_question");
    if (caps.pageWrite !== true) list = list.filter((n) => READONLY_PAGE_TOOLS.has(n));
    if (caps.navigate !== true) list = list.filter((n) => n !== "browser_navigate");
    return new Set(list);
  }
  function adapterOpIsWrite(tool, args) {
    if (READONLY_PAGE_TOOLS.has(tool)) return false;
    if (tool === "browser_batch") {
      const steps = Array.isArray(args?.steps) ? args.steps : [];
      return steps.some((s) => !READONLY_PAGE_TOOLS.has(String(s?.tool || "")));
    }
    return true;
  }
  // 适配器写操作确认卡：复用 .cbox，返回 "allow" | "deny" | "abort" | "background"
  function confirmAdapterWrite(tool, args, signal, isActive) {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve("abort");
      if (!isActive()) return resolve("background");
      const tip = document.createElement("div");
      tip.className = "ct";
      let argText = "{}";
      try {
        argText = JSON.stringify(args ?? {});
      } catch {}
      tip.textContent = `AI 请求执行页面操作「${tool}」：${argText.slice(0, 200)}，确认执行？`;
      const ok = document.createElement("button");
      ok.className = "qsub";
      ok.textContent = "确认执行";
      const no = document.createElement("button");
      no.className = "qopt";
      no.textContent = "取消";
      let tick;
      const onAbort = () => done("abort");
      const done = (v) => {
        clearInterval(tick);
        signal?.removeEventListener?.("abort", onAbort);
        if (cboxEl.dataset.adOp === "1") {
          cboxEl.hidden = true;
          cboxEl.replaceChildren();
          delete cboxEl.dataset.adOp;
        }
        resolve(v);
      };
      ok.addEventListener("click", () => done("allow"));
      no.addEventListener("click", () => done("deny"));
      cboxEl.dataset.adOp = "1";
      cboxEl.replaceChildren(tip, ok, no);
      cboxEl.hidden = false;
      cboxEl.scrollIntoView({ block: "nearest" });
      setStatus("等待页面操作确认");
      signal?.addEventListener?.("abort", onAbort, { once: true });
      tick = setInterval(() => {
        if (signal?.aborted) return done("abort");
        if (!isActive()) return done("background");
      }, 300);
    });
  }
  function adapterRunTurn(sess, task, opts = {}) {
    if (sess.running) return sess.promise || Promise.resolve();
    sess.running = true;
    const ac = new AbortController();
    sess.abort = ac;
    const isActive = () => sess.sessionId === activeSessionId && sess.taskId === activeTaskId;
    // 后台会话回合结束：清理后台标记并提示（当前无活跃回合时更新状态栏，避免覆盖正在运行的会话状态）
    const notifyBgEnd = (label) => {
      if (isActive()) return;
      if (!bgSess.delete(sess.sessionId)) return;
      saveBg();
      if (!isRunning) setStatus(`后台会话「${bgLabel(sess.sessionId)}」${label}，可在会话列表点开查看`);
      if (sessboxEl.classList.contains("show")) renderSessions();
    };
    const abortErr = () => {
      const err = new Error("已停止");
      err.name = "AbortError";
      return err;
    };
    let stepVisible = ""; // 当前步骤已发出的可见正文（剥离指令块后）
    let turnStarted = false;
    let opSeq = 0;
    // 流→信封归一：适配器 emit({type,data}) 或完整信封 {seq,type,time,data} 均可，seq/time 缺省由面板补齐
    const emit = (raw) => {
      if (!raw || typeof raw.type !== "string") return;
      const seqIn = Number(raw.seq);
      const seq = Number.isFinite(seqIn) && seqIn > 0 ? seqIn : ++sess.seq;
      sess.seq = Math.max(sess.seq, seq);
      const ev = { seq, type: raw.type, time: raw.time ?? Date.now(), data: raw.data ?? {} };
      if (raw.surfaceOp && !ev.surfaceOp) ev.surfaceOp = raw.surfaceOp;
      if (raw.stream && typeof raw.stream === "object") ev.stream = raw.stream; // 统一标准流协议元数据
      if (ev.type === "turn/start") {
        if (turnStarted) return; // 多步页面操作只保留一个回合起点
        turnStarted = true;
      }
      if (ev.type === "assistant/message") {
        const blocks = Array.isArray(ev.data?.message?.content) ? ev.data.message.content : [];
        for (const b of blocks) {
          if (b?.type === "text") stepVisible = String(b?.text ?? "");
        }
      } else {
        // 工具/系统等行打断当前思考块：下一步的思考另起一段，避免原地覆盖上一步思考
        streamThinkEl = null;
      }
      // 连续同类型累积事件合并覆盖（思考/正文流式更新各只留最后一条）：
      // 避免逐帧堆积事件撑爆 localStorage，也让会话回放只出现一个完整思考块/一段完整回答
      const kindOf = (e) => {
        const bs = e?.type === "assistant/message" && Array.isArray(e.data?.message?.content) ? e.data.message.content : [];
        if (bs.length !== 1) return "";
        if (/reason|think/i.test(String(bs[0]?.type ?? ""))) return "reasoning";
        if (bs[0]?.type === "text") return "text";
        return "";
      };
      const kind = kindOf(ev);
      const prevEv = sess.events[sess.events.length - 1];
      const sid = ev.stream?.id ? String(ev.stream.id) : "";
      const prevSid = prevEv?.stream?.id ? String(prevEv.stream.id) : "";
      if (sid) {
        // 标准流事件：同一 stream.id 的 delta/final 原地覆盖（保留最终态，避免回放出现重复块）
        if (prevSid === sid && !(prevEv?.stream?.phase === "final" && ev.stream?.phase === "delta"))
          sess.events[sess.events.length - 1] = ev;
        else sess.events.push(ev);
      } else if (kind && kind === kindOf(prevEv)) sess.events[sess.events.length - 1] = ev;
      else sess.events.push(ev);
      saveAdapterChat(sess);
      if (isActive()) renderEnvelope(ev, { incremental: true }); // 旧式无 stream 事件仍走兼容增量
    };
    const emitLocalUser = () => {
      emit({
        type: "user/message",
        data: {
          message: { role: "user", content: [{ type: "text", text: task }] },
          source: { kind: "panel-task" },
        },
      });
    };
    if (isActive()) {
      lastLocalSubmitAt = Date.now();
      cancelRequested = false;
      setDialogHook("on");
      setRunning(true);
      setStatus("适配器请求中…");
      ensureLiveLine(); // 占位行全程随流；收尾终态统一清除
    }
    sess.messages.push({ role: "user", content: task });
    const p = (async () => {
      let navigatedOut = false;
      try {
        emitLocalUser();
        const cfg = await readCfg().catch(() => ({}));
        const settings = cfg.relaySettings || {};
        const adapter = await loadAdapter(sess.adapterId);
        const caps = adapter.capabilities || {};
        const aiLevel = adapterAiLevel(adapter, sess.aiLevel || cfg.aiLevel || "dsh");
        const allowedTools = adapterAllowedTools(adapter, aiLevel);
        const manual =
          typeof adapter.getManual === "function"
            ? await adapter.getManual({ aiLevel })
            : String(adapter.manual ?? "");
        const system = [manual, opts.customPrompt ?? cfg.customPrompt ?? ""]
          .filter(Boolean)
          .join("\n\n");
        // 执行一组页面操作指令：逐条翻译成 tool/call + tool/result 信封并回传结果
        // 后台会话仍可读取页面（pageContext / browser_get_state / browser_scroll）并继续处理，仅拦截页面操作类工具
        const runOps = async (ops, stepNo) => {
          const lines = [];
          let navigated = false;
          let stopped = false;
          let denied = false;
          const argsBriefOf = (args) => {
            try {
              return JSON.stringify(args ?? {});
            } catch {
              return "{}";
            }
          };
          for (let i = 0; i < ops.length; i++) {
            const op = ops[i];
            const opIdx = i + 1;
            if (ac.signal.aborted) {
              stopped = true;
              break;
            }
            if (op?.__parseError) {
              const callId = `ad-${sess.sessionId.slice(-4)}-${++opSeq}`;
              emit({
                type: "tool/call",
                data: {
                  callId,
                  name: "page-op",
                  arguments: JSON.stringify({ raw: String(op.raw ?? "").slice(0, 300) }),
                },
              });
              const errMsg = String(op.error || "指令块解析失败");
              emit({ type: "tool/result", data: { callId, error: errMsg } });
              lines.push(`第${stepNo}步操作${opIdx} 指令块解析失败：${errMsg}（未执行）`);
              continue;
            }
            const tool = String(op.tool || "").trim();
            const args = op.args && typeof op.args === "object" && !Array.isArray(op.args) ? op.args : {};
            const callId = `ad-${sess.sessionId.slice(-4)}-${++opSeq}`;
            emit({ type: "tool/call", data: { callId, name: tool || "page-op", arguments: argsBriefOf(args) } });
            if (denied) {
              const msg = "未执行（用户已拒绝前序操作）";
              emit({ type: "tool/result", data: { callId, error: msg } });
              lines.push(`第${stepNo}步操作${opIdx} ${tool || "page-op"}：${msg}`);
              continue;
            }
            if (!KNOWN_PAGE_TOOLS.has(tool)) {
              const msg = `未知工具 ${tool || "(空)"}，不执行`;
              emit({ type: "tool/result", data: { callId, error: msg } });
              lines.push(`第${stepNo}步操作${opIdx} ${tool || "page-op"}：失败（${msg}）`);
              continue;
            }
            if (!allowedTools.has(tool)) {
              const allowList = [...allowedTools].join("、") || "无";
              const msg = `工具 ${tool} 在当前智能等级/适配器能力下不可用（仅允许：${allowList}），已拒绝执行`;
              emit({ type: "tool/result", data: { callId, error: msg } });
              lines.push(`第${stepNo}步操作${opIdx} ${tool}：失败（${msg}）`);
              continue;
            }
            if (tool === "browser_batch") {
              const steps = Array.isArray(args.steps) ? args.steps : [];
              if (!steps.length) {
                const msg = "browser_batch：steps 为空";
                emit({ type: "tool/result", data: { callId, error: msg } });
                lines.push(`第${stepNo}步操作${opIdx} browser_batch：失败（${msg}）`);
                continue;
              }
              const bad = steps.find((s) => !allowedTools.has(String(s?.tool || "")));
              if (bad) {
                const allowList = [...allowedTools].filter((n) => n !== "browser_batch").join("、") || "无";
                const msg = `browser_batch 包含当前不可用的工具 ${String(bad?.tool || "(空)")}（仅允许：${allowList}），已拒绝整批执行`;
                emit({ type: "tool/result", data: { callId, error: msg } });
                lines.push(`第${stepNo}步操作${opIdx} browser_batch：失败（${msg}）`);
                continue;
              }
            }
            const isWrite = adapterOpIsWrite(tool, args);
            if (isWrite && !isActive()) {
              // 后台会话只读能力保留（阅读页面/继续推理作答），页面操作类工具一律不执行
              const reason = "用户已切换到其他会话，后台会话不能操作页面（仅可读取页面并继续回答）";
              emit({ type: "tool/result", data: { callId, error: reason } });
              lines.push(`第${stepNo}步操作${opIdx} ${tool}：${reason}`);
              continue;
            }
            if (isWrite) {
              const cRes = await confirmAdapterWrite(tool, args, ac.signal, isActive);
              if (cRes === "abort") {
                stopped = true;
                break;
              }
              if (cRes === "background") {
                const reason = "用户已切换到其他会话，后台会话不能操作页面（仅可读取页面并继续回答）";
                emit({ type: "tool/result", data: { callId, error: reason } });
                lines.push(`第${stepNo}步操作${opIdx} ${tool}：${reason}`);
                continue;
              }
              if (cRes === "deny") {
                denied = true;
                const msg = "用户拒绝执行该操作，禁止重试；如确需执行请先向用户说明理由";
                emit({ type: "tool/result", data: { callId, error: msg } });
                lines.push(`第${stepNo}步操作${opIdx} ${tool}：用户拒绝执行（未执行）`);
                continue;
              }
            }
            if (ac.signal.aborted) {
              stopped = true;
              break;
            }
            const r = await executeCommand({ tool, args }).catch((e) => ({
              ok: false,
              message: String(e?.message ?? e),
            }));
            if (ac.signal.aborted) {
              stopped = true;
              break;
            }
            const ok = !!r?.ok;
            const msg = String(r?.message ?? "");
            if (ok) emit({ type: "tool/result", data: { callId, message: { content: [] } } });
            else emit({ type: "tool/result", data: { callId, error: msg || "未知错误" } });
            lines.push(
              `第${stepNo}步操作${opIdx} ${tool}(${argsBriefOf(args).slice(0, 160)})：${ok ? "成功" : "失败"}${msg ? `：${String(msg).slice(0, 500)}` : ""}`,
            );
            if (tool === "browser_navigate" && ok) {
              navigated = true;
              for (let j = i + 1; j < ops.length; j++)
                lines.push(`第${stepNo}步操作${j + 1}：未执行（等待导航后新页面就绪）`);
              break;
            }
          }
          return { lines, navigated, stopped, denied };
        };
        for (let stepNo = 1; stepNo <= ADAPTER_MAX_STEPS; stepNo++) {
          if (ac.signal.aborted) throw abortErr();
          if (isActive()) {
            setStatus(stepNo > 1 ? `适配器请求中（第 ${stepNo} 步）…` : "适配器请求中…");
            ensureLiveLine();
          }
          stepVisible = "";
          const messages = sess.messages
            .slice(-ADAPTER_HISTORY_CAP)
            .map((m) => ({ role: m.role, content: m.content }));
          // 页面读写能力：每次请求现抓当前页面内容（页面随操作变化）
          const pageContext = caps.pageRead ? await capturePageContext().catch(() => null) : null;
          const resp = await adapter.buildRequest({
            messages,
            settings,
            system,
            pageContext,
            aiLevel,
            signal: ac.signal,
          });
          if (ac.signal.aborted) throw abortErr();
          if (resp && resp.ok === false) {
            let detail = "";
            try {
              detail = (await resp.text()).slice(0, 300);
            } catch {}
            throw new Error(`HTTP ${resp.status}${resp.statusText ? ` ${resp.statusText}` : ""}${detail ? `：${detail}` : ""}`);
          }
          const streamResult = await adapter.parseStream(resp, { emit, signal: ac.signal });
          if (ac.signal.aborted) throw abortErr();
          const rawContent =
            typeof streamResult?.content === "string" ? streamResult.content : stepVisible || "";
          const ops = Array.isArray(streamResult?.operations) ? streamResult.operations : [];
          if (!ops.length) {
            // 本轮不再输出指令块：任务作答完成
            if (rawContent && rawContent.trim()) sess.messages.push({ role: "assistant", content: rawContent });
            break;
          }
          // 把含指令块的 assistant 原文记入历史，供模型续接
          sess.messages.push({ role: "assistant", content: rawContent || stepVisible || "" });
          const res = await runOps(ops, stepNo);
          if (res.stopped || ac.signal.aborted) throw abortErr();
          const feedback = [
            "【页面操作执行结果】",
            ...res.lines,
            "请根据以上结果继续：如果需要继续操作页面，继续输出操作指令块；如果任务已完成，直接给出最终中文回答，不要再输出操作指令块。",
          ].join("\n");
          sess.messages.push({ role: "user", content: feedback });
          if (res.navigated) {
            navigatedOut = true;
            break;
          }
          if (stepNo === ADAPTER_MAX_STEPS) {
            emit({
              type: "system/message",
              data: {
                message: {
                  content: [{ type: "text", text: "已达到单轮最多 10 步页面操作上限，已停止继续操作。" }],
                },
              },
            });
            break;
          }
        }
        sess.running = false;
        sess.abort = null;
        saveAdapterChat(sess);
        if (isActive()) {
          killLiveLine();
          flushEnvelopeAnswer(false); // 回答落定（复用流式回答元素）
          collapseProcess(); // 过程行进折叠条
          finalizeTurnEnd(null, null); // 操作条稳定落位兜底
          setStatus(navigatedOut ? "页面跳转中…" : "已完成（可继续输入）");
          setRunning(false);
          setDialogHook("off");
          closeLeftoverPoppers();
          if (!navigatedOut) flushNextPending(); // 待发送队列：回合结束自动补发下一条
        } else notifyBgEnd(navigatedOut ? "已跳转页面" : "已完成");
      } catch (e) {
        const aborted = e?.name === "AbortError" || ac.signal.aborted || /abort/i.test(String(e?.name ?? ""));
        sess.running = false;
        sess.abort = null;
        if (aborted) {
          if (stepVisible && sess.messages.at(-1)?.role === "user") {
            sess.messages.push({ role: "assistant", content: stepVisible }); // 保留已生成的部分回答
          }
          saveAdapterChat(sess);
          if (isActive()) {
            killLiveLine();
            flushEnvelopeAnswer(false);
            collapseProcess();
            finalizeTurnEnd(null, null);
            setStatus("已停止（会话保持）");
            setRunning(false);
            setDialogHook("off");
            cancelRequested = false;
            closeLeftoverPoppers();
            flushNextPending();
          } else notifyBgEnd("已停止");
        } else {
          if (
            !stepVisible &&
            sess.messages.at(-1)?.role === "user" &&
            sess.messages.at(-1)?.content === task
          )
            sess.messages.pop(); // 首步失败不污染下轮上下文
          const msg = String(e?.message ?? e);
          emit({ type: "adapter/error", data: { message: msg.startsWith("请求失败") ? msg : `请求失败：${msg}` } });
          saveAdapterChat(sess);
          if (isActive()) {
            killLiveLine();
            flushEnvelopeAnswer(false); // 已有部分正文先落定；错误行保持可见（不折叠进过程条）
            finalizeTurnEnd(null, null);
            setStatus(`出错：${msg}`);
            setRunning(false);
            setDialogHook("off");
            closeLeftoverPoppers();
          } else notifyBgEnd(`出错：${msg}`);
        }
      } finally {
        if (sess.abort === ac) sess.abort = null;
        sess.running = false;
        sess.promise = null;
      }
    })();
    sess.promise = p;
    return p;
  }

  // 自动接管（tabKey 不匹配）：relay 已把该会话改绑到别的标签页（会话列表里点开 = 改绑），
  // 这里走同一条路径把会话绑回本标签页（history?tab= 只取其改绑副作用，不重放消息流），随后从断点继续跟随
  async function takeOverTask(taskId) {
    const sid =
      activeSessionId || loadSessionList().find((s) => s.taskId === taskId)?.sessionId || "";
    if (!sid) return;
    try {
      const cfgNow = await readCfg().catch(() => ({}));
      const d = await api(
        `/task/${taskId}/history?sessionId=${encodeURIComponent(sid)}&tab=${encodeURIComponent(tabKey)}&aiLevel=${encodeURIComponent(cfgNow.aiLevel || "")}`,
      );
      if (taskId !== activeTaskId) return; // 等待期间用户已切到别的会话：不抢
      activeTaskId = d.taskId;
      sessionStorage.setItem("dshAiTask", String(d.taskId));
      setStatus("会话已在当前标签页接管，继续执行");
      pollLoop(d.taskId, lastSeqByTask.get(taskId) ?? 0);
    } catch (e) {
      if (taskId === activeTaskId) halt(e);
    }
  }

  let chatMode = false; // 会话模式：当前任务为 relay 常驻 chat，输入走 /task/:id/message 续聊
  let lastSent = { text: "", ts: 0 }; // 防误触双发：同一文本短时间内只认第一次
  let submitting = false; // 提交链路在途：run() 到任务真正建出/回合提交有一串 await（readCfg/附件/POST /task，经代理链可能 >800ms），
  // 此窗口 stopBtn 尚未亮起、800ms 防抖可能已过期——双击/双回车会全绕过建出第二个任务（双气泡双执行条，tjsmart 实测复发）
  async function run() {
    let task = inputEl.value.trim();
    if (!task && attach.length) task = "请查看附件内容并处理"; // 纯附件发送：给 agent 一句指令
    if (!task) return;
    // 同文本重复提交只认第一次：800ms 防抖；提交在途期间不设时限全程忽略
    if (!/^\//.test(task) && !autoFlush && task === lastSent.text && (Date.now() - lastSent.ts < 800 || submitting)) {
      inputEl.value = "";
      autoGrow();
      setStatus("相同内容刚已提交，已忽略这次重复发送");
      return;
    }
    // lastSent 必须在入队判定之后再写：先写会把 2837 的「与执行中回合同文本」判定变成恒真，
    // 执行中排队的所有新消息都被误判为重复发送而吞掉（0.10.12 实测复发）
    // 执行中/提交在途：一律进待发送队列（chip 可撤回，↑ 可插队立即发），回合结束自动补发；
    // 不再要求 stopBtn 已亮——建任务 RTT 窗口内（stopBtn 未亮、activeTaskId 还是旧值/空）同样入队，
    // 否则第二次提交会落到「停旧建新」分支建出第二个任务。斜杠命令除外：入队会把 /compact 等当续聊
    // 文本补发（DSH 不识别），必须在下方命令路由立即执行（执行中 relay 会 409 明确提示）
    if (!/^\//.test(task) && !autoFlush && (!stopBtn.hidden || submitting)) {
      // 与执行中回合完全同文本：忽略而非排队（tjsmart「发送 2 次」另一路径——双击/双回车的第二条
      // 进队列后回合结束被自动补发又执行一遍；排队只对「新内容」有意义，同文本重跑等回合结束再发）
      if (task === lastSent.text) {
        inputEl.value = "";
        autoGrow();
        setStatus("相同内容执行中，已忽略重复发送（回合结束后可再发）");
        return;
      }
      pendingQueue.push(task);
      inputEl.value = "";
      autoGrow();
      renderPending();
      setStatus(`执行中：已加入待发送（${pendingQueue.length} 条），本回合结束自动发出`);
      return;
    }
    lastSent = { text: task, ts: Date.now() };
    inputEl.value = "";
    autoGrow();
    submitting = true;
    try {
      await runSubmit(task);
    } finally {
      submitting = false;
    }
  }
  async function runSubmit(task) {
    // 当前会话归属模式：已有会话按创建时模式（切换全局下拉不改变），新会话按当前配置
    const cfgNow = await readCfg().catch(() => ({}));
    const activeAdSess = activeAdapterSession();
    const continuing = !!(chatMode && activeTaskId);
    const sessEntry = activeSessionId ? loadSessionList().find((s) => s.sessionId === activeSessionId) : null;
    const activeEntryMode = activeSessionId ? (sessEntry ? normModeId(sessEntry.adapterId || "native") : "") : "";
    const modeId =
      activeAdSess?.adapterId ||
      (continuing ? activeEntryMode || cfgNow.adapterId : cfgNow.adapterId) ||
      "native";
    const adapterModeOn = isChatAdapterId(modeId); // 聊天适配器（本地协议翻译）；v48 等 relay 代理型仍走原生 relay 流程
    if (!adapterModeOn) {
      const relayTarget =
        modeId === cfgNow.relayModeId && cfgNow.relayTarget
          ? cfgNow.relayTarget
          : await relayTargetForMode(modeId, cfgNow);
      if (!relayTarget.ready) {
        const hint = relayTarget.hint || nativeConfigHint(cfgNow) || "原生模式未配置，请先在设置中填写 Relay 地址与 Token";
        inputEl.value = task;
        autoGrow();
        inputEl.focus();
        lastSent = { text: "", ts: 0 }; // 恢复输入框后允许立即重发，不触发重复提交防抖
        setStatus(hint);
        addStep(hint, true); // 状态栏默认隐藏，错误必须进消息流才可见
        return;
      }
    }
    // 「记住：xxx」→ 存本页经验，不执行任务
    const memo = task.match(/^记住[：:]\s*(.+)$/);
    if (memo) {
      if (adapterModeOn) {
        setStatus("兼容模式不支持「记住」功能");
        return;
      }
      const text = memo[1].trim();
      if (!text) {
        setStatus("要记住的内容不能为空");
        return;
      }
      try {
        await api("/memory", { method: "POST", body: JSON.stringify({ host: pageKey(), text }) });
        setStatus(`已记住（${pageKey()}）：${text}`);
      } catch (e) {
        setStatus(`记忆保存失败：${e.message}（请确认本地 DSH 已启动）`);
      }
      return;
    }
    // 斜杠输入：/ 弹命令菜单；光杆 /技能名 → 回填输入框等补说明；
    // /技能名 + 说明 → 按普通文本提交（DSH 手势识别展开技能）；其余整行透传 DSH 命令注册表（/compact、/permission…）
    if (/^\//.test(task)) {
      if (adapterModeOn) {
        setStatus("兼容模式不支持斜杠命令与技能");
        return;
      }
      if (/^\/$/.test(task)) {
        showCommandMenu();
        return;
      }
      const body = task.replace(/^\//, "").trim();
      const name = body.split(/\s+/)[0];
      const rest = body.slice(name.length).trim();
      const hit = (await ensureSkills()).some((s) => s.name === name);
      if (hit && !rest) {
        inputEl.value = `/${name} `;
        autoGrow();
        inputEl.focus();
        setStatus(`已填入技能「${name}」，补充说明后手动发送`);
        return;
      }
      if (!hit) {
        // 非技能命令（/compact 等）：必须在已绑定任务上执行
        if (!activeTaskId) {
          setStatus("请先发起任务或点 + 开启会话");
          return;
        }
        addUserBubble(task);
        runSlash({ action: body }, "命令");
        return;
      }
      // 技能名 + 说明：落到下方按普通文本提交（无任务也走新任务链路，DSH 手势识别展开技能）
    }
    if (activeTaskId && !chatMode) {
      // 旧任务回合未结束也可直接发起新任务：旧回合不停止，转后台继续执行（多会话并行），后续走新任务分支
      leaveActiveSession();
    }
    const chatAdSess =
      activeAdSess ||
      (chatMode && activeSessionId && isChatAdapterId(sessEntry?.adapterId)
        ? restoreAdapterSession(sessEntry)
        : null);
    if (chatMode && activeTaskId && chatAdSess) {
      // 适配器会话续聊：沿用该会话创建时的适配器与历史（切换全局下拉不改变已有会话模式）
      if (attach.length) {
        setStatus("兼容模式暂不支持上传附件");
        return;
      }
      void adapterRunTurn(chatAdSess, task);
      return;
    }
    if (chatMode && activeTaskId) {
      // 会话续聊：同一会话提交新回合（可追问、可继续操作页面）
      const att = await flushAttachments(activeTaskId, modeId);
      if (att === null) return; // 附件上传失败：预览条保留，不提交
      const submit = (tid) =>
        api(`/task/${tid}/message`, {
          method: "POST",
          body: JSON.stringify({ text: task + att, tabKey, aiLevel: cfgNow.aiLevel || "dsh" }),
          relayMode: modeId,
        });
      try {
        cancelRequested = false;
        setDialogHook("on");
        await submit(activeTaskId);
        lastLocalSubmitAt = Date.now(); // 回显回声豁免窗口起点（见声明处注释）
        setRunning(true);
        // 循环已死（被接管/结束无存活循环）才重拉；活循环挂在 SSE 上自然接住新事件
        if (liveLoopTask !== activeTaskId)
          pollLoop(activeTaskId, lastSeqByTask.get(activeTaskId) ?? 0);
        // 气泡由 relay 的 user 事件经推送回显（刷新重放也能恢复），本地不重复画
        setStatus("已提交，DSH agent 执行中");
        ensureLiveLine(); // 首个可见内容前的占位行（原生「深度求索中」样式）
      } catch (e) {
        // 状态分裂兜底（如刚切回会话、首轮 poll 还没带回 running 态）：面板认为空闲但 relay 回合仍在——
        // 直接调 cancel 停掉残留回合（此刻 stopBtn 未亮，stopRunningTurn 会空转；等同点停止，会话保留）后重发一次
        if (/当前回合执行中/.test(String(e?.message ?? e))) {
          try {
            await api("/task/cancel", {
              method: "POST",
              body: JSON.stringify({ taskId: activeTaskId }),
              relayMode: modeId,
            });
          } catch {
            /* 停止失败也让重发试一把：relay 若仍 running 会再次 409 落入通用错误处理 */
          }
          try {
            await submit(activeTaskId);
            lastLocalSubmitAt = Date.now();
            setRunning(true);
            setStatus("已提交，DSH agent 执行中");
            ensureLiveLine();
            if (liveLoopTask !== activeTaskId)
              pollLoop(activeTaskId, lastSeqByTask.get(activeTaskId) ?? 0); // 循环已死才重拉
            return;
          } catch (e2) {
            e = e2; // 重发仍失败：落入下方通用错误处理
          }
        }
        // relay 重启清空任务记录： sessionId 仍在，自动重挂会话后重发一次，用户无感
        if (!TASK_GONE_RE.test(String(e?.message ?? e)) || !activeSessionId) {
          sendFailed(e);
          return;
        }
        try {
          const d = await api(
            `/task/${activeTaskId}/history?sessionId=${encodeURIComponent(activeSessionId)}&tab=${encodeURIComponent(tabKey)}&aiLevel=${encodeURIComponent(cfgNow.aiLevel || "")}`,
            { relayMode: modeId },
          );
          activeTaskId = d.taskId; // 重挂得到新 taskId，回写绑定
          sessionStorage.setItem("dshAiTask", String(d.taskId));
          await submit(d.taskId);
          lastLocalSubmitAt = Date.now();
          setRunning(true);
          addStep(`检测到 relay 重启，会话已自动重挂（新任务 ${d.taskId}），消息已重新提交`, "warn");
          setStatus("已提交，DSH agent 执行中");
          ensureLiveLine();
          pollLoop(d.taskId, d.seq); // 接管轮询（自增 pollGen 令旧循环失效），从重挂末尾续接不重不漏
        } catch (e2) {
          taskGone(); // 重挂也失败：降级解绑，引导走历史会话
        }
      }
      return;
    }
    if (stepsEl.childNodes.length) {
      // 上一任务对话保留堆叠，分隔线标示新任务起点（与 DSH 一致）；上文仍可从会话列表回放
      const sep = document.createElement("div");
      sep.className = "divider";
      sep.textContent = "── 新任务 ──";
      stepsEl.appendChild(sep);
    }
    clearHighlights(); // 兜底清掉上一任务可能残留的索引标注（首条气泡由 relay 的 user 事件经 poll 回显，刷新/切会话回放不丢）
    try {
      const { customPrompt, aiLevel, workspace, workspaceMap, adapterId } = await readCfg();
      // 多工作空间路由映射：发起任务那一刻按当前路由命中目录；未命中保持原值
      // （JSON 命中后 readCfg 已把 workspace 置空，未命中即空串回退，语义与无映射一致）
      const ws = resolveWs({ workspace, workspaceMap });
      if (isChatAdapterId(adapterId)) {
        // 新会话走聊天适配器模式（不请求 relay /task）
        if (attach.length) {
          setStatus("兼容模式暂不支持上传附件");
          return;
        }
        await adapterStartNew(task, { customPrompt, aiLevel, workspace: ws, adapterId });
        return;
      }
      const att = await flushAttachments(null, adapterId);
      if (att === null) return; // 附件上传失败：预览条保留，不提交
      const d = await api("/task", {
        method: "POST",
        body: JSON.stringify({
          text: task + att,
          url: location.href,
          title: document.title,
          pageKey: pageKey(),
          customPrompt,
          aiLevel: aiLevel || "dsh",
          workspace: ws || "",
          tabKey,
        }),
        relayMode: adapterId,
      });
      activeTaskId = d.taskId;
      activeSessionId = d.sessionId;
      sessionStorage.setItem("dshAiTask", String(d.taskId));
      saveSessionEntry({ sessionId: d.sessionId, taskId: d.taskId, title: task.slice(0, 200), ts: Date.now(), ws: ws || "", adapterId: adapterId || "native" }); // 存 200 字符，列表行只显示前 10、悬停提示全文；ws=创建时工作区（会话列表按它做空间隔离）；adapterId=会话归属模式
      cancelRequested = false;
      lastLocalSubmitAt = Date.now(); // 回显回声豁免窗口起点（见声明处注释）
      setRunning(true);
      setDialogHook("on");
      addStep(`已创建 DSH 会话：${d.sessionId}（可在 DSH web UI 查看/追问）`);
      setStatus("任务已提交，DSH agent 执行中");
      ensureLiveLine(); // 新任务同样起占位行（0.10.28 修复：此前只有续聊路径有，新任务全程无「深度求索中」动态行，长工具静默期像卡死）
      pollLoop(d.taskId);
    } catch (e) {
      // 新任务没建出：刚转后台的旧会话仍是当前显示的会话，撤销后台登记
      bgSess.delete(activeSessionId);
      saveBg();
      // 本标签页已有进行中的任务（0.8.24）：自动认领接管，不再红字报错；
      // 用户刚输入的内容不丢——转入待发送队列，接管的回合结束后自动补发
      if (/该标签页已有进行中的任务/.test(String(e?.message ?? e))) {
        try {
          const newMode = normModeId(cfgNow.adapterId || "native");
          const t = await api(`/task/by-tab?tabKey=${encodeURIComponent(tabKey)}`, { relayMode: newMode });
          if (t?.taskId) {
            await loadSession({ taskId: t.taskId, sessionId: t.sessionId, adapterId: newMode });
            if (task && !/^\//.test(task)) {
              pendingQueue.push(task); // loadSession 会清队列，必须在认领完成后再入队
              renderPending();
              setStatus(`已接管本页进行中的任务，输入已加入待发送（${pendingQueue.length} 条），回合结束自动发出`);
            } else {
              setStatus("已接管本页进行中的任务");
            }
            return;
          }
        } catch {
          /* 认领失败落入通用错误处理 */
        }
      }
      halt(e);
    }
  }

  // ---------- DSH 提问卡：ask_user_question 挂起时面板内直接作答（经 relay 走官方 answer 注入） ----------
  // opts.answerUrl：孤儿卡（DSH 自发会话）回答端点，缺省走绑定任务端点；opts.source：孤儿来源 sessionId（加来源标注行）
  let qCallId = "";
  const answeredQs = new Set(); // 已回答过的问题 callId（0.9.38）：回答后在途旧快照仍可能带回同一提问（25s 挂起拍竞态），凭此跳过不再重弹
  function hideQuestion() {
    qboxEl.hidden = true;
    qboxEl.replaceChildren();
    delete qboxEl.dataset.ap; // 清审批标记，防后续 hideApproval 误伤提问卡
    delete qboxEl.dataset.src; // 清孤儿来源标记
  }
  function showQuestion(q, opts = {}) {
    if (qCallId === q.callId || answeredQs.has(q.callId)) return; // 同一问题已渲染（poll 幂等）；已答过的不因在途旧快照回灌重弹
    qCallId = q.callId;
    qboxEl.replaceChildren();
    if (opts.source) qboxEl.dataset.src = "ask"; // 孤儿卡标记：任务快照不误收、SSE asks 通道据此让路任务卡
    else delete qboxEl.dataset.src; // 任务卡覆盖孤儿卡时清标记，hide 守卫按来源放行
    const picks = q.questions.map(() => new Set()); // 每问已选项
    const inputs = [];
    const el = (tag, cls, text) => {
      const n = document.createElement(tag);
      n.className = cls;
      if (text) n.textContent = text;
      qboxEl.append(n);
      return n;
    };
    if (opts.source) el("div", "qh", `来自 DSH 会话 …${String(opts.source).slice(-6)}（非面板任务）`);
    q.questions.forEach((item, i) => {
      if (item.header) el("div", "qh", item.header);
      el("div", "qt", item.question);
      if (item.options?.length) {
        for (const label of item.options) {
          const b = el("button", "qopt", label);
          b.addEventListener("click", () => {
            if (item.multiSelect)
              picks[i].has(label) ? picks[i].delete(label) : picks[i].add(label);
            else {
              picks[i].clear();
              picks[i].add(label);
              if (inputs[i]) inputs[i].value = ""; // 单选：选项与自定义输入互斥
            }
            refreshHighlight();
          });
        }
        // 对齐 DSH 原生提问卡「输入你的答案」行：有选项时也常驻自由输入框，提交值走该问 custom 答案
        inputs[i] = el("input", "qin");
        inputs[i].placeholder = "输入你的答案";
      } else {
        inputs[i] = el("input", "qin");
        inputs[i].placeholder = "自定义回答";
      }
      inputs[i].addEventListener("input", () => {
        // 单选：填写自定义答案即清空已选项（与选项互斥）；多选允许选项与输入并存
        if (!item.multiSelect && inputs[i].value.trim() && picks[i].size) {
          picks[i].clear();
          refreshHighlight();
        }
      });
    });
    const submitAnswer = async (answers, btn) => {
      btn.disabled = true;
      try {
        await api(opts.answerUrl || `/task/${activeTaskId}/answer`, {
          method: "POST",
          body: JSON.stringify({ callId: q.callId, answers }),
        });
        // 回答气泡由 relay answerRoute 以 user 事件下发（会唤醒挂起的 poll），本地不再 addStep 防重复
        answeredQs.add(q.callId); // 先记账再收卡：在途旧快照带回同一提问时 showQuestion 凭此跳过
        hideQuestion();
      } catch (e) {
        setStatus(`回答失败：${e.message}`);
        btn.disabled = false;
      }
    };
    const qrow = el("div", "qrow");
    const sub = document.createElement("button");
    sub.className = "qsub";
    sub.textContent = "提交回答";
    qrow.append(sub);
    const skip = document.createElement("button");
    skip.className = "qsub qskip";
    skip.textContent = "跳过";
    qrow.append(skip);
    sub.addEventListener("click", async () => {
      const answers = q.questions.map((item, i) => {
        const custom = inputs[i]?.value.trim() || "";
        return {
          id: item.id,
          // 单选：选项与自定义输入互斥，有 custom 时不再带 selected
          selected: !item.multiSelect && custom ? [] : [...picks[i]],
          ...(custom ? { custom } : {}),
        };
      });
      const bad = answers.findIndex((a) => !a.selected.length && !a.custom);
      if (bad >= 0) {
        setStatus(`第 ${bad + 1} 问尚未作答`);
        return;
      }
      await submitAnswer(answers, sub);
    });
    skip.addEventListener("click", async () => {
      // 跳过 = 全部不选，交由 agent 按推荐方案继续；已填的文字描述仍随答案带上
      const answers = q.questions.map((item, i) => ({
        id: item.id,
        selected: [],
        custom: inputs[i]?.value.trim() || "（跳过：请按推荐方案继续）",
      }));
      await submitAnswer(answers, skip);
    });
    qboxEl.hidden = false;
    setStatus("等待回答");
    function refreshHighlight() {
      // 按渲染顺序重刷所有选项按钮高亮（与 picks 对齐）
      const btns = [...qboxEl.querySelectorAll(".qopt")];
      let bi = 0;
      q.questions.forEach((item, i) => {
        if (!item.options?.length) return;
        for (const label of item.options) btns[bi++]?.classList.toggle("on", picks[i].has(label));
      });
    }
  }

  // ---------- DSH 权限审批卡：越权请求（如写工作区外文件）原本只在 DSH web UI 弹，这里面板内直接批 ----------
  // opts.answerUrl/opts.source：孤儿卡（DSH 自发会话）审批端点与来源 sessionId，缺省保持绑定任务行为
  let approvalKey = "";
  // 已本地应答的审批 key 集合（0.9.47）：应答后在途长轮询拍/重连重放仍可能携带同一条审批
  //（快照构建早于 relay 结算），无此去重会“选完又弹一下再消失”——与命令 cmdCache 去重（0.9.18）同类问题
  const answeredApprovals = new Set();
  const ANSWERED_CAP = 50; // 审批是低频交互，留最近 N 条防长会话膨胀（对齐 cmdCache 容量思路）
  function hideApproval() {
    approvalKey = "";
    if (qboxEl.dataset.ap === "1") {
      qboxEl.hidden = true;
      qboxEl.replaceChildren();
      delete qboxEl.dataset.ap;
      delete qboxEl.dataset.src; // 清孤儿来源标记
    }
  }
  function showApproval(a, opts = {}) {
    const key = `${a.toolName}|${a.reason}|${a.callId ?? ""}`; // 孤儿卡带 holdId：先后两张同工具同理由的审批不误判为已渲染
    if (answeredApprovals.has(key)) return; // 已应答审批的重复投递：不再二次弹卡
    if (approvalKey === key && qboxEl.dataset.ap === "1") return; // 同一审批已渲染（poll 幂等）
    approvalKey = key;
    hideQuestion(); // 审批与提问互斥（agent 阻塞在审批上不可能同时提问）
    qboxEl.dataset.ap = "1";
    qboxEl.replaceChildren();
    if (opts.source) qboxEl.dataset.src = "ask"; // 孤儿卡标记（同 showQuestion）
    else delete qboxEl.dataset.src;
    const el = (tag, cls, text) => {
      const n = document.createElement(tag);
      n.className = cls;
      if (text) n.textContent = text;
      qboxEl.append(n);
      return n;
    };
    if (opts.source) el("div", "qh", `来自 DSH 会话 …${String(opts.source).slice(-6)}（非面板任务）`);
    el("div", "qh", "等待审批（可能越权，请确认）");
    el("div", "qt", a.reason || `工具 ${a.toolName} 请求越权执行`);
    const row = el("div", "");
    row.style.cssText = "display:flex;gap:8px;margin-top:2px";
    const reject = document.createElement("button");
    reject.className = "qopt";
    reject.textContent = "拒绝";
    const allow = document.createElement("button");
    allow.className = "qopt";
    allow.textContent = "允许一次";
    allow.style.cssText = "background:#1a1a1a;color:#fff;border-color:#1a1a1a";
    row.append(reject, allow);
    const answer = async (outcome) => {
      reject.disabled = allow.disabled = true;
      try {
        await api(opts.answerUrl || `/task/${activeTaskId}/approval`, {
          method: "POST",
          // 绑定任务无 callId（序列化时省略，body 与原形状等价）；孤儿卡 callId = holdId 供 relay 定位托管条目
          body: JSON.stringify({ callId: a.callId, outcome }),
        });
        // 决定气泡由 relay approvalRoute 以 user 事件下发，本地不重复画
        answeredApprovals.add(key); // 记入已答：在途拍/重连重放同审批不再二次弹卡
        if (answeredApprovals.size > ANSWERED_CAP) answeredApprovals.delete(answeredApprovals.values().next().value); // 淘汰最早一条
        hideApproval();
      } catch (e) {
        setStatus(`审批提交失败：${e.message}`);
        reject.disabled = allow.disabled = false;
      }
    };
    reject.addEventListener("click", () => answer("rejected"));
    allow.addEventListener("click", () => answer("allowed-once"));
    qboxEl.hidden = false;
  }

  // 原生 SSE 源：直接读取 /task/:id/stream，逐事件帧：
  // 每个事件单独一帧 data:<信封>，状态变化另推精简快照帧（按帧内容形态区分）。
  // 断线/网络异常/45s 无数据看门狗按指数退避重连（2s→4s→8s→10s 封顶），游标续传；
  // 连续失败超过 10 次停止自动重连并显示「失败请重试」遮罩，用户点击重试后才重新触发；
  // 首次建连 404/403 等 HTTP 错误原样上抛，交给 pollLoop 的 taskGone/takeOverTask 处理。
  function openNativeSseSource(taskId, myGen, getAfter) {
    const RETRY_LIMIT = 10;
    let closed = false;
    let connAc = null;
    let reader = null;
    let decoder = new TextDecoder();
    let buf = "";
    let parseQueue = [];
    let watchdog = null;
    let lastChunkAt = 0;
    let failCount = 0;
    const retryOrBlock = async () => {
      failCount++;
      if (failCount > RETRY_LIMIT) {
        showRelayRetry();
        setStatus("本地助手连接失败，请重试");
        const err = new Error("relay_retry_required");
        err.retryNeeded = true;
        throw err;
      }
      const delay = Math.min(2000 * 2 ** (failCount - 1), 10000);
      setStatus(`与本地助手连接中断，${Math.round(delay / 1000)} 秒后重试（第 ${failCount} 次）…`);
      await new Promise((r2) => setTimeout(r2, delay));
    };

    const closeConn = () => {
      if (watchdog) {
        clearInterval(watchdog);
        watchdog = null;
      }
      const ac = connAc;
      connAc = null;
      if (activeSseAbort === ac) activeSseAbort = null;
      const rd = reader;
      reader = null;
      try {
        rd?.cancel?.();
      } catch {}
      try {
        ac?.abort();
      } catch {}
    };
    const drainFrames = () => {
      for (;;) {
        const sep = /\r?\n\r?\n/.exec(buf);
        if (!sep) return;
        const frame = buf.slice(0, sep.index);
        buf = buf.slice(sep.index + sep[0].length);
        const dataLines = [];
        for (const line of frame.split(/\r?\n/)) {
          if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
        }
        if (!dataLines.length) continue;
        try {
          const obj = JSON.parse(dataLines.join("\n"));
          if (!obj || typeof obj !== "object") continue;
          // 事件信封（有字符串 type + 数字 seq，无 taskId）与状态快照（taskId/status 字段）按形态区分
          if (typeof obj.type === "string" && typeof obj.seq === "number" && obj.taskId === undefined) {
            parseQueue.push({ __streamEvent: true, ev: obj });
          } else {
            parseQueue.push({ ...obj, type: "snapshot" });
          }
        } catch {}
      }
    };

    async function next() {
      if (closed || myGen !== pollGen) return null;
      if (parseQueue.length) return parseQueue.shift();
      for (;;) {
        if (closed || myGen !== pollGen) return null;
        if (!reader) {
          const ac = new AbortController();
          connAc = ac;
          activeSseAbort = ac;
          try {
            const r = await rawFetch(
              `/task/${taskId}/stream?after=${getAfter()}&tab=${encodeURIComponent(tabKey)}`,
              { signal: ac.signal, stream: true },
            );
            if (closed || myGen !== pollGen) {
              closeConn();
              return null;
            }
            if (!r.ok) {
              let detail = "";
              try {
                detail = (await r.json())?.error?.message || "";
              } catch {}
              closeConn();
              throw new Error(detail || `HTTP ${r.status}`);
            }
            const ct = String(r.headers.get("content-type") || "");
            if (!r.body || !/text\/event-stream/i.test(ct)) {
              try {
                await r.body?.cancel?.();
              } catch {}
              closeConn();
              throw new Error("SSE 流响应异常（非 event-stream）");
            }
            reader = r.body.getReader();
            decoder = new TextDecoder();
            buf = "";
            parseQueue = [];
            failCount = 0; // 建连成功：重置连续失败计数
            lastChunkAt = Date.now();
            watchdog = setInterval(() => {
              if (!closed && Date.now() - lastChunkAt > 45000) closeConn();
            }, 5000);
          } catch (e) {
            const aborted = closed || myGen !== pollGen;
            closeConn();
            if (aborted) return null;
            const msg = String(e?.message ?? "") + " " + String(e?.name ?? "");
            if (!/fetch|network|failed|abort|timeout/i.test(msg)) throw e;
            await retryOrBlock();
            continue;
          }
        }
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (closed || myGen !== pollGen) {
              closeConn();
              return null;
            }
            if (done) {
              closeConn();
              break;
            }
            lastChunkAt = Date.now();
            if (value?.length) {
              buf += decoder.decode(value, { stream: true });
              drainFrames();
              if (parseQueue.length) return parseQueue.shift();
            }
          }
        } catch {
          const aborted = closed || myGen !== pollGen;
          closeConn();
          if (aborted) return null;
          await retryOrBlock();
          continue;
        }
        if (closed || myGen !== pollGen) return null;
        await new Promise((r2) => setTimeout(r2, 1000));
      }
    }

    function close() {
      closed = true;
      closeConn();
    }
    return { next, close };
  }

  async function stop() {
    const adSess = activeAdapterSession();
    if (adSess) {
      // 适配器会话：AbortController 打断 fetch，循环自收尾并保留会话；绝不走 relay /task/cancel
      if (adSess.running) {
        setStatus("正在停止…");
        cancelRequested = true; // 中断进行中的 browser_batch 每步循环
        try {
          adSess.abort?.abort();
        } catch {}
      }
      return;
    }
    if (!activeTaskId) return;
    const taskId = activeTaskId;
    cancelRequested = true; // 立即生效：中断 batch 每步循环、跳过后续命令
    setStatus("正在停止…");
    // 兜底先行：无论 /task/cancel 是否及时返回，3s 内强制恢复输入态（正常时 poll 会更快带回）
    setTimeout(() => {
      if (activeTaskId === taskId && !stopBtn.hidden) {
        setRunning(false);
        clearHighlights(); // 兜底：poll 迟迟带不回空闲态时也把索引标注清掉
        setStatus(chatMode ? "已停止（会话保持）" : "已停止");
      }
    }, 3000);
    try {
      const r = await api("/task/cancel", { method: "POST", body: JSON.stringify({ taskId }) });
      // relay 停止即转会话模式（chat=true/status=chat）：面板立即绑定续聊态，不等下一拍快照——
      // 否则快照到达前重发会落进新任务分支（新建会话，与 DSH「停止后续聊」行为不符）
      if (r?.status === "chat") chatMode = true;
    } catch (e) {
      setStatus(`停止失败：${e.message}`);
    }
  }

  runBtn.addEventListener("click", run);
  stopBtn.addEventListener("click", stop);
  retryBtnEl?.addEventListener("click", retryRelayNow);
  $(".settings").addEventListener("click", async () => {
    if (setboxEl.classList.contains("show")) {
      setboxEl.classList.remove("show"); // 抽屉开合同会话列表：加/去 show
      return;
    }
    sessboxEl.classList.remove("show"); // 与会话抽屉互斥（同一停靠位）
    const cfg = await readCfg();
    const lk = cfg.lockedFields || {}; // 前端 JS 配置了哪项，该项只读（按字段锁定）
    const ro = (k) => (lk[k] ? " readonly" : "");
    const dis = (k) => (lk[k] ? " disabled" : "");
    const esc = (s) =>
      String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/"/g, "&quot;")
        .replace(/</g, "&lt;");
    const adapterOpts = [
      `<option value="native">原生</option>`,
      ...adapterManifest.map((a) => `<option value="${esc(a.id)}">${esc(a.label)}</option>`),
    ].join("");
    const scopeOptionsHtml = `<option value="dshonly">L0：纯 DSH（页面只读）</option><option value="none">L1：仅问答（页面只读）</option><option value="page">L2：本页面读写（禁导航）</option><option value="site">L3：站内浏览（同域含子域可导航）</option><option value="dsh">L4：页面+DSH 工具（默认）</option>${isExt ? '<option value="all">L5：DSH 全量+浏览器全量</option>' : ""}`;
    const nativeOnlyHtml = `<label class="s-native-only">Relay 地址</label><input class="s-url s-native-only"${ro("baseURL")} value="${esc(cfg.baseURL)}">
      <label class="s-native-only">Relay Token</label><input class="s-token s-native-only"${ro("token")} value="${esc(cfg.apiKey)}">
      <label class="s-native-only">工作区（DSH 会话按此目录归组，留空不分组）</label><input class="s-ws s-native-only"${ro("workspace")} value="${esc(cfg.workspaceRaw || cfg.workspace)}" placeholder="/绝对路径/到/工作区">`;
    setboxEl.querySelector(".slist").innerHTML = `
      <div class="diag">当前站点：${esc(siteId || "未知")}（保存仅对当前站点生效，优先于全局默认）</div>
      <label>relay模式（切换只影响新会话，不中断当前会话）</label><select class="s-adapter"${dis("adapterId")}>${adapterOpts}</select>
      <div class="s-adapter-fields"></div>
      ${nativeOnlyHtml}
      <label>智能等级</label>
      <select class="s-scope"${dis("aiLevel")}>${scopeOptionsHtml}</select>
      <label>自定义指令（站点级，留空回落全局默认）</label><textarea class="s-custom" placeholder="例如：填写日期一律用今天往前推一天的日期">${esc(cfg.customPrompt)}</textarea>
      ${
        `<div class="row2"><button class="save">保存</button><button class="clear">${isExt ? "清除当前站点覆盖" : "清除本机覆盖"}</button></div>`
      }
      ${isExt ? `<div class="row2"><button class="clear open-global">扩展全局设置（未单独设置站点的页面生效）</button></div>` : ""}
      <div class="diag">面板 v${esc(PANEL_VERSION)} · 渲染核心${
        coreApi ? "已加载（DSH 管线）" : corePromise ? "加载中…" : "未加载（降级 marked 轻量渲染）"
      }</div>
      <div class="diag">备胎渲染统计（评估移除 marked 用）：${(() => {
        const st = readLegacyStat();
        return st.count
          ? `已触发 ${st.count} 次，最近「${esc(st.lastReason)}」@ ${esc(st.lastAt)}`
          : "从未触发";
      })()}</div>`;
    const scopeInitEl = setboxEl.querySelector(".s-scope");
    if (scopeInitEl) scopeInitEl.value = cfg.aiLevel;
    const adapterSel = setboxEl.querySelector(".s-adapter");
    const adapterFieldsEl = setboxEl.querySelector(".s-adapter-fields");
    let adapterFieldSettings = { ...(cfg.relaySettings || {}) };
    // 适配器会话档位下拉：只保留该适配器能力支持的档位，不支持的档位静默钳制
    const applyScopeOptions = (adapter) => {
      const scopeEl = setboxEl.querySelector(".s-scope");
      if (!scopeEl) return;
      if (!adapter) {
        scopeEl.innerHTML = scopeOptionsHtml;
        scopeEl.value = cfg.aiLevel;
        return;
      }
      const prev = scopeEl.value || cfg.aiLevel;
      const caps = adapter.capabilities || {};
      const levels = ["none"];
      if (caps.pageWrite === true) levels.push("page");
      if (caps.pageWrite === true && caps.navigate === true) levels.push("site");
      scopeEl.innerHTML = levels
        .map((v) => `<option value="${v}">${esc(AI_LEVELS[v]?.label || v)}</option>`)
        .join("");
      scopeEl.value = adapterAiLevel(adapter, prev);
    };
    async function renderAdapterFields(adapterId) {
      adapterFieldsEl.innerHTML = "";
      setboxEl.querySelectorAll(".s-native-only").forEach((el) => {
        el.style.display = adapterId === "native" ? "" : "none";
      });
      if (adapterId === "native") {
        applyScopeOptions(null);
        return;
      }
      adapterFieldsEl.innerHTML = `<div class="diag">适配器加载中…</div>`;
      let adapter;
      try {
        adapter = await loadAdapter(adapterId);
      } catch (e) {
        if (adapterSel.value !== adapterId) return;
        adapterFieldsEl.innerHTML = `<div class="diag" style="color:#d33">适配器加载失败：${esc(String(e?.message || e))}</div>`;
        return;
      }
      if (adapterSel.value !== adapterId) return;
      if (adapter.relayProxy) {
        // relay 代理型（v48 等）：远端地址/token 内置，档位同原生，不提供本地输入项
        applyScopeOptions(null);
        const base = String(adapter.relayProxy.baseURL || "");
        adapterFieldsEl.innerHTML = `<div class="diag">内置远端 relay：${esc(base)}（地址与 Token 已固定在插件中，无需填写）</div>`;
        return;
      }
      applyScopeOptions(adapter);
      const fields = Array.isArray(adapter.fields) ? adapter.fields : [];
      adapterFieldsEl.innerHTML = fields
        .map((f) => {
          const val = adapterFieldSettings[f.key] ?? f.defaultValue ?? "";
          const type = f.type === "password" ? "password" : "text";
          const roField = lk.relaySettings?.[f.key] ? " readonly" : "";
          return `<label>${esc(f.label || f.key)}</label><input class="s-adapter-field" data-key="${esc(f.key)}" type="${type}"${roField} value="${esc(val)}" placeholder="${esc(f.placeholder || "")}">`;
        })
        .join("");
    }
    adapterSel.value = cfg.adapterId;
    adapterSel.addEventListener("change", () => {
      // 切换前收集当前可见适配器字段值，避免切换丢失未保存修改
      for (const inp of adapterFieldsEl.querySelectorAll(".s-adapter-field")) {
        adapterFieldSettings[inp.dataset.key] = inp.value;
      }
      void renderAdapterFields(adapterSel.value);
    });
    void renderAdapterFields(cfg.adapterId);
    setboxEl.style.width = panel.getBoundingClientRect().width + "px"; // 宽度对齐面板（同会话抽屉）
    setboxEl.classList.add("show"); // 右侧抽屉滑入
    // 保存即写配置覆盖（扩展=chrome.storage / 页面=localStorage，readCfg 每次请求现读，下个任务即生效）；留空 = 移除该项覆盖
    setboxEl.querySelector(".save").addEventListener("click", async () => {
      const v = (sel) => (setboxEl.querySelector(sel)?.value || "").trim();
      const customPrompt = v(".s-custom");
      // 前端 JS 已配置的项只读：不提交覆盖，保持配置值
      const save = { customPrompt };
      if (!lk.baseURL) save.baseURL = v(".s-url");
      if (!lk.token) save.token = v(".s-token");
      if (!lk.workspace) save.workspace = v(".s-ws");
      if (!lk.aiLevel) save.aiLevel = v(".s-scope");
      if (!lk.adapterId) save.adapterId = adapterSel.value || "native";
      const fieldInputs = [...adapterFieldsEl.querySelectorAll(".s-adapter-field")];
      const unlockedInputs = fieldInputs.filter((inp) => !lk.relaySettings?.[inp.dataset.key]);
      if (!lk.adapterId || unlockedInputs.length) {
        const relaySettings = { ...adapterFieldSettings };
        for (const inp of unlockedInputs) relaySettings[inp.dataset.key] = inp.value;
        save.relaySettings = relaySettings;
      }
      await cfgSave(save);
      if (!lk.adapterId) currentAdapterId = save.adapterId;
      setboxEl.classList.remove("show");
      setStatus("已保存");
    });
    // 清除当前站点本机覆盖，回落前端 JS 配置 / 默认值
    setboxEl.querySelector(".clear:not(.open-global)").addEventListener("click", async () => {
      await cfgClear();
      setboxEl.classList.remove("show");
      setStatus("已清除");
    });
    setboxEl.querySelector(".open-global")?.addEventListener("click", () => {
      chrome.runtime.sendMessage({ type: "open-options" });
    });
  });
  setboxEl.querySelector(".sback").addEventListener("click", () => setboxEl.classList.remove("show"));
  function autoGrow() {
    inputEl.style.height = "auto";
    inputEl.style.height = `${Math.min(inputEl.scrollHeight, 120)}px`;
  }
  // 输入 / 实时弹命令菜单（对齐官方交互），其他内容收起
  inputEl.addEventListener("input", () => {
    autoGrow();
    if (inputEl.value === "/") showCommandMenu();
    else closeMenu();
  });
  inputEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      run();
    }
  });

  // 面板几何：吸顶右侧全高（上下各回 8px），仅宽度可拖拽记忆（左下手柄往左拖变宽，最小 380px），localStorage
  const GEO_KEY = "dshAiPanelGeo";
  const MIN_W = 380;
  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
  const geo = (() => {
    try { return JSON.parse(localStorage.getItem(GEO_KEY)) || {}; } catch { return {}; }
  })();
  if (geo.w) panel.style.width = clamp(Number(geo.w) || MIN_W, MIN_W, window.innerWidth - MIN_W) + "px";
  const saveGeo = () => {
    const r = panel.getBoundingClientRect();
    try {
      localStorage.setItem(GEO_KEY, JSON.stringify({ w: Math.round(r.width) }));
    } catch {}
  };
  const startDrag = (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const w0 = panel.getBoundingClientRect().width, x0 = e.clientX;
    const maxW = () => window.innerWidth - MIN_W; // 至少给页面留 380px
    const onMove = (ev) => {
      panel.classList.add("dragging");
      // 左下手柄：往左拖变宽，面板锚定右上角、高度固定不动
      panel.style.width = clamp(w0 + (x0 - ev.clientX), MIN_W, maxW()) + "px";
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove, true);
      window.removeEventListener("mouseup", onUp, true);
      setTimeout(() => panel.classList.remove("dragging"), 0);
      saveGeo();
    };
    window.addEventListener("mousemove", onMove, true);
    window.addEventListener("mouseup", onUp, true);
  };
  $(".grip").addEventListener("mousedown", startDrag);
  $(".edge").addEventListener("mousedown", startDrag); // 左缘整边同套拖拽（往左拖变宽）

  const tab = $(".tab");
  // 停靠标签：默认右下角，可上下拖动（范围限制在页面内），位置 localStorage 记忆；拖动后松手不触发展开
  const TAB_Y_KEY = "dshAiTabY";
  const tabClamp = (top, h) => clamp(top, 0, window.innerHeight - h);
  try {
    const y = parseFloat(localStorage.getItem(TAB_Y_KEY)); // null→NaN，恰好跳过无记忆场景
    if (Number.isFinite(y)) tab.style.top = tabClamp(y, 22) + "px"; // 有记忆值：从 bottom 定位切换为 top 定位
  } catch {}
  let tabDragged = false;
  tab.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const r = tab.getBoundingClientRect();
    const y0 = e.clientY, top0 = r.top;
    let moved = false;
    const onMove = (ev) => {
      if (Math.abs(ev.clientY - y0) > 3) moved = true;
      tab.style.top = tabClamp(top0 + (ev.clientY - y0), r.height) + "px";
      tab.style.bottom = "auto";
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove, true);
      window.removeEventListener("mouseup", onUp, true);
      if (moved) {
        tabDragged = true; // click 在 mouseup 后触发：刚拖动完这几次点击不当成展开
        try { localStorage.setItem(TAB_Y_KEY, String(Math.round(parseFloat(tab.style.top)))); } catch {}
      }
    };
    window.addEventListener("mousemove", onMove, true);
    window.addEventListener("mouseup", onUp, true);
  });
  window.addEventListener("resize", () => {
    // 窗口变矮后把标签拉回页面内
    if (tab.style.top) tab.style.top = tabClamp(parseFloat(tab.style.top), 22) + "px";
  });
  tab.addEventListener("click", () => {
    if (tabDragged) {
      tabDragged = false;
      return;
    }
    tab.hidden = true;
    panel.hidden = false;
    fireState("open"); // 生命周期回调：展开
    // 最小化期间渲染的内容当时因 display:none 跳过了可见性校验，展开后补查一次
    for (const d of stepsEl.querySelectorAll(".step.md")) verifyVisible(d, "recheck");
    inputEl.focus();
  });
  $(".collapse").addEventListener("click", () => {
    panel.hidden = true;
    tab.hidden = false;
    fireState("minimize"); // 生命周期回调：缩小
  });
  // 扩展版：工具栏图标点击 toggle 侧栏（展开↔收起为顶部标签）；页面版标签即唯一切换入口
  if (isExt) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type === "toggle-panel") {
        const show = panel.hidden;
        panel.hidden = !show;
        tab.hidden = show;
        fireState(show ? "open" : "minimize");
        if (show) inputEl.focus();
      }
    });
  }

  // MCP 标签页心跳（0.9.12）：向 relay 注册本页 tabKey/url/title，供 MCP browser_list_tabs/attach 使用。
  // 0.10.13：ready 帧随 SSE 通道删除，改为挂载时探测一次——relay 对未开启 MCP 回 204（面板据空响应体
  // 识别后永久停报，稳态零请求）；开启则回 200，开 30s 心跳续命（relay 侧 60s TTL）
  let mcpAnnounceDead = false;
  let announceStarted = false;
  let lastAnnounceAt = 0; // 最近一次心跳时刻：唤醒对账据此免发——聚焦/回前台不额外加请求（0.9.46）
  async function announceBoot() {
    const d = await announceTab();
    if (d?.ok !== true) {
      mcpAnnounceDead = true; // MCP 未开启（204 空响应体）：永久停报
      return;
    }
    announceStarted = true;
    setInterval(announceTab, 30_000); // relay 侧 60s TTL 靠心跳续命
  }
  async function announceTab() {
    if (mcpAnnounceDead) return null;
    lastAnnounceAt = Date.now();
    try {
      return await api("/tabs/announce", {
        method: "POST",
        body: JSON.stringify({
          tabKey,
          url: location.href,
          title: String(document.title ?? "").slice(0, 120),
        }),
      });
    } catch (e) {
      if (/MCP 模式未开启|HTTP 404/.test(String(e?.message ?? e))) mcpAnnounceDead = true;
      return null;
    }
  }

  // 页面刷新后恢复任务监听；relay 重启清空任务记录时，凭 sessionId 自动重挂 DSH 会话（对话本体在 DSH 侧仍在）
  // 认领（0.8.24）：dshAiTask 丢失（浏览器崩溃恢复、sessionStorage 被清、面板异常重载）下面板变空，
  // 而 relay 里本标签页（tabKey 随 sessionStorage 存活）的任务可能仍在跑——按 tabKey 向 relay 认领，
  // 认领到即按真实状态恢复跟随，避免用户直接发消息撞「该标签页已有进行中的任务」409
  async function claimTabTask() {
    try {
      const cfgC = await readCfg();
      const mode = normModeId(cfgC.adapterId || "native");
      if (isChatAdapterId(mode)) return;
      const t = await api(`/task/by-tab?tabKey=${encodeURIComponent(tabKey)}`, { relayMode: mode });
      if (!t?.taskId) return;
      setStatus("发现本页进行中的任务，正在恢复跟随…");
      await loadSession({ taskId: t.taskId, sessionId: t.sessionId, adapterId: mode });
    } catch {
      /* 无可认领任务或查询失败：保持空闲 */
    }
  }
  const savedTask = Number(sessionStorage.getItem("dshAiTask")) || 0;
  // 页面刷新后恢复后台会话跟踪（切走时仍在执行的会话）
  try {
    for (const sid of JSON.parse(sessionStorage.getItem(BG_KEY) || "[]"))
      if (sid) bgSess.set(sid, { q: false, a: false, told: false });
  } catch {}
  saveBg();
  // 插件清单加载完成后再触发 ready；启动期 relay 专属请求仅在原生模式且 relay 已配置时发起
  // （适配器模式/方式4 不依赖 relay；原生未配置时不发任何 relay 请求）
  void (async () => {
    await loadPluginManifest();
    const cfg = await readCfg();
    const sessEntriesNow = new Map(loadSessionList().map((s) => [s.sessionId, s]));
    // 聊天适配器会话在本地页面内存中运行，刷新后不可能继续执行：清理后台跟踪残留并刷新圆点/列表
    let bgChanged = false;
    for (const sid of [...bgSess.keys()]) {
      const ent = sessEntriesNow.get(sid);
      const isAdapterBg = ent ? isChatAdapterId(normModeId(ent.adapterId || "native")) : /^ad-/.test(sid);
      if (isAdapterBg) {
        bgSess.delete(sid);
        bgChanged = true;
      }
    }
    if (bgChanged) saveBg();
    if (nativeRelayReady) startBgWatch();
    // 刷新恢复活跃适配器会话（本地记录自动恢复，可继续输入）
    let restoredAdapter = false;
    const activeAdapterSid = sessionStorage.getItem(ADAPTER_ACTIVE_KEY) || "";
    if (activeAdapterSid) {
      const ent = sessEntriesNow.get(activeAdapterSid);
      const savedChat = readAdapterChatStore()[activeAdapterSid];
      const adEntry =
        ent ||
        (savedChat
          ? { sessionId: activeAdapterSid, taskId: `adapter:${activeAdapterSid}`, adapterId: savedChat.adapterId }
          : null);
      const sess = adEntry ? restoreAdapterSession(adEntry) : null;
      if (sess) {
        activeTaskId = sess.taskId;
        activeSessionId = sess.sessionId;
        chatMode = true;
        bgSess.delete(sess.sessionId);
        restorePending(sess.sessionId);
        saveBg();
        const interrupted = !!sess.interrupted;
        if (interrupted) {
          sess.interrupted = false;
          sess.running = false;
          saveAdapterChat(sess);
        }
        replayEvents(sess.events);
        if (interrupted) addStep("页面刷新中断：上一回合已停止，会话记录已恢复，可直接继续输入", "warn");
        setStatus(interrupted ? "上一回合因刷新中断（可继续输入）" : "对话中（可继续输入）");
        setRunning(false);
        setDialogHook("off");
        restoredAdapter = true;
      } else {
        sessionStorage.removeItem(ADAPTER_ACTIVE_KEY);
      }
    }
    // 刷新恢复的任务按会话列表反查其所属模式（native / v48 等），确保请求发往对应 relay
    if (!restoredAdapter) {
      const savedEntry = savedTask ? loadSessionList().find((s) => s.taskId === savedTask) : null;
      const savedMode = normModeId(savedEntry?.adapterId || cfg.adapterId || "native");
      const savedTarget = savedTask ? await relayTargetForMode(savedMode, cfg) : null;
      if (savedTask && savedTarget?.ready) {
        activeTaskId = savedTask;
        setRunning(true);
        setDialogHook("on");
        setStatus("正在恢复任务监听…");
        pollLoop(savedTask);
      } else {
        const curMode = normModeId(cfg.adapterId || "native");
        setStatus(
          !isChatAdapterId(curMode) && !nativeRelayReady
            ? cfg.relayTarget?.hint || nativeConfigHint(cfg)
            : "空闲",
        );
      }
    }
    const setBtn = $(".settings");
    if (setBtn) setBtn.title = "设置（接入模式 / Relay 地址 / Token / 工作区 / 智能等级 / 自定义 prompt）";
    if (!isChatAdapterId(cfg.adapterId || "native") && nativeRelayReady) {
      if (!savedTask && !restoredAdapter) void claimTabTask(); // 异步认领不阻塞启动
      void announceBoot(); // MCP 标签页心跳：挂载时探测一次，开启才续 30s 心跳（未开启稳态零请求）
    }
    fireReady({
      version: PANEL_VERSION,
      panelBase: resolvePanelBase(),
      adapterId: cfg.adapterId,
      adapters: adapterManifest.map((a) => ({ id: a.id, label: a.label })),
      ready: true,
      ...(pluginLoadError && !isExt ? { pluginError: pluginLoadError } : {}),
    });
  })();
  // 登记簿拉取已移到抽屉打开时（0.9.9）：启动链只剩 by-tab 认领，整页导航不再每次多打两个 registry 请求
  // 可见性联动：保留 3s 防抖对账——仅 pollLoop 已死（被接管/结束无存活循环）时才重入 pollLoop
  let wakeAt = 0;
  // 唤醒对账（0.9.45）：熄屏/睡眠期间网络断开，醒来后标签页往往仍是可见态——visibilitychange 不触发，
  // 只有 focus/online 事件；此前无人重拉会话，长轮询循环已被断连降级杀掉后面板就「回来不动了」。
  // 三个信号（回前台/窗口聚焦/网络恢复）统一走这里：补 MCP 心跳、认领本页任务（MCP attach 跟随，
  // 原 task-offer 推送通道已删）、循环已死则凭断点重入 pollLoop 增量续接（404 由 reconSid 管线静默转
  // history 重挂），会话即恢复
  function wakeReconcile() {
    if (!nativeRelayReady) return; // 原生 relay 未配置：不做任何认领/心跳/续接对账
    if (activeAdapterSession()) return; // 适配器会话不依赖 relay，不做认领/心跳对账
    if (relayRetryBlocked) return; // 已显示「失败请重试」遮罩：等待用户点击，不自动重连
    // 补 MCP 心跳仅在陈旧时（>45s 未报，= 心跳 interval 被睡眠冻结、relay 60s TTL 已险）：日常聚焦零额外请求
    if (announceStarted && Date.now() - lastAnnounceAt > 45_000) announceTab();
    if (Date.now() - wakeAt < 3000) return;
    wakeAt = Date.now();
    // MCP browser_attach 建的轻量任务：本页空闲才认领跟随（原 task-offer 通道已随 SSE 删除，
    // 回前台认领是零稳态成本的替代——/task/by-tab 一条请求，无任务即空闲返回）
    if (!sessionStorage.getItem("dshAiTask")) void claimTabTask();
    // 「循环已死」判定（0.9.42 修正）：以 liveLoopTask 真实存活标记为准（SSE 等待者判据已随通道删除）
    const t = Number(sessionStorage.getItem("dshAiTask")) || 0;
    if (t && t !== liveLoopTask && activeTaskId === t) {
      // 轻量对账（0.9.44）：空闲期回前台不再 loadSession 全量拉 history，改重入标准 pollLoop——
      // 重入按 after=lastSeq 纯增量续传：无新事件则由状态快照带回 done 后照「done 即停拍」归零；
      // DSH web 侧续聊有新事件直接增量渲染；web 侧回合还在跑则循环持续接管（browser 命令照常
      // 回本面板执行，这是 history 回放接不住的）。404（任务被懒清理）由 reconSid 管线静默转
      // history 重挂。3s 防抖保留；sessionId 反查仅剩 404 重挂时才用得上
      const sid =
        activeSessionId || (loadSessionList().find((x) => x.taskId === t) || {}).sessionId || "";
      if (sid) void pollLoop(t, lastSeqByTask.get(t) || 0, sid);
    }
  }
  // 刷新/关闭页面时仍在运行的适配器会话：记录会话 id，下次打开恢复时提示上一回合被中断
  window.addEventListener("pagehide", () => {
    const ids = [...adapterSessions.values()].filter((s) => s.running).map((s) => s.sessionId);
    if (!ids.length) return;
    try {
      sessionStorage.setItem(ADAPTER_UNLOAD_KEY, JSON.stringify(ids));
    } catch {}
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return; // 后台无需动作：挂起 poll 由服务端保持，回前台对账自愈
    wakeReconcile();
  });
  window.addEventListener("focus", wakeReconcile); // 睡眠/熄屏醒来标签页仍可见时不触发 visibilitychange，靠焦点回归兜底
  window.addEventListener("online", wakeReconcile); // 网络恢复（如 Wi-Fi 重连）先于用户操作自愈，不等点击
} // mountPanel
