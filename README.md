# dsh-browser-relay

<p>
  <img src="docs/panel.png" width="300" alt="页面 AI 助手悬浮窗面板">
  <img src="docs/dialog.png" width="300" alt="DSH 提问卡：ask_user_question 交互式提问">
</p>

DSH 与浏览器之间的通信桥（cordis 插件，零第三方依赖）。浏览器扩展面板提交的每个任务都经 relay 在 DSH 里创建**真实会话**（`~/.dsh/sessions`，dsh web UI 会话列表可见、可追问），由 DSH agent 接管执行；页面操作通过 relay 注册的 `browser_*` 工具桥接回扩展（命令入队 → 扩展长轮询取走 → PageController 执行 → 回传）。模型与网关沿用 DSH 自身配置，relay 不碰 LLM。鉴权统一 relay token，扩展 zip 下载时自动写入本机口令（零配置）。

## 用户安装（无需 git / 无需 node / 不碰任何源码目录）

前提：本机已安装并登录 DSH（`dsh` 命令可用）。

```bash
# ① 安装 relay（npm 包，包内自带挂载声明，add 时自动登记，无需手改任何配置）
dsh plugin --profile web add dsh-browser-relay

# ② 启动 DSH（relay 随之启动，并自动生成本机口令）
dsh web
```

```text
③ 浏览器打开安装向导：http://127.0.0.1:9916/
   · 下载 dsh-browser-extension.zip 并解压到任意固定目录（口令与端点已自动写入，加载即用，无需任何配置）
   · edge://extensions 开「开发人员模式」→「加载解压缩的扩展」→ 选解压目录
   · 点浏览器工具栏「页面 AI 助手」图标即可使用
```

向导页还有 Relay Token 展示（已随 zip 写入扩展，正常无需手动配置；重新生成口令后报 `invalid api key` 时重新下载 zip 覆盖即可）。

## 页面接入（免装扩展，自家业务系统推荐）

业务页面 header 里加一行即可挂载悬浮窗（token 在向导页复制）：

```html
<!-- 直连本机 relay -->
<script src="http://127.0.0.1:9916/dsh-assistant.min.js" data-token="向导页复制的口令"></script>

<!-- 经后端代理接入（推荐，业务用户零配置）：src 与 data-base-url 填代理前缀，
     代理需把该前缀的所有路由（不只 js 文件）整体转发到 relay -->
<script src="/your-proxy/dsh-assistant.min.js"
        data-base-url="/your-proxy"
        data-token="向导页复制的口令"
        data-workspace="D:\工作区"
        data-ai-level="L4"></script>
```

- 属性优先级：设置面板本机覆盖 > `data-*` 注入 > 默认值；`data-workspace` 可省（留空则会话不分组）；`data-ai-level` 可省（智能等级 L0-L5 或 dshonly/none/page/site/dsh/all，默认 L4）
- 智能等级不锁死：`data-ai-level` 仅作接入默认值，用户可在面板设置中自行选择 L0-L4（页面版不含 L5，仅扩展版提供）；改动即时保存本机覆盖，下个任务起生效
- `data-workspace` 支持传 JSON「路由 → 工作空间」映射，业务系统多模块各挂各的工作空间（发起任务那一刻按当前路由命中，SPA 路由切换后下次发送自动取新路由）：

```html
<!-- 注意：JSON 里 Windows 路径必须用正斜杠或双反斜杠（单反斜杠是非法 JSON 转义）；
     属性值建议用单引号包裹避免引号嵌套 -->
<script src="/your-proxy/dsh-assistant.min.js" data-base-url="/your-proxy"
        data-workspace='{
          "/behavior/planLedger/report": "D:/试验报告/计划台账",
          "/behavior/*": "D:/试验报告/行为模块",
          "/quality/*": "D:/试验报告/质量模块"
        }'></script>
```

  - 匹配规则：按「域名后第一个斜杠开始」的当前路由匹配（history 与 hash 路由模式写法完全一致，hash 自动剥 `#` 并截掉 query）；**精确匹配 > 最长 `/*` 前缀 > 回退**，不支持任意位置 `*`
  - 回退与兼容：值不是 JSON（纯路径字符串）或 JSON 解析失败（console.warn 提示）时按原单路径处理，老接入零影响；扩展设置页「工作区」输入框同样可粘贴 JSON 字符串
