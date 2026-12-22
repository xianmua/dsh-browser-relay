// 原生模式配置文件（可选）：构建时原样复制到 panel/plugins/native/config.js，
// 面板启动时按固定路径加载。
// 锁定规则：本文件（以及页面 script data-* / mountPanel(init)）配置了哪一项，
// 设置面板里对应项即只读且以该配置值为准；未配置的项仍可由用户修改（优先级：配置值 > 本机覆盖 > 内置默认值）。
// 可配置项：baseURL（Relay 地址）、token（Relay Token）、workspace（工作区）、aiLevel（智能等级）、adapterId（relay模式）。
// 含 token 时勿提交到 git（plugins/native/ 已加入 .gitignore）。
export default {
  id: "native",
  baseURL: "http://127.0.0.1:9916",
  token: "",
  // workspace: "/绝对路径/到/工作区",
  // aiLevel: "dsh",
  // customPrompt: "",
  // adapterId: "native",
  
};
