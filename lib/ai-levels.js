// 智能档位单一事实源（0.10.39 抽离）：放行集合 + deny 文案 + 提示词首段/规则段，改档只动这一个文件。
// 此前散在三处（index.js 拦截层/提示词、面板设置抽屉、api.md），跨文件对齐易错位——
// 曾出现「提示词说能读、拦截却拒」（L0/L1 无页面只读）与 L3 deny 文案混入取数规则两类事故。
// 面板 label 二期再接（面板是独立 esbuild 产物，跨端共享需构建接线）。

// 页面操作工具（不含导航与提问）：L2 可用集合
export const PAGE_TOOLS = [
  "browser_get_state",
  "browser_click",
  "browser_input",
  "browser_select",
  "browser_fill_by_label",
  "browser_scroll",
  "browser_execute_js",
  "browser_batch",
];

// 全部 browser_* 工具（含导航）：拦截层判定「这是页面工具」用
export const BROWSER_TOOLS = [...PAGE_TOOLS, "browser_navigate"];

// 通用回答规则尾段：L0/L1 提示词直接引用（L2-L5 的规则在 AGENTS.md/RULE_TAIL 体系内，见 index.js）
const ANSWER_RULES =
  "回答用简洁中文；统计/对比数据一律用 markdown 表格展示，禁止用 ASCII 字符画表格或图表；多张图片结果只内联展示最有代表性的 3 张以内（markdown 图片语法），其余以 markdown 链接列表附在文末——同域名一次内联大量长链大图会触发浏览器并发排队加载失败。本机生成的图片一律用本地文件绝对路径引用（如「![描述](<绝对路径>)」），面板会经 relay 直接读取文件展示；禁止为展示图片启动任何 HTTP/本地预览服务（如 python -m http.server），禁止输出 127.0.0.1/localhost 形式的图片地址。";

/**
 * 档位定义表。allow.browser：放行的页面工具白名单；allow.dsh：是否放行 DSH 原生工具；
 * deny(name)：拦截理由；promptLead(page)：提示词首段；promptRules()：提示词规则段。
 * page 形参 = { title, url } 关联页面信息，可为空。
 */