- 代理鉴权模式（token 不暴露给页面访客）见下方「方式三」小节，多人业务系统推荐
- 由 relay 托管面板脚本（IIFE 打包产物，仓库内 `panel/` 目录），连 `npm install` 都不用；relay 更新后刷新页面即拿到新版
- 也可省略 `data-token`，由页面 JS 调 `DshAssistant.mountPanel({ baseURL, apiKey, workspace })` 手动挂载
- 面板与扩展**单一源码**（`web-panel/src/`，经 env.js 适配层 + esbuild 双构建）；改码后 `npm run build` 一次产出 `panel/dsh-assistant.min.js` 与 `extension/content/loader.js`
- 页面 CSP 需放行 `script-src` 对应域名（内网系统一般未配 CSP，默认可用）
- 接入测试页：`web-panel/test.html`（脚本加载/自动挂载/鉴权对照/弹窗钩子/表单演示）

### 方式三 · 代理鉴权接入（多人业务系统推荐）

上面的接入片段把 token 写在页面 HTML 里，任何访客查看源码即可拿到。多人使用的业务系统应改用代理鉴权：接入片段**完全省略 `data-token`**，面板请求不带凭据，由后端代理/网关在转发时统一注入 `Authorization: Bearer <口令>`——口令只存在代理配置里，页面源码、DevTools 里都看不到。

> **注入口令 ≠ 免认证**：代理层必须先校验业务系统登录态再放行转发，否则任何知道代理地址的访客都能免登录使用 AI 接口（relay 口令只防「绕过代理直连」，防不住经代理的访问）。该模式防的是匿名滥用，所有登录用户共享同一把 relay 口令，不做用户级隔离。

```html
<script src="/your-proxy/dsh-assistant.min.js" data-base-url="/your-proxy"></script>
```

```nginx
location /your-proxy/ {
    auth_request /browser-relay-auth;    # ① 先校验业务登录态，未登录 401 拦下
    proxy_pass http://127.0.0.1:9916/;   # ② relay 实际地址（同机 127.0.0.1，跨机写内网 IP）
    proxy_set_header Authorization "Bearer <口令>";  # ③ 过门禁后才注入 relay 口令
    proxy_buffering off;                 # 事件流/长轮询不缓冲
}
location = /browser-relay-auth {
    internal;
    proxy_pass http://127.0.0.1:业务后端端口/whoami;  # 换成业务系统自己的登录校验接口
    proxy_pass_request_body off;
    proxy_set_header Content-Length "";
}
```

- 代理需把该前缀的**所有路由**（不只 js 文件，含 `/file` 图片路由）整体转发到 relay；业务后端转发同理——登录中间件先校验、通过后再补 Authorization 头转发
- 裸代理（不挂 `auth_request`/登录中间件）= 把 AI 接口无认证开放，务必挂门禁
- 向导页「方式三」卡片可一键生成接入片段与 Nginx 示例

## 连接远程 relay（浏览器在本机、DSH 在另一台机器）

扩展默认连本机 relay；通过扩展**设置页**可切换到局域网内任意机器的 relay（设置页地址留空恢复本机）。远程机器侧只需一次：

```yaml
# 远程机器 relay-patch.yml
- id: dsh-browser-relay
  config:
    host: 0.0.0.0        # 唯一必改项：允许局域网访问（默认 127.0.0.1 仅本机，旧版不识别此配置）
    # port: 9916         # 可省，默认 9916
    # token: xxx         # 可省，自动生成到远程 ~/.dsh/browser-relay-token
```

```bash
# 远程机器：装插件（0.4.11+ 才支持 host 配置）并启动
dsh plugin --profile web add git+<插件仓库地址>
dsh --profile web --patch ~/relay-patch.yml --no-open
# 启动日志出现「通信桥已启动 http://0.0.0.0:9916」即成功
```

**远程是 Linux 时**：patch 文件要先创建再启动（否则报 `failed to read overlay ... ENOENT`），一条命令写入：

```bash
cat > ~/relay-patch.yml <<'EOF'
- id: dsh-browser-relay
  config:
    host: 0.0.0.0
EOF
# 防火墙放行（有 ufw 时）
sudo ufw allow 9916/tcp
```

**远程是 Windows 时**（管理员 PowerShell 放行防火墙）：

```powershell
netsh advfirewall firewall add rule name="dsh-browser-relay" dir=in action=allow protocol=TCP localport=9916
```

