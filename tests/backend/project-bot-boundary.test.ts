import { globSync, readFileSync } from 'node:fs'
import { posix, resolve } from 'node:path'
import { parse } from '@babel/parser'
import { type Node, traverseFast } from '@babel/types'
import { describe, expect, it } from 'vitest'

const root = resolve('research/tauri-spike')

// Keep duplicates and import kinds so an existing type edge cannot hide a runtime dependency.
const baseline = [
  'cli-plugins/grok-build/worker dynamic <computed:moduleName>',
  'coding/types type-import project-bot/approvals',

  // Attachment forwarding already shipped on main (012ea84a).
  'bots/bot-cli import project-bot/management',
  'bots/bot-control import-type project-bot/attachments',
  'headless/headless-service import project-bot/attachments',
  'workbench-service import project-bot/attachments',

  'bots/bot-control import project-bot/commands',
  'bots/bot-control import project-bot/agent-access',
  'bots/bot-control import project-bot/handoff',
  'bots/bot-control import project-bot/management',
  'bots/bot-control import project-bot/context',
  'bots/bot-control import project-bot/control',
  'workbench-service import project-bot/dispatch',
  'workbench-service import project-bot/handoff',
  'workbench-service import project-bot/messaging',
  'workbench-service import project-bot/resources',
  'workbench-service import project-bot/review',
  'workbench-service import project-bot/automation',
  'workbench-service import project-bot/repos',
  'workbench-service import project-bot-adapter',
  'project-bot-adapter import-type usage/scoped-usage',
  'workbench-service import project-bot/context',
  'workbench-service import project-bot/onboarding',
  'workbench-service import project-bot/tools',
  'workbench-service import project-bot/tracking',
  'workbench-service import project-bot/approvals',
  'workbench-service import project-bot/results',
  'workbench-service import project-bot/isolation',
  'workbench-service import project-bot/service',
  'workbench-service import project-bot/lifecycle',
  'workbench-service import project-bot/control',
  'workbench-service import project-bot/admission',
  'workbench-service import project-bot/terminal-view',

  'project-bot/agent-access import contracts/bot-conversation',
  'project-bot/agent-access import contracts/continuation-id',
  'project-bot/context import-type project-memory/project-memory-settings',
  'project-bot/handoff import-type bots/named-bot-tasks',
  'project-bot/management import-type bots/named-bot-tasks',
  'project-bot/results import contracts/bot-conversation',
  'project-bot/results import-type bots/named-bot-tasks',
  'project-bot/results import-type projects/project-activity',
  'project-bot/routing import contracts/bot-model',
  'project-bot/routing import usage/pricing',
  'project-bot/service import-type ../../electron/main/store',
  'project-bot/service import ../../electron/main/validation',
  'project-bot/service import-type worktrees/agent-worktrees',
  'project-bot/service import contracts/bot-conversation',
  'project-bot/service import-type bots/bot-conversation-index',
  'project-bot/service import-type headless/headless-service',
  'project-bot/service import-type bots/named-bot-tasks',
  'project-bot/service import projects/project-access',
  'project-bot/service import-type projects/project-activity',
]

function moduleId(path: string) {
  return path.replace(/\.[cm]?[jt]sx?$/i, '').toLowerCase()
}

function isProjectBot(id: string) {
  return /^project-bot(?:[/-]|$)/.test(id)
}

