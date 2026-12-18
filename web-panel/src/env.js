// 运行环境适配层：单一源码同时服务扩展版与页面版（esbuild --define:IS_EXT 折叠 import 分支）
// isExt 运行时探测：扩展 content script 中 chrome.runtime.id 存在；页面上下文 chrome.runtime 为 undefined

export const isExt = typeof chrome !== "undefined" && !!chrome.runtime?.id;

// 配置覆盖读取：扩展用 chrome.storage（baseURLOverride/tokenOverride 与 options 设置页共用同一组 key，
// customPrompt/aiLevel 直接存值）；页面版用 localStorage 本机覆盖（同一组 key），无覆盖时回落 script 标签配置
const PAGE_CFG_KEY = "dsh-assistant-page-cfg";
const normAdapterSettings = (v) =>
  v && typeof v === "object" && !Array.isArray(v) ? v : {};
function pageOverrides() {
  try {
    const o = JSON.parse(localStorage.getItem(PAGE_CFG_KEY) || "{}");
    return {
      baseURL: String(o.baseURLOverride ?? "").trim(),
      token: String(o.tokenOverride ?? "").trim(),
      customPrompt: o.customPrompt || "",
      aiLevel: o.aiLevel || "",
      showFx: o.showFx === true,
      workspace: o.workspace || "",
      adapterId: String(o.adapterId ?? "").trim(),
      adapterSettings: normAdapterSettings(o.adapterSettings),
    };
  } catch {
    return { baseURL: "", token: "", customPrompt: "", aiLevel: "", showFx: false, workspace: "", adapterId: "", adapterSettings: {} };
  }
}
export async function cfgOverrides() {
  if (isExt) {
    const st = await chrome.storage.local.get({
      baseURLOverride: "",
      tokenOverride: "",
      customPrompt: "",
      aiLevel: "",
      showFx: false,
      workspace: "",
      adapterId: "",
      adapterSettings: {},
    });
    return {
      baseURL: String(st.baseURLOverride ?? "").trim(),
      token: String(st.tokenOverride ?? "").trim(),
      customPrompt: st.customPrompt || "",
      aiLevel: st.aiLevel || "",
      showFx: st.showFx === true,
      workspace: st.workspace || "",
      adapterId: String(st.adapterId ?? "").trim(),
      adapterSettings: normAdapterSettings(st.adapterSettings),
    };
  }
  return pageOverrides();
}

// 配置覆盖写入（设置弹层保存）：扩展写 chrome.storage；页面版写 localStorage 本机覆盖
export async function cfgSave({ baseURL, token, aiLevel, customPrompt, showFx, workspace, adapterId, adapterSettings }) {
  const put = {};
  if (baseURL) put.baseURLOverride = baseURL;
  if (token) put.tokenOverride = token;
  if (aiLevel) put.aiLevel = aiLevel;
  if (customPrompt) put.customPrompt = customPrompt;
  put.showFx = showFx === true;
  if (workspace) put.workspace = workspace;
  if (adapterId) put.adapterId = adapterId;
  if (adapterSettings !== undefined) put.adapterSettings = normAdapterSettings(adapterSettings);
  if (!isExt) {
    try {
      localStorage.setItem(PAGE_CFG_KEY, JSON.stringify(put));
    } catch {
      /* 隐私模式等存储不可用时静默：设置不持久，本次会话仍可用 script 配置 */
    }
    return;
  }
  await chrome.storage.local.set(put);
}

// 清除全部配置覆盖，回落 zip 注入值 / mountPanel(init) / 默认值
export async function cfgClear() {
  if (!isExt) {
    try {
      localStorage.removeItem(PAGE_CFG_KEY);
    } catch {
      /* 同 cfgSave */
    }
    return;
  }
  await chrome.storage.local.remove([
    "baseURLOverride",
    "tokenOverride",
    "customPrompt",
    "aiLevel",
    "showFx",
    "workspace",
    "adapterId",
    "adapterSettings",
  ]);
}