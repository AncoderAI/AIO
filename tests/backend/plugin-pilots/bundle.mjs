// 仅离线测试用：把三个测试插件与 openPackages 打包成一个独立演示脚本。
// 用法: node tests/backend/plugin-pilots/bundle.mjs <输出目录>
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const outArg = process.argv[2]
if (!outArg) {
  console.error('用法: node tests/backend/plugin-pilots/bundle.mjs <输出目录>')
  process.exit(1)
}
const outDir = resolve(outArg)

const demoSource = `
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { parsePackage } from '../../../research/tauri-spike/contracts/plugins/packages'
import { openPackages, packageDigest } from '../../../research/tauri-spike/platform/plugins/packages'
import { createOnboardingPilot, manifest as onboardingManifest } from './onboarding'
import { createTracePilot, manifest as traceManifest, traceDigest } from './trace'
import { createWiki, manifest as wikiManifest, wikiDigest } from './wiki'

const log = (message) => console.log('[P5 演示] ' + message)

log('开始离线测试演示（仅离线测试，非安装包）')

const milestone = (label) => log('通过：' + label)

// 1. 静态清单与摘要校验（中文内容与英文内容均可解析）。
const onboardingDigest = packageDigest(onboardingManifest)
assert.equal(parsePackage(wikiManifest).id, 'pilot-wiki')
assert.equal(parsePackage(onboardingManifest).id, 'pilot-onboarding')
assert.equal(parsePackage(traceManifest).id, 'pilot-trace')
assert.equal(wikiDigest, packageDigest(wikiManifest))
assert.equal(traceDigest, packageDigest(traceManifest))
assert.ok(parsePackage(wikiManifest).contributions[0].entry.includes('只读项目 Wiki 检索'))
milestone('三个测试插件的静态清单与 SHA-256 摘要')

const db = new DatabaseSync(':memory:')
try {
  const trusted = new Set([wikiDigest, onboardingDigest, traceDigest])
  const store = openPackages(db, trusted)
  assert.equal(store.readOnly, false)

  // 2. 未受信任的清单被拒绝。
  assert.throws(
    () => openPackages(new DatabaseSync(':memory:'), new Set()).apply('p5-untrusted', { bind: [wikiManifest] }),
    /Untrusted/,
  )
  milestone('受信任清单校验')

  // 3. 在内存 SQLite 中把三个插件绑定到同一个合成项目。
  const project = 'p5-合成项目'
  store.apply(project, { bind: [wikiManifest, onboardingManifest, traceManifest] })
  assert.equal(store.project(project).packages.length, 3)
  const boundDigests = store.project(project).packages.map((item) => item.digest).sort()
  assert.deepEqual(boundDigests, [wikiDigest, onboardingDigest, traceDigest].sort())
  milestone('三个插件绑定到内存 SQLite 项目')

  // 4. Wiki 插件：中英文关键词检索、隐藏过期与已删除页面。
  let now = 1000
  const wikiPages = [
    {
      id: 'cache',
      title: '缓存策略 Cache Guide',
      text: '项目隔离与只读检索，project isolation and read-only search.',
      keywords: ['wiki'],
    },
    { id: 'boundary', title: 'Guide', text: '中文关键词 检索', expiresAt: 2000 },
    { id: 'expired', title: 'Expired cache', text: '已过期', expiresAt: 1000 },
    { id: 'deleted', title: 'Deleted cache', text: '已删除', deleted: true },
  ]
  const wiki = createWiki(store, () => wikiPages, () => now)
  assert.deepEqual(wiki.search(project, 'cache').map((hit) => hit.id), ['cache'])
  assert.deepEqual(wiki.search(project, 'CACHE').map((hit) => hit.id), ['cache'])
  assert.deepEqual(wiki.search(project, '缓存').map((hit) => hit.id), ['cache'])
  assert.deepEqual(wiki.search(project, '缓存 cache').map((hit) => hit.id), ['cache'])
  assert.deepEqual(wiki.search(project, '项目隔离').map((hit) => hit.id), ['cache'])
  assert.deepEqual(wiki.search(project, 'isolation').map((hit) => hit.id), ['cache'])
  assert.deepEqual(wiki.search(project, '中文，关键词').map((hit) => hit.id), ['boundary'])
  assert.deepEqual(wiki.search(project, '!!!'), [])
  now = 2000
  assert.deepEqual(wiki.search(project, '关键词'), [])
  milestone('Wiki 插件中文/英文检索与过期隐藏')

  // 5. Onboarding 插件：中文项目名、步骤规划与边界校验。
  const onboarding = createOnboardingPilot(store)
  const readyState = { cliInstalled: true, authenticated: true, projectSelected: true }
  const missingState = { cliInstalled: false, authenticated: false, projectSelected: false }
  const readyPlan = onboarding.plan(project, readyState)
  assert.equal(readyPlan.ready, true)
  assert.equal(readyPlan.next, null)
  assert.ok(readyPlan.steps.every((step) => step.status === 'ready'))
  const missingPlan = onboarding.plan(project, missingState)
  assert.equal(missingPlan.ready, false)
  assert.equal(missingPlan.next, 'install-cli')
  assert.deepEqual(
    missingPlan.steps.map((step) => [step.id, step.status]),
    [
      ['install-cli', 'missing'],
      ['authenticate', 'missing'],
      ['select-project', 'missing'],
    ],
  )
  assert.throws(() => onboarding.plan(project, { cliInstalled: true }), /Invalid synthetic CLI state/)
  milestone('Onboarding 插件步骤规划与边界校验')

  // 6. Trace 插件：带中文内容的合成日志汇总，且不回显原文。
  const trace = createTracePilot(store)
  const traceText = [
    JSON.stringify({ type: 'step', text: '合成中文步骤', usage: { inputTokens: 12, outputTokens: 3 } }),
    JSON.stringify({ type: 'step', usage: { total_tokens: 7 } }),
    JSON.stringify({ type: 'error', message: '合成错误信息', usage: { input_tokens: 5, output_tokens: 2 } }),
    '{损坏的行',
    JSON.stringify({ type: 'step', usage: { inputTokens: 1 } }),
  ].join('\\n')
  const summary = trace.run(project, traceText)
  assert.deepEqual(summary, { steps: 3, errors: 1, knownTokens: 29, unknownUsage: 1, malformedLines: 1 })
  assert.ok(!JSON.stringify(summary).includes('合成错误信息'))
  milestone('Trace 插件中文日志汇总与隐私保护')

  // 7. 项目隔离：另一个项目仅绑定 Trace，其余插件拒绝访问。
  const other = 'p5-另一个项目'
  store.apply(other, { bind: [traceManifest] })
  assert.deepEqual(trace.run(other, '{"type":"step"}\\n'), {
    steps: 1,
    errors: 0,
    knownTokens: 0,
    unknownUsage: 1,
    malformedLines: 0,
  })
  assert.throws(() => wiki.search(other, '缓存'), /not bound/i)
  assert.throws(() => onboarding.plan(other, readyState), /not bound/i)
  milestone('项目隔离与未绑定拒绝')

  // 8. 解绑一个插件后，其余插件继续工作；重新绑定后恢复。
  store.apply(project, { unbind: [onboardingDigest] })
  assert.throws(() => onboarding.plan(project, readyState), /not bound/i)
  assert.deepEqual(wiki.search(project, '缓存').map((hit) => hit.id), ['cache'])
  assert.deepEqual(trace.run(project, traceText), summary)
  store.apply(project, { bind: [onboardingManifest] })
  assert.equal(onboarding.plan(project, readyState).ready, true)
  assert.equal(store.project(project).packages.length, 3)
  milestone('解绑与重新绑定')

  log('全部断言通过：三个插件在内存 SQLite 中完成合成演示')
} finally {
  db.close()
}

log('演示结束：仅离线测试，非安装包')
`

