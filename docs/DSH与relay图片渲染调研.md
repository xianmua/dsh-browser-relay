# DSH 原生会话渲染 与 relay 面板渲染对比调研

> 调研日期：2026-12-17。结论：DSH 原生和面板用的是同一套 markdown 渲染器，差别在「本地图片地址怎么变成 `<img src>`」这一步；对话页面可以抽离，做到结构一致可行，像素级一致目前不能保证。

## 一、结论

1. markdown 本身的渲染器是同一套。面板的 `dsh-md-core.js` 是从 DSH 源码抽出来的（仓库 `core/` 目录，依赖 react + shiki + katex）。
2. 差异集中在图片地址的处理链路：原生在渲染时把本地路径直接解析成可加载的地址；面板没有做这一步，而是渲染后用正则扫描回答文本再补图。
3. 读文件接口的规则原本不同：原生的 `/api/file` 只要求绝对路径；relay 的 `/file` 在任务绑定了工作区时，拒绝工作区之外的路径。现已对齐：绝对路径不再受工作区限制，只有相对路径仍须落在工作区内（改动尚未发版，远端 0.10.57 仍是旧规则）。
4. 抽离 DSH 对话页可行，但需要同时转发它的后端接口并处理 cookie 鉴权，维护成本明显高于在面板内补齐图片解析。

## 二、调研依据与范围

| 项 | 说明 |
|---|---|
| DSH 源码 | 本机 `/mnt/d/DevApps/mise/config/node/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/`，版本 0.2.2-rc.5（下文路径均相对于该目录） |
| 在线 DSH web | `https://ai-powerequip.yuchaiqas.com/v48-dshentry/`，版本 0.2.2-rc.1。Windows 上的 `http://127.0.0.1:3080/` 从调研机连不上，按同一套页面处理 |
| 仓库 `node_modules/@deepseek-ai/` | 为空，未使用 |
| 样本会话 | 远端 `session-2da50259-3a6a-4dff-a68b-1bcc7d4c108f`，现象是原生能显示缩略图、面板显示「图片加载失败」 |

注意：源码版本（rc.5）与在线版本（rc.1）不一致，涉及 DSH 内部实现的结论以 rc.5 源码为准，在线页面只用于确认版本和页面性质。

## 三、DSH 原生页面怎么渲染对话

入口组件是 `dsh-client-ui-chat/src/client/chat/AssistantMarkdown.tsx`，使用 `MarkdownText`，并向它传入图片地址解析器：

```ts
const pathImages = useMemo<MarkdownPathImages>(() => {
  return { resolve: value => localPathMediaUrl(document.baseURI, value) }
}, [])
```

各类图片地址的处理方式：

| 地址形态 | 原生处理 | 取字节的接口 |
|---|---|---|
| 本地盘符路径、相对路径（`C:\...`） | `ChatView.tsx:102-110` 通过 `fileImages.resolve` 转成 `<页面>/api/file?path=<绝对路径>`，再追加 `load=N` 参数 | `GET /api/file` |
| 附件（attachmentId） | 调 RPC `remote.session.attachment` 取回 base64，前端转成 `blob:` 地址（`historical-images.ts:108-117`、`commands.ts:427-433`） | 会话 RPC |
| http(s) 外链图 | 浏览器直接加载原地址 | 无 |
| 文件交付（`deliverables/presented`） | `PresentedFileCard` 只显示文件图标和预览按钮，没有内联缩略图 | 无 |

`/api/file` 的规则在 `dsh-api-session-controller/src/media-references.ts`：经过鉴权的 GET/HEAD，只接受绝对路径，不按路径或 MIME 类型限制可读范围，路径里含 `\0` 或不是绝对路径时返回 400。

## 四、relay 面板这条链路

### 少了什么