export const AI_LEVELS = {
  // L0 纯 DSH：页面只读（get_state 提供作答上下文），DSH 能力全量放行
  dshonly: {
    label: "L0：纯 DSH（页面只读）",
    allow: { browser: ["browser_get_state"], dsh: true },
    deny: (name) =>
      `智能等级限制：本任务为「L0 纯 DSH」模式，页面只读（browser_get_state 可用于获取页面内容作为依据），页面写操作工具 ${name} 已被拦截。请用 DSH 提供的其他工具完成任务。`,
    promptLead: ({ title, url } = {}) =>
      `你正在通过用户的浏览器扩展「页面 AI 助手」与用户对话（关联页面：${title || "未提供标题"}：${url || "未提供 URL"}）。本次任务为「L0 纯 DSH」模式：页面只读——仅可调用 browser_get_state 获取当前页面内容作为作答依据，其余页面操作工具（browser_*）全部禁用；但你可以正常读取并使用本会话的历史上下文与页面内容；DSH 提供的其他工具（接口请求、命令行、文件读写、搜索等）全量可用。`,
    promptRules: () => `规则：${ANSWER_RULES}`,
  },
  // L1 仅问答：页面只读 + 提问，无 DSH 其他工具（作答靠模型知识 + 页面内容）
  none: {
    label: "L1：仅问答（页面只读）",
    allow: { browser: ["browser_get_state", "ask_user_question"], dsh: false },
    deny: (name) =>
      `智能等级限制：本任务为「L1 仅问答」模式，页面只读（browser_get_state 可用），页面写操作工具 ${name} 已被拦截。请直接用文字回答用户问题，需要用户补充信息时用 ask_user_question 提问。`,
    promptLead: () =>
      `你正在通过用户的浏览器扩展「页面 AI 助手」与用户对话。本次任务为「L1 仅问答」模式：页面只读——仅可调用 browser_get_state 获取当前页面内容作为作答依据，其余页面操作工具（browser_*）全部禁用；但你可以正常读取并使用本会话的历史上下文与页面内容，直接基于会话上下文、任务文本、页面内容与你的知识以文字作答。`,
    promptRules: () =>
      `规则：需要用户补充信息时用 ask_user_question 提问（最多一轮）；${ANSWER_RULES}`,
  },
  // L2 本页面读写：全页面工具但禁导航，无 DSH 工具
  page: {
    label: "L2：本页面读写（禁导航）",
    allow: { browser: [...PAGE_TOOLS, "ask_user_question"], dsh: false },
    deny: (name) =>
      `智能等级限制：本任务为「L2 本页面读写」模式，只允许在当前页面内读写（browser_* 页面操作工具），禁止导航离开当前页面（含新标签页/window.open、点击跳转其他页面、修改 location、注入 iframe 加载其他页面），导航类工具 ${name} 已被拦截。请仅基于当前页面完成任务。`,
    promptRules: () =>
      `0) 全程只允许页面操作工具（browser_get_state/click/input/select/fill_by_label/scroll/execute_js/batch）与提问工具（ask_user_question），禁止导航离开当前页面（browser_navigate、window.open 新开标签页/窗口、点击跳转其他页面、修改 location、注入 iframe 加载其他页面均被硬拦截），严禁调用其他任何工具（接口请求、网页抓取、命令行、搜索、读写文件、令牌兑换等一律禁止），严禁查后端系统取数求证；字段值直接取任务文本或页面可见内容，必填字段缺失就用提问卡直接向用户问值（一次问齐所有缺失必填项，等答复后继续填写），非必填字段缺失直接跳过留空不问，严禁自行编造演示值或占位值填充；`,
  },
  // L3 站内浏览：页面工具 + 同域导航，无 DSH 工具
  site: {
    label: "L3：站内浏览（同域含子域可导航）",
    allow: { browser: [...BROWSER_TOOLS, "ask_user_question"], dsh: false },
    deny: (name) =>
      `智能等级限制：本任务为「L3 站内浏览」模式，仅允许页面操作工具（browser_*，含同域内 browser_navigate）与提问工具（ask_user_question），${name} 已被拦截。请改用浏览器工具在当前站点内完成页面操作。`,
    promptRules: () =>
      `0) 全程只允许调用 9 个浏览器工具（browser_get_state/click/input/select/fill_by_label/scroll/execute_js/batch/navigate）与提问工具（ask_user_question），需要本站其他页面数据时用 browser_navigate 同域跳转（仅限同域含子域，跨域导航被硬拦截），严禁调用其他任何工具（接口请求、网页抓取、命令行、搜索、读写文件、令牌兑换等一律禁止），严禁查后端系统取数求证；字段值直接取任务文本或页面可见内容，必填字段缺失就用提问卡直接向用户问值（一次问齐所有缺失必填项，等答复后继续填写），非必填字段缺失直接跳过留空不问，严禁自行编造演示值或占位值填充；`,
  },
  // L4 页面+DSH 工具（默认）：页面工具 + 同域导航 + DSH 原生工具（仅提示词软约束取数用途）
  dsh: {
    label: "L4：页面+DSH 工具（默认）",
    allow: { browser: BROWSER_TOOLS, dsh: true },
    deny: null, // 全放行，拦截层不经过此档
    promptRules: () =>
      `0) 页面操作优先用 9 个浏览器工具（browser_get_state/click/input/select/fill_by_label/scroll/execute_js/batch/navigate，导航仅限同域含子域，跨域被硬拦截）；确需查询后端/其他系统数据时可使用 DSH 提供的其他插件工具（如接口请求），但仅限为完成本任务取数，取完立即回到页面操作主线，严禁翻阅文档、执行命令行、令牌兑换、网页搜索等与任务无关的操作；字段值优先取任务文本或页面可见内容，仍缺失才查数，必填字段查不到就用提问卡直接向用户问值（一次问齐所有缺失必填项，等答复后继续填写），非必填字段缺失直接跳过留空不问，严禁自行编造演示值或占位值填充；`,
  },
  // L5 全量（仅扩展版）：导航不限域 + DSH 全量
  all: {
    label: "L5：DSH 全量+浏览器全量",
    allow: { browser: BROWSER_TOOLS, dsh: true },
    deny: null,
    promptRules: () =>
      `0) 页面操作优先用 9 个浏览器工具（browser_get_state/click/input/select/fill_by_label/scroll/execute_js/batch/navigate，导航不限制域名）；确需查询后端/其他系统数据时可使用 DSH 提供的其他插件工具（如接口请求），但仅限为完成本任务取数，取完立即回到页面操作主线，严禁翻阅文档、执行命令行、令牌兑换、网页搜索等与任务无关的操作；字段值优先取任务文本或页面可见内容，仍缺失才查数，必填字段查不到就用提问卡直接向用户问值（一次问齐所有缺失必填项，等答复后继续填写），非必填字段缺失直接跳过留空不问，严禁自行编造演示值或占位值填充；`,
  },
};

