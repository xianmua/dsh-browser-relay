// 原生模式配置文件（可选）：构建时原样复制到 panel/plugins/native/config.js，
// 面板启动时按固定路径加载，作为原生模式的初始默认配置（设置面板里仍可手动修改并覆盖）。
// 优先级：设置面板本机覆盖 > script data-* 挂载参数 > 本文件 > 内置默认值。
// 含 token 时勿提交到 git（plugins/native/ 已加入 .gitignore）。
export default {
  baseURL: "http://127.0.0.1:9916",
  token: "",
  // workspace: "/绝对路径/到/工作区",
  // aiLevel: "dsh",
  // customPrompt: "",
  // showFx: false,
  // adapterId: "native",
};