- [adapter.js](../core/adapter.js#L99) 渲染时只传入 `text` 和 `labels`，没有传入原生的图片地址解析器。渲染器自己解析不了本地路径，对这类图片只输出 alt 文字（`core/ui-primitives/markdown/render.tsx:677-678`）。

### 多了什么

- 渲染前用正则改写文本中的图片地址：[loader.js](../web-panel/src/loader.js#L1420) 的 `prewriteMdImages`，以及 [imgcache.js](../lib/apis/imgcache.js#L114) 的 `rewriteMdImages`。
- 渲染后追加图片：[loader.js](../web-panel/src/loader.js#L1640) 的 `appendAnswerPathImages` 扫描回答里的盘符路径和 markdown 图片语法，把图追加到回答末尾的 `.ans-imgs` 容器里，并按文件名去重。
- 失败兜底：[loader.js](../web-panel/src/loader.js#L1339) 的 `hookImgFallback` 在图片加载出错或 25 秒未加载完时显示「图片加载失败」。

### 做得不一样的地方

- 盘符路径的图走 `/file?taskId=…&p=…`。原先任务绑定了工作区时，[files.js](../lib/apis/files.js#L100-L111) 会检查路径是否在工作区内，不在则返回 400「路径越界」；现已放开，绝对路径不再做这项检查。
- 附件图改走 `GET /attachment?u=&b=&w=&h=&m=`。
- http 外链图改走 `/img?u=`，由 relay 进程代拉并缓存（缓存 24 小时）。

### 哪些形态在原生能显示、在面板会断

| 形态 | 面板结果 |
|---|---|
| 工作区之外的绝对路径（任务绑定了工作区时） | 远端 0.10.57 上 `/file` 返回 400，显示「图片加载失败」；本地代码已放开，待发版 |
| 指向已关闭的临时预览服务的地址（如 `127.0.0.1:8899`） | `/img?u=` 代拉失败返回 404，回看历史时显示不出来 |
| 附件图 | 依赖 relay 的 `/attachment`，这次没有逐一验证 |

## 五、样本会话的现象分析

远端 journal 里，该会话最后一条回答的原文：

```
缩略图在这（PPTX 首页缩略图，880×560）：
![PPTX 缩略图](/img?u=http%3A%2F%2F127.0.0.1%3A8899%2Fpptx_thumbnail.png)
文件：[pptx_thumbnail.png](C:\Users\Administrator\pptx_thumbnail.png)
```

面板里出现三行「图片加载失败」，对应的正是回答里 `pptx_thumbnail.png`、`ppt_media_cover.png`、`ipm_derivation_chart.png` 三个盘符路径补出的图。

可能原因，按可能性排序：

| 排序 | 原因 | 依据 | 确认方法 |
|---|---|---|---|
| 1 | `/file` 返回 400「路径越界」。这三个文件在 `C:\Users\Administrator\` 下，面板创建任务时如果配置了工作区，它们就在工作区之外 | `files.js:103-111` 的越界检查；调研时未配置工作区的测试中，同样的图片地址全部返回 200 | 在浏览器 Network 面板看 `file?` 请求的状态码是否为 400 |
| 2 | `/img?u=` 代拉失败。`127.0.0.1:8899` 不是 DSH 自带服务，是该会话第 2 轮里模型用 `pwsh` 后台启动的 `python -m http.server 8899 --bind 127.0.0.1 --directory C:\Users\Administrator`，DSH 重启或进程被回收后回看会返回 404 | journal 第 90 条事件（`pwsh` 工具调用）；`imgcache.js:78` 下载失败，`:162` 返回 404 | 看 `img?` 请求的状态码是否为 404 |
| 3 | 同名去重后备选不足。`appendAnswerPathImages` 按文件名去重，markdown 里的图被跳过后只剩走 `/file` 的那一张 | `loader.js:1647` | 展开回答末尾的 `.ans-imgs` 容器核对图片数量 |

另有一个次要问题：`hookImgFallback` 对 `/file`、`/img`、`/attachment` 的加载失败会自动重试一次，这次重试会覆盖原本的「回退到原地址」逻辑（`loader.js:1398-1405`）。

原因 1 是从代码和对照测试推断的，没有在出问题的那台机器上实测；该任务是否绑定了工作区，从远端接口查不到。

## 六、抽离 DSH 对话页的评估

| 方面 | 情况 |
|---|---|
| 静态资源 | `dsh-web-frontend/dist` 约 21MB、155 个文件（含 source map）；另有 99 个插件脚本约 22MB，通过 `plugins/??…` 组合地址加载 |
| 加载方式 | 不是单个打包文件，首页启动时预加载 219 个模块，运行时逐个加载 |
| 渲染历史会话所需接口 | 静态资源接口、`/api` 网关的会话快照与历史流、附件 RPC、`/api/file`。完整接口清单这次没有逐一枚举 |
| 鉴权 | 浏览器会话 cookie（前缀 `dsh-auth-`，默认有效期 30 天）加启动 token，见 `dsh-client-connection/src/browser-auth.ts` |
| 主要障碍 | 图片请求依赖 cookie 鉴权，而面板里的 `<img>` 请求带不上自定义请求头 |
| 页面限制 | `index.html` 未见 CSP meta 和外链字体；字体是否影响像素级一致没有核实 |

能做到的程度：把整套前端搬过来并转发它的接口，可以做到结构一致；像素级一致取决于接口能否完整复刻以及字体，目前不能保证。

主要工作量：转发会话接口和事件流、处理 cookie 鉴权与跨域、裁剪启动时加载的模块。

## 七、后续路线

| 路线 | 内容 | 代价 |
|---|---|---|
| A. 在面板内补齐图片解析 | 把原生的图片地址解析逻辑接入面板渲染核心，并调整 `/file` 的目录限制 | 改动集中在面板和 relay 两处，工作量小 |
| B. 整体抽离 DSH 对话页 | 搬运整套前端并转发接口 | 一致程度最高；要维护 40 多 MB 的前端，DSH 升级时需要同步 |

路线 A 中调整 `/file` 的目录限制需要确定口径：原生允许读取任意绝对路径，relay 目前限制在工作区内是为了防止面板读到机器上的其他文件。可选做法是只放行模型显式交付的文件，或者对图片类型放行所有绝对路径。
