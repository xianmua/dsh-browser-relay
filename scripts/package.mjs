// 打包归拢：构建 → npm pack → 重打扩展 zip → 全部产物归入 dist/
// 用法：npm run package（= build + pack + 归类）
import { execSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const DIST = join(ROOT, 'dist')

// 1) 构建（4 产物 + manifest 版本同步）
execSync('npm run build', { cwd: ROOT, stdio: 'inherit' })

// 2) npm pack → tgz
const out = execSync('npm pack', { cwd: ROOT, encoding: 'utf8' })
const tgz = out.trim().split('\n').pop().trim() // 最后一行是 tgz 文件名

// 3) 重打扩展 zip（extension/ 内容为 zip 根，排除 dotfiles）
//    并产出方式4 独立静态包（panel/ 内容为 zip 根：面板核心 + 渲染核心；按打包规则排除 plugins/）
const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const standaloneZip = `dsh-panel-standalone-${version}.zip`
mkdirSync(DIST, { recursive: true }) // zip 目标目录先建好，fresh clone 无 dist 时 zip 会 I/O 报错
rmSync(join(DIST, 'extension.zip'), { force: true })
rmSync(join(DIST, standaloneZip), { force: true })
execSync(`cd extension && zip -rq ../dist/extension.zip . -x ".*"`, { cwd: ROOT, shell: '/bin/bash' })
execSync(`cd panel && zip -rq ../dist/${standaloneZip} . -x ".*" "plugins/*"`, { cwd: ROOT, shell: '/bin/bash' })

// 4) tgz 入 dist，并清掉同名旧产物
copyFileSync(join(ROOT, tgz), join(DIST, tgz))
rmSync(join(ROOT, tgz))

// 5) 清理 dist 里更旧版本的 tgz / standalone zip（只留最新产物）
for (const f of readdirSync(DIST)) {
  const m = f.match(/^dsh-browser-relay-(\d+\.\d+\.\d+)\.tgz$/)
  if (m && m[1] !== version) rmSync(join(DIST, f))
  const s = f.match(/^dsh-panel-standalone-(\d+\.\d+\.\d+)\.zip$/)
  if (s && s[1] !== version) rmSync(join(DIST, f))
}

console.log(`\n打包完成 → dist/\n  ${tgz}\n  extension.zip\n  ${standaloneZip}`)
