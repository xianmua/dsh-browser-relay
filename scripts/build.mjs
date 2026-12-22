// 双产物构建（esbuild JS API）：
//   page.js  (IS_EXT=false) → panel/dsh-assistant.min.js    页面版免装接入
//   ext.js   (IS_EXT=true)  → extension/content/loader.js   扩展版 content script
// 另出渲染核心独立产物（react+shiki+katex+ui-primitives，运行时按需加载）：
//   core-entry.js (esm)     → panel/dsh-md-core.js（全量语法）
//                             extension/core/dsh-md-core.js（裁剪懒加载语法）
// 支持 core/ 下 tsx/ts 与 css modules（类名重写为 dshmd_<file>_<local>）。
// 构建前先跑 gen-styles.mjs 生成样式。

import { build } from 'esbuild'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { transformModuleCss } from '../core/css-transform.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))

spawnSync(process.execPath, [join(ROOT,'core/gen-styles.mjs')], { stdio: 'inherit' })

/** css modules → 默认导出类名映射对象（类名全局重写，样式文本由 styles.generated.js 注入） */
const cssModulesPlugin = {
  name: 'dshmd-css-modules',
  setup(b) {
    b.onLoad({ filter: /\.module\.css$/ }, async (args) => {
      const base = args.path.replace(/\\/g, '/').split('/').pop().replace(/\.module\.css$/, '')
      const { exports } = transformModuleCss(readFileSync(args.path, 'utf8'), base)
      return { contents: `export default ${JSON.stringify(exports)}`, loader: 'js' }
    })
    // katex css 由 styles.generated.js 统一注入，避免 esbuild 吐独立 css 文件
    b.onLoad({ filter: /katex\.min\.css$/ }, async () => ({ contents: '', loader: 'js' }))
  },
}

const common = {
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['es2020'],
  jsx: 'automatic',
  jsxImportSource: 'react',
  define: {
    'process.env.NODE_ENV': '"production"',
    __DSHMD_LAZY_LANGS__: 'true',
    __PANEL_VERSION__: JSON.stringify(version), // 面板设置里亮出版本号，排查「改动没生效」
  },
  alias: {
    // micromark-extension-math 自带了一份不同版本的 katex，统一到同一份避免双倍体积
    katex: join(ROOT,'node_modules/katex'),
  },
  plugins: [cssModulesPlugin],
  logLevel: 'info',
}

// 渲染核心独立产物：esm、自包含，loader.js 运行时动态加载
await build({
  ...common,
  entryPoints: [join(ROOT,'core/core-entry.js')],
  format: 'esm',
  outfile: join(ROOT,'panel/dsh-md-core.js'),
})
await build({
  ...common,
  entryPoints: [join(ROOT,'core/core-entry.js')],
  format: 'esm',
  define: { ...common.define, __DSHMD_LAZY_LANGS__: 'false' }, // 扩展版每页注入场景，裁懒加载语法
  outfile: join(ROOT,'extension/core/dsh-md-core.js'),
})

await build({
  ...common,
  entryPoints: [join(ROOT,'web-panel/src/page.js')],
  define: { ...common.define, IS_EXT: 'false' },
  globalName: 'DshAssistant',
  outfile: join(ROOT,'panel/dsh-assistant.min.js'),
})

await build({
  ...common,
  entryPoints: [join(ROOT,'web-panel/src/ext.js')],
  define: { ...common.define, IS_EXT: 'true', __DSHMD_LAZY_LANGS__: 'false' }, // content script 每页注入，裁掉懒加载语法控体积
  outfile: join(ROOT,'extension/content/loader.js'),
})

// 插件与适配器：每个插件目录统一用 config.js 登记配置（一个配置一个 id，entry 指定实现文件）
// 扫描 plugins/*/config.js，按 entry 打包成独立 ESM 产物 → panel/plugins/<目录>/，并生成 panel/plugins/manifest.json
// 页面版面板运行时按脚本所在目录拉取 plugins/manifest.json 并按需动态 import
const pluginsSrcRoot = join(ROOT,'plugins')
const pluginsOutRoot = join(ROOT,'panel/plugins')
rmSync(pluginsOutRoot, { recursive: true, force: true }) // 清理已移除插件的旧产物
mkdirSync(pluginsOutRoot, { recursive: true })
const pluginManifest = []
const pluginDirs = readdirSync(pluginsSrcRoot, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .filter((name) => existsSync(join(pluginsSrcRoot, name, 'config.js')))
  .sort()
for (const dir of pluginDirs) {
  const srcDir = join(pluginsSrcRoot, dir)
  const outDir = join(pluginsOutRoot, dir)
  const cfgPath = join(srcDir, 'config.js')
  if (dir === 'native') {
    // 原生模式配置：plugins/native/config.js → panel/plugins/native/config.js
    // 面板启动时按固定路径动态加载，作为原生模式配置（不进下拉清单）
    mkdirSync(outDir, { recursive: true })
    copyFileSync(cfgPath, join(outDir, 'config.js'))
    console.log('原生配置文件 → panel/plugins/native/config.js')
    continue
  }
  const mod = await import(pathToFileURL(cfgPath).href)
  const cfgList = Array.isArray(mod?.default) ? mod.default : [mod?.default]
  if (!cfgList.length || cfgList.some((c) => !c || typeof c !== 'object')) {
    throw new Error(`plugins/${dir}/config.js 必须默认导出配置对象或配置对象数组`)
  }
  mkdirSync(outDir, { recursive: true })
  for (const a of cfgList) {
    const id = String(a.id ?? '').trim()
    const entry = String(a.entry ?? '').trim()
    if (!id) throw new Error(`插件配置缺少 id（plugins/${dir}/config.js）`)
    if (!entry) throw new Error(`插件配置缺少 entry（plugins/${dir}/config.js，id=${id}）`)
    if (!existsSync(join(srcDir, entry))) throw new Error(`插件实现文件不存在：plugins/${dir}/${entry}`)
    pluginManifest.push({
      id,
      label: a.label || id,
      file: `${dir}/${entry}`,
      ...(a.relayProxy ? { relayProxy: true } : {}),
    })
    await build({
      ...common,
      entryPoints: [join(srcDir, entry)],
      format: 'esm',
      outfile: join(outDir, entry),
    })
  }
}
writeFileSync(join(pluginsOutRoot, 'manifest.json'), JSON.stringify(pluginManifest, null, 2) + '\n')

// 扩展 manifest 版本号自动跟随 package.json（此前 0.7.36~0.7.55 均漏升，Chrome 扩展页一直显示 0.7.35）
const manifestPath = join(ROOT,'extension/manifest.json')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
if (manifest.version !== version) {
  manifest.version = version
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  console.log(`extension/manifest.json 版本同步 → ${version}`)
}