function boundaryEdges(file: string, text: string, graph?: Map<string, Set<string>>) {
  const source = parse(text, {
    sourceType: 'module', createImportExpressions: true,
    plugins: file.endsWith('.tsx') ? ['typescript', 'jsx'] : ['typescript'],
  })
  const from = moduleId(file)
  const edges: string[] = []

  function record(kind: string, specifier: Node) {
    const value = specifier.type === 'StringLiteral' ? specifier.value
      : specifier.type === 'TemplateLiteral' && !specifier.expressions.length ? specifier.quasis[0].value.cooked : undefined
    if (value == null) {
      edges.push(from + ' ' + kind + ' <computed:' + text.slice(specifier.start ?? 0, specifier.end ?? 0) + '>')
      return
    }
    const path = value.replaceAll('\\', '/').split(/[?#]/)[0]
    if (!path.startsWith('.') && !path.startsWith('@/')) return
    const target = moduleId(path.startsWith('@/')
      ? posix.join('../../src', path.slice(2))
      : posix.join(posix.dirname(file), path))
    const owner = from.split('/')[0]
    const dependency = target.split('/')[0]
    if (graph && from.includes('/') && target.includes('/') && owner !== dependency
      && dependency !== '..' && !kind.includes('type')) {
      if (!graph.has(owner)) graph.set(owner, new Set())
      graph.get(owner)!.add(dependency)
    }
    // The resource catalog consumes only its pure schema, never Agent policy.
    if (from.startsWith('platform/plugins/') && target === 'contracts/plugins/packages'
      && (kind === 'import' || kind === 'import-type')) return
    // Runtime features must not load the composition root or test drivers.
    if (from.includes('/') && (target === 'workbench-service' || target === 'workbench-renderer'
      || target.startsWith('verification/') || (from.startsWith('platform/') && !target.startsWith('platform/')
        && !target.startsWith('../../src/')))) {
      edges.push(from + ' ' + kind + ' ' + target)
      return
    }
    const compatibility = /^project-bot-(commands|service|terminal-view)$/
    if (compatibility.test(from)) {
      if (kind === 'export' && target === from.replace('bot-', 'bot/')) return
    } else if (!compatibility.test(target) && isProjectBot(from) === isProjectBot(target)) return
    if (from === 'bots/bot-cli' && target === 'project-bot/commands'
      && (kind === 'import' || kind === 'import-type')) return
    if (isProjectBot(from) && (target.startsWith('../../src/types/') || target === '../../src/lib/project-bot')) return
    edges.push(`${from} ${kind} ${target}`)
  }

  traverseFast(source, node => {
    switch (node.type) {
      case 'CallExpression':
        if (node.callee.type === 'Identifier' && node.callee.name === 'require' && node.arguments[0]) {
          record('require', node.arguments[0])
        }
        break
      case 'ImportDeclaration': {
        const typeOnly = node.importKind === 'type' || (node.specifiers.length > 0
          && node.specifiers.every(s => s.type === 'ImportSpecifier' && s.importKind === 'type'))
        record(typeOnly ? 'import-type' : 'import', node.source)
        break
      }
      case 'ExportAllDeclaration':
      case 'ExportNamedDeclaration': {
        const typeOnly = node.exportKind === 'type' || (node.type === 'ExportNamedDeclaration'
          && node.specifiers.length > 0 && node.specifiers.every(s => s.type === 'ExportSpecifier' && s.exportKind === 'type'))
        if (node.source) record(typeOnly ? 'export-type' : 'export', node.source)
        break
      }
      case 'TSExternalModuleReference': record('import-equals', node.expression); break
      case 'TSImportType': record('type-import', node.argument); break
      case 'ImportExpression': record('dynamic', node.source); break
    }
  })
  return edges
}

function cyclicEdges(graph: Map<string, Set<string>>) {
  const result: string[] = []
  for (const [source, targets] of graph) {
    for (const target of targets) {
      const reachable = new Set([target])
      for (const current of reachable) {
        for (const next of graph.get(current) ?? []) reachable.add(next)
      }
      if (reachable.has(source)) result.push(source + ' -> ' + target)
    }
  }
  return result.sort()
}

describe('Project Bot backend dependency boundaries', () => {
  it('requires removing retired exceptions and rejects new crossings', () => {
    const files = globSync('**/*.{ts,tsx,mts,cts}', {
      cwd: root, exclude: ['**/node_modules/**', '**/target/**', '**/dist/**', '**/*.test.*', '**/*.spec.*'],
    })
    const graph = new Map<string, Set<string>>()
    const edges = files.flatMap(file =>
      boundaryEdges(file.replaceAll('\\', '/'), readFileSync(resolve(root, file), 'utf8'), graph))
    expect(cyclicEdges(graph)).toEqual([])
    expect(edges.sort()).toEqual([...baseline].sort())
  })

  it('keeps application code out of the workbench root', () => {
    expect(globSync('*.{ts,tsx,mts,cts}', { cwd: root }).sort()).toEqual([
      'project-bot-adapter.ts', 'project-bot-commands.ts', 'project-bot-service.ts',
      'project-bot-terminal-view.ts', 'workbench-renderer.ts', 'workbench-service.ts', 'workbench-vite.config.ts',
    ])
  })

  it('detects indirect runtime cycles but ignores type-only imports', () => {
    const graph = new Map<string, Set<string>>()
    boundaryEdges('a/x.ts', "import '../b/y'", graph)
    boundaryEdges('b/y.ts', "export * from '../c/z'", graph)
    boundaryEdges('c/z.ts', "import { type Item } from '../a/x'", graph)
    expect(cyclicEdges(graph)).toEqual([])
    boundaryEdges('c/z.ts', "require('../a/x')", graph)
    expect(cyclicEdges(graph)).toEqual(['a -> b', 'b -> c', 'c -> a'])
  })

  it.each([
    ['platform/test.ts', "require('../contracts/bot-model')", 'platform/test require contracts/bot-model'],
    ['gateway/test.ts', "require('../workbench-service')", 'gateway/test require workbench-service'],
    ['platform/new.ts', "import '../contracts/bot-model'", 'platform/new import contracts/bot-model'],
    ['gateway/new.ts', "import '../workbench-service'", 'gateway/new import workbench-service'],
    ['bots/new.ts', "import '../verification/probe.mjs'", 'bots/new import verification/probe'],
    ['project-bot/new.ts', "import '../workbench-service'", 'project-bot/new import workbench-service'],
    ['project-bot/service.ts', "import { store } from '../../../electron/main/store'", 'project-bot/service import ../../electron/main/store'],
    ['bots/bot-cli.ts', "export * from '../project-bot/service'", 'bots/bot-cli export project-bot/service'],
    ['project-bot-commands.ts', "export * from './project-bot/tools'", 'project-bot-commands export project-bot/tools'],
    ['project-bot-terminal-view.ts', "export * from './project-bot/service'", 'project-bot-terminal-view export project-bot/service'],
    ['project-bot/service.ts', "import type { T } from '../project-bot-terminal-view'", 'project-bot/service import-type project-bot-terminal-view'],
    ['workbench-service.ts', "import './project-bot-service'", 'workbench-service import project-bot-service'],
    ['nested/task.ts', "export type { T } from '../project-bot-commands'", 'nested/task export-type project-bot-commands'],
    ['project-bot/nested/task.ts', 'async function run() { await import(`../../bots/bot-control.js`) }', 'project-bot/nested/task dynamic bots/bot-control'],
    ['platform.ts', "import('./other/../project-bot/tools.ts')", 'platform dynamic project-bot/tools'],
    ['platform.ts', "type T = import('./project-bot/service').T", 'platform type-import project-bot/service'],
    ['platform.ts', 'import(path)', 'platform dynamic <computed:path>'],
  ])('detects %s using %s', (file, code, edge) => {
    expect(boundaryEdges(file, code)).toEqual([edge])
    expect(baseline).not.toContain(edge)
  })

  it('allows the CLI protocol, internal modules and shared types without scanning comments or strings', () => {
    expect(boundaryEdges('bots/bot-cli.ts', "import type { ProjectBotCommand } from '../project-bot/commands'")).toEqual([])
    expect(boundaryEdges('project-bot/tools.ts', `
      import type { HeadlessJob } from '../../../src/types/api'
      export * from './commands'
      // import '../workbench-service'
      const example = "import('../bot-control')"
    `)).toEqual([])
  })
})
