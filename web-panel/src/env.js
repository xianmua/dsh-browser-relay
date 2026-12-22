// 运行环境适配层：单一源码同时服务扩展版与页面版（esbuild --define:IS_EXT 折叠 import 分支）
// isExt 运行时探测：扩展 content script 中 chrome.runtime.id 存在；页面上下文 chrome.runtime 为 undefined

export const isExt = typeof chrome !== "undefined" && !!chrome.runtime?.id;

// 当前站点标识：按 origin 分桶，防同一浏览器不同域名业务系统（如 RM/IPM）串用配置
export function siteOrigin() {
  try {
    return location.origin || "";
  } catch {
    return "";
  }
}

// 配置覆盖读取：扩展用 chrome.storage（baseURLOverride/tokenOverride 与 options 设置页共用同一组 key，
// customPrompt/aiLevel 直接存值）；页面版用 localStorage 本机覆盖（同一组 key），无覆盖时回落 script 标签配置
const PAGE_CFG_KEY = "dsh-assistant-page-cfg";
const EXT_SITE_PREFIX = "siteCfg:"; // 扩展版站点覆盖：chrome.storage.local[`siteCfg:<origin>`] = { ...字段 }
const EXT_GLOBAL_KEYS = [
  "baseURLOverride",
  "tokenOverride",
  "customPrompt",
  "aiLevel",
  "workspace",
  "adapterId",
  "relaySettings",
];
const normAdapterSettings = (v) =>
  v && typeof v === "object" && !Array.isArray(v) ? v : {};
function normOverrides(o) {
  return {
    baseURL: String(o.baseURLOverride ?? "").trim(),
    token: String(o.tokenOverride ?? "").trim(),
    customPrompt: o.customPrompt || "",
    aiLevel: o.aiLevel || "",
    workspace: o.workspace || "",
    adapterId: String(o.adapterId ?? "").trim(),
    relaySettings: normAdapterSettings(o.relaySettings),
  };
}
function pageOverrides() {
  try {
    return normOverrides(JSON.parse(localStorage.getItem(PAGE_CFG_KEY) || "{}"));
  } catch {
    return normOverrides({});
  }
}
export async function cfgOverrides() {
  if (isExt) {
    const siteKey = siteOrigin() ? `${EXT_SITE_PREFIX}${siteOrigin()}` : "";
    const raw = await chrome.storage.local.get([...EXT_GLOBAL_KEYS, ...(siteKey ? [siteKey] : [])]);
    const g = normOverrides(raw);
    const siteRaw =
      siteKey && raw[siteKey] && typeof raw[siteKey] === "object" && !Array.isArray(raw[siteKey])
        ? raw[siteKey]
        : {};
    const hasSite = (k) => Object.prototype.hasOwnProperty.call(siteRaw, k);
    const s = normOverrides(siteRaw);
    // 站点覆盖优先，空/未设置回落全局默认（options 页写入的旧全局 key 作为全局默认继续生效）
    return {
      baseURL: s.baseURL || g.baseURL,
      token: s.token || g.token,
      customPrompt: s.customPrompt || g.customPrompt,
      aiLevel: s.aiLevel || g.aiLevel,
      workspace: s.workspace || g.workspace,
      adapterId: s.adapterId || g.adapterId,
      relaySettings: hasSite("relaySettings") ? s.relaySettings : g.relaySettings,
    };
  }
  return pageOverrides();
}

// 配置覆盖写入（设置弹层保存）：扩展写当前站点 key（留空删除该字段回落全局默认）；页面版写 localStorage 本机覆盖
// 仅提交传入的字段（未传入/undefined 的字段保持原覆盖不动，用于前端 JS 已配置的只读项）
export async function cfgSave({
  baseURL,
  token,
  aiLevel,
  customPrompt,
  workspace,
  adapterId,
  relaySettings,
}) {
  if (!isExt) {
    let put = {};
    try {
      put = JSON.parse(localStorage.getItem(PAGE_CFG_KEY) || "{}") || {};
    } catch {
      put = {};
    }
    if (!put || typeof put !== "object" || Array.isArray(put)) put = {};
    const setStr = (k, v) => {
      if (v) put[k] = v;
      else delete put[k];
    };
    if (baseURL !== undefined) setStr("baseURLOverride", baseURL);
    if (token !== undefined) setStr("tokenOverride", token);
    if (aiLevel !== undefined) setStr("aiLevel", aiLevel);
    if (customPrompt !== undefined) setStr("customPrompt", customPrompt);
    if (workspace !== undefined) setStr("workspace", workspace);
    if (adapterId !== undefined) setStr("adapterId", adapterId);
    if (relaySettings !== undefined) put.relaySettings = normAdapterSettings(relaySettings);
    try {
      localStorage.setItem(PAGE_CFG_KEY, JSON.stringify(put));
    } catch {
      /* 隐私模式等存储不可用时静默：设置不持久，本次会话仍可用 script 配置 */
    }
    return;
  }
  const origin = siteOrigin();
  if (!origin) {
    // 极端无 origin 上下文：退回旧全局 key 行为
    const put = {};
    if (baseURL) put.baseURLOverride = baseURL;
    if (token) put.tokenOverride = token;
    if (aiLevel) put.aiLevel = aiLevel;
    if (customPrompt) put.customPrompt = customPrompt;
    if (workspace) put.workspace = workspace;
    if (adapterId) put.adapterId = adapterId;
    if (relaySettings !== undefined) put.relaySettings = normAdapterSettings(relaySettings);
    await chrome.storage.local.set(put);
    return;
  }
  const siteKey = `${EXT_SITE_PREFIX}${origin}`;
  const cur = (await chrome.storage.local.get(siteKey))[siteKey];
  const next = cur && typeof cur === "object" && !Array.isArray(cur) ? { ...cur } : {};
  const setStr = (k, v) => {
    if (v) next[k] = v;
    else delete next[k]; // 留空 = 移除该站点覆盖，回落全局默认/注入值
  };
  if (baseURL !== undefined) setStr("baseURLOverride", baseURL);
  if (token !== undefined) setStr("tokenOverride", token);
  if (aiLevel !== undefined) setStr("aiLevel", aiLevel);
  if (customPrompt !== undefined) setStr("customPrompt", customPrompt);
  if (workspace !== undefined) setStr("workspace", workspace);
  if (adapterId !== undefined) setStr("adapterId", adapterId);
  if (relaySettings !== undefined) next.relaySettings = normAdapterSettings(relaySettings);
  await chrome.storage.local.set({ [siteKey]: next });
}

// 清除配置覆盖：扩展仅清除当前站点覆盖（全局默认不动）；页面版清除本机覆盖
export async function cfgClear() {
  if (!isExt) {
    try {
      localStorage.removeItem(PAGE_CFG_KEY);
    } catch {
      /* 同 cfgSave */
    }
    return;
  }
  const origin = siteOrigin();
  if (origin) {
    await chrome.storage.local.remove(`${EXT_SITE_PREFIX}${origin}`);
    return;
  }
  await chrome.storage.local.remove(EXT_GLOBAL_KEYS);
}
