// 页面版入口（esbuild --define:IS_EXT=false --global-name=DshAssistant → panel/dsh-assistant.min.js）
// dialog-hook 先于业务代码执行，尽早接管原生弹窗
import "../../extension/content/dialog-hook.js";
import { mountPanel, onReady, onOpen, onMinimize } from "./loader.js";
export { mountPanel, onReady, onOpen, onMinimize };

// <script src="…/dsh-assistant.min.js" data-token="…" data-base-url="…" data-workspace="…" data-prompt="…" data-ai-level="…" data-transport="…"> 属性自动挂载
// 面板脚本所在目录始终记录为 PANEL_BASE：渲染核心 / 插件清单 / 适配器都按它解析，与 relay 地址解耦（方式4 自托管不需要 relay）
const tag = document.currentScript;
const panelBase = (() => {
  try {
    return tag?.src ? new URL("./", tag.src).href : "";
  } catch {
    return "";
  }
})();
if (tag) {
  const init = {};
  if (panelBase) init.panelBase = panelBase;
  if (tag.dataset.token) init.apiKey = tag.dataset.token;
  if (tag.dataset.baseUrl) init.baseURL = tag.dataset.baseUrl;
  if (tag.dataset.workspace) init.workspace = tag.dataset.workspace;
  if (tag.dataset.prompt) init.customPrompt = tag.dataset.prompt;
  // data-transport：默认纯轮询（不发任何 SSE 请求）；仅 "sse"/"auto" 启用实时通道探测（loader readCfg 归一化）
  if (tag.dataset.transport) init.transport = tag.dataset.transport;
  // 智能等级：none/page/site/dsh/all（也接受 L1-L5 或旧档位名 browser/browserFx/read，大小写随意）
  const scope = (tag.dataset.aiLevel || "").trim().toLowerCase();
  const scopeVal =
    { l1: "none", l2: "page", l3: "site", l4: "dsh", l5: "all", browser: "page", browserfx: "page", read: "page" }[scope] ?? scope;
  // 页面版封顶 L4：all 钳到 dsh
  const clampedVal = scopeVal === "all" ? "dsh" : scopeVal;
  if (["none", "page", "site", "dsh", "all"].includes(clampedVal)) init.aiLevel = clampedVal;
  mountPanel(init);
}
