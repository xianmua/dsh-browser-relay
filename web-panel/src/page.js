// 页面版入口（esbuild --define:IS_EXT=false --global-name=DshAssistant → panel/dsh-assistant.min.js）
// dialog-hook 先于业务代码执行，尽早接管原生弹窗
import "../../extension/content/dialog-hook.js";
import { mountPanel, onReady, onOpen, onMinimize } from "./loader.js";
export { mountPanel, onReady, onOpen, onMinimize };

// 方式4 接入：
//   1) 全局配置 window.DSH_PANEL_CONFIG = { adapterId, relaySettings, baseURL, token/apiKey, workspace, customPrompt, aiLevel, transport }
//   2) <script src="…/dsh-assistant.min.js" data-token="…" data-base-url="…" data-workspace="…" data-prompt="…" data-ai-level="…" data-relay-mode="…" data-transport="…">
// 两种方式配置了哪项，设置面板里对应项即只读；script 标签 data-* 覆盖全局配置
// 面板脚本所在目录始终记录为 PANEL_BASE：渲染核心 / 插件清单 / 适配器都按它解析，与 relay 地址解耦（方式4 自托管不需要 relay）
const tag = document.currentScript;
const panelBase = (() => {
  try {
    return tag?.src ? new URL("./", tag.src).href : "";
  } catch {
    return "";
  }
})();
const rawGlobalCfg = globalThis.DSH_PANEL_CONFIG;
const globalCfg = rawGlobalCfg && typeof rawGlobalCfg === "object" && !Array.isArray(rawGlobalCfg) ? rawGlobalCfg : {};
const pickStr = (v) => (typeof v === "string" ? v.trim() : "");
const normalizeScope = (raw) => {
  // 智能等级：dshonly/none/page/site/dsh/all（也接受 L0-L5 或旧档位名 browser/browserFx/read，大小写随意）
  const scope = pickStr(raw).toLowerCase();
  const val = { l0: "dshonly", l1: "none", l2: "page", l3: "site", l4: "dsh", l5: "all", browser: "page", browserfx: "page", read: "page" }[scope] ?? scope;
  const clamped = val === "all" ? "dsh" : val; // 页面版封顶 L4：all 钳到 dsh
  return ["dshonly", "none", "page", "site", "dsh", "all"].includes(clamped) ? clamped : "";
};
if (tag) {
  const init = {};
  if (panelBase) init.panelBase = panelBase;
  // 全局配置先作为默认值；下方 data-* 显式覆盖
  const gToken = pickStr(globalCfg.token) || pickStr(globalCfg.apiKey);
  if (gToken) init.apiKey = gToken;
  if (pickStr(globalCfg.baseURL)) init.baseURL = pickStr(globalCfg.baseURL);
  if (typeof globalCfg.workspace === "string" && globalCfg.workspace) init.workspace = globalCfg.workspace;
  if (typeof globalCfg.customPrompt === "string" && globalCfg.customPrompt) init.customPrompt = globalCfg.customPrompt;
  if (pickStr(globalCfg.adapterId)) init.adapterId = pickStr(globalCfg.adapterId);
  if (normalizeScope(globalCfg.aiLevel)) init.aiLevel = normalizeScope(globalCfg.aiLevel);
  if (pickStr(globalCfg.transport)) init.transport = pickStr(globalCfg.transport);
  if (globalCfg.relaySettings && typeof globalCfg.relaySettings === "object" && !Array.isArray(globalCfg.relaySettings))
    init.relaySettings = { ...globalCfg.relaySettings };
  if (tag.dataset.token) init.apiKey = tag.dataset.token;
  if (tag.dataset.baseUrl) init.baseURL = tag.dataset.baseUrl;
  if (tag.dataset.workspace) init.workspace = tag.dataset.workspace;
  if (tag.dataset.prompt) init.customPrompt = tag.dataset.prompt;
  if (tag.dataset.relayMode) init.adapterId = tag.dataset.relayMode.trim();
  // data-relay-settings：relay/适配器参数 JSON（如 {"endpoint":"…","apiKey":"…"}）；与全局配置同名键时以本属性为准
  if (tag.dataset.relaySettings) {
    try {
      const parsed = JSON.parse(tag.dataset.relaySettings);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
        init.relaySettings = { ...(init.relaySettings || {}), ...parsed };
      else console.warn("[dsh-assistant] data-relay-settings 需为 JSON 对象");
    } catch (e) {
      console.warn("[dsh-assistant] data-relay-settings JSON 解析失败：", e);
    }
  }
  // data-transport：默认纯轮询（不发任何 SSE 请求）；仅 "sse"/"auto" 启用实时通道探测（loader readCfg 归一化）
  if (tag.dataset.transport) init.transport = tag.dataset.transport;
  if (normalizeScope(tag.dataset.aiLevel)) init.aiLevel = normalizeScope(tag.dataset.aiLevel);
  mountPanel(init);
}