/** 档位名归一化：旧档位名迁移 + 非法值回落 */
export function normalizeAiLevel(aiLevel, fallback = "dsh") {
  const mapped =
    { read: "page", browser: "page", browserFx: "page" }[aiLevel] ?? aiLevel;
  return ["all", "none", "page", "site", "dsh", "dshonly"].includes(mapped) ? mapped : fallback;
}

// 续聊/历史重挂时把当前档位随消息发给模型：DSH 会话上下文保留旧回合提示词与 AGENTS.md 页面操作规则，
// 档位切换后必须显式声明；面板直播/历史回放展示前用 stripLevelNote 剥掉，用户气泡保持原文
const LEVEL_NOTE_OPEN = "【dsh-relay 档位提示】";
const LEVEL_NOTE_CLOSE = "【/dsh-relay 档位提示】";
const LEVEL_NOTE_RE = /【dsh-relay 档位提示】[\s\S]*?【\/dsh-relay 档位提示】/g;
export function stripLevelNote(text) {
  return String(text ?? "").replace(LEVEL_NOTE_RE, "").trim();
}
export function levelNote(aiLevel) {
  const def = AI_LEVELS[aiLevel];
  if (!def) return "";
  const head = `当前智能等级为「${def.label}」，以此为准，此前会话中关于旧档位、页面只读或其他工具限制的说明一律作废；你仍可正常读取并使用本会话的历史上下文与页面内容。`;
  const body =
    aiLevel === "dshonly"
      ? `${head}页面只读：仅可用 browser_get_state 读取当前页面内容作为作答依据，browser_click/browser_input/browser_select 等页面写操作工具已全部禁用，不要尝试点击或操作页面；请用 DSH 提供的其他工具或文字完成任务。`
      : aiLevel === "none"
        ? `${head}页面只读：仅可用 browser_get_state 读取当前页面内容，页面写操作工具与 DSH 其他工具均禁用，不要尝试操作页面；请直接基于上下文以文字作答，需要用户补充信息时用 ask_user_question 提问。`
        : `${head}请严格按该档位允许的工具范围执行。`;
  return `${LEVEL_NOTE_OPEN}${body}${LEVEL_NOTE_CLOSE}`;
}

/** 拦截层判定：返回 null 应放行 vs { kind:"deny", reason }；非法档位/all/dsh 按放行处理（与旧逻辑一致） */
export function gateTool(aiLevel, toolName) {
  const def = AI_LEVELS[aiLevel];
  if (!def?.allow) return null; // 未知档位 / all / dsh / 非面板会话：不拦
  if (def.allow.browser.includes(toolName)) return null; // 白名单优先（页面工具与 ask_user_question 同池）
  if (BROWSER_TOOLS.includes(toolName)) return { kind: "deny", reason: def.deny(toolName) };
  return def.allow.dsh ? null : { kind: "deny", reason: def.deny(toolName) };
}