const readme = `# AIO P5 插件测试演示包

> 重要声明：本目录仅用于离线测试与验证，**不是安装包**，不包含任何桌面应用安装程序或安装逻辑。

## 内容

- \`demo.mjs\`：独立打包的 Node.js 演示脚本，内置三个合成测试插件（\`pilot-wiki\`、\`pilot-onboarding\`、\`pilot-trace\`）以及 \`openPackages\` 包目录实现。
- \`README.md\`：本说明文件。

## 特点

- 仅离线测试，不依赖本地仓库、不联网、无需安装任何依赖。
- 使用 Node.js 内置内存 SQLite（\`:memory:\`）运行，不会写入磁盘数据库。
- 完整执行三个插件的合成示例并断言：绑定、中文/英文 Wiki 检索、引导步骤规划、日志汇总、项目隔离、解绑与重新绑定。
- 支持中文内容与中文输出，源文件使用 UTF-8 编码。

## 使用方式

需要 Node.js 24.15.0 或更高版本（使用内置 \`node:sqlite\` 模块）。

在任意目录直接运行：

\`\`\`sh
node demo.mjs
\`\`\`

Windows PowerShell：

\`\`\`powershell
node .\\demo.mjs
\`\`\`

运行成功时退出码为 0，并在终端输出带 \`[P5 演示]\` 前缀的中文日志与“全部断言通过”提示；任何断言失败都会以非零退出码结束。

## 归档校验

发布目录同时提供 \`SHA256SUMS-p5pilots.txt\`，可使用如下方式校验本压缩包：

\`\`\`powershell
Get-FileHash -Algorithm SHA256 .\\AIO-p5pilots.zip
\`\`\`

将结果与 \`SHA256SUMS-p5pilots.txt\` 中的哈希值比对即可。
`

await mkdir(outDir, { recursive: true })
const outfile = join(outDir, 'demo.mjs')
await build({
  stdin: {
    contents: demoSource,
    resolveDir: here,
    sourcefile: 'p5-pilots-demo.js',
    loader: 'js',
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  charset: 'utf8',
  legalComments: 'none',
  logLevel: 'warning',
  outfile,
  banner: { js: '// AIO P5 插件离线测试演示：仅离线测试，非安装包。' },
})
await writeFile(join(outDir, 'README.md'), readme, 'utf8')
console.log(`已生成独立测试演示: ${join(outDir, 'demo.mjs')}`)
console.log(`已生成中文说明: ${join(outDir, 'README.md')}`)