**口令统一技巧**（免每次填 token）：把远程 `~/.dsh/browser-relay-token` 内容覆盖到本机同名文件 → 重启本机 `dsh web` → 重新下载扩展 zip 覆盖（口令下载时注入）。此后本机/远程共用一把口令，切换只动设置页地址。

注意：

- 任务会话与模型配置都在**远程** DSH 侧，完整轨迹看远程的 dsh web UI；本机面板只有状态与事件摘要
- `host: 0.0.0.0` 后 token 是唯一防线，仅限内网使用，勿做公网端口映射
- token 不一致的表现：任务一直转不出事件 / `invalid api key`——核对两边 token 文件内容
- 远程 relay 停了会连不上：设置页清空地址保存即切回本机
- 若远程机器开了 SSH，也可不开 0.0.0.0：本机 `ssh -N -L 9916:127.0.0.1:9916 用户名@远程IP` 隧道后照常连本机地址，更安全

## 验证

在任意业务页面点扩展图标，输入任务（如「读取页面标题并返回」）执行：

- 面板逐步显示进度并返回结果 ✅
- dsh web UI 会话列表出现以任务命名的会话（含完整对话与工具调用轨迹），可继续追问 ✅
- dsh web 终端滚出 `[dsh-browser-relay] 任务 #N 已创建 DSH 会话 ...` ✅

## 扩展更新

`dsh plugin add` 重装一次 relay 再重启 `dsh web`（新扩展随 relay 一起下发），重新下载 zip 解压覆盖后，浏览器里对扩展点「重新加载」+ 业务页 F5。

## 开发者指南

扩展与 relay 源码都在本仓库：`lib/index.js`（relay）、`extension/`（扩展唯一源码）。原 dsh-browser-plugin 仓库已弃用归档。

**发布**：bump `package.json` 与 `lib/index.js` 里的 `RELAY_VERSION` → commit & push → 用户侧 `dsh plugin add git+http://...` 重装 + 重启 `dsh web`。扩展改动改 `extension/` 即可（zip 每次下载实时打包）。

本机开发可临时 `dsh plugin --profile web add <relay本地路径>`（link 依赖，改码重启即生效）。

## 常见问题

| 现象 | 原因/处理 |
|---|---|
| 面板报 `invalid api key` | 扩展里的口令与本机不符：向导页重新下载 zip 覆盖加载 |
| 面板报「当前会话没有关联的浏览器页面任务」 | 在 DSH web UI 里直接对话不桥接浏览器；浏览器操作请从扩展面板发起任务 |
| 打不开 http://127.0.0.1:9916/ | `dsh web` 没启动，或 ① 的 add 没执行成功（重跑后再 `dsh web`） |
| 任务报「DSH 会话服务不可用」 | relay 未在 dsh web 环境内运行：确认通过 `dsh web` 启动 |
| 改了代码不生效 | 扩展需重新下载 zip 覆盖 +「重新加载」+ 页面 F5；relay 需重装 + 重启 `dsh web` |

## 安全说明

- `9916` 端口有鉴权口令门禁（每机自动生成，仅存本机 `~/.dsh/browser-relay-token`），防止本机其他网页冒用；向导页不含 CORS 头，外部网页读不到口令
- 口令随扩展 zip 一起写入扩展目录——zip 与解压目录都只在本机使用，不要分发给他人（对方机器口令不匹配，本来也用不了）
- 扩展设置页可改「Relay 地址」「Relay Token」「工作区」「智能等级」（均留空/默认用注入值；连远程机器且口令不一致时在设置页填远程口令即可），新 key 隔离防旧版残留
- 智能等级六档：L0 纯 DSH（禁页面交互不读页面，全量 DSH 能力）/ L1 仅问答（不触碰页面）/ L2 本页面读写（禁导航）/ L3 站内浏览（同域含子域可导航）/ L4 页面+DSH 工具（默认）/ L5 DSH 全量+浏览器全量（导航不限域）；档位在执行层硬拦截，越权工具调用直接拒绝
- 「模拟光标与操作特效」为独立开关（默认关闭），开启且档位≠L1 时生效，与智能等级解绑

## 版本变更记录

各版本变更摘要见 [CHANGELOG.md](CHANGELOG.md)。

## License

[MIT](LICENSE)。本仓库捆绑的第三方组件：`extension/vendor/page-agent.js` 基于 page-agent 与 browser-use DOM 组件（MIT），打包时包含 zod（MIT），原始版权声明保留在对应文件头部。
