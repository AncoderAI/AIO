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
  'usage-worker type-import project-bot/usage',
  'usage-worker-client type-import project-bot/usage',
  'usage/index import project-bot/usage',

  // Attachment forwarding already shipped on main (012ea84a).
  'bot-cli import project-bot/management',
  'bot-control import-type project-bot/attachments',
  'headless-service import project-bot/attachments',
  'workbench-service import project-bot/attachments',

  'bot-control import project-bot/commands',
  'bot-control import project-bot/agent-access',
  'bot-control import project-bot/handoff',
  'bot-control import project-bot/management',
  'bot-control import project-bot/context',
  'bot-control import project-bot/control',
  'workbench-service import project-bot/dispatch',
  'workbench-service import project-bot/handoff',
  'workbench-service import project-bot/messaging',
  'workbench-service import project-bot/resources',
  'workbench-service import project-bot/review',
  'workbench-service import project-bot/automation',
  'workbench-service import project-bot/repos',
  'workbench-service import project-bot-adapter',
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

  'project-bot/agent-access import bot-conversation',
  'project-bot/agent-access import named-bot-tasks',
  'project-bot/context import-type project-memory-settings',
  'project-bot/handoff import-type named-bot-tasks',
  'project-bot/management import-type named-bot-tasks',
  'project-bot/results import bot-conversation',
  'project-bot/results import-type named-bot-tasks',
  'project-bot/results import-type project-activity',
  'project-bot/routing import bot-model',
  'project-bot/routing import usage/pricing',
  'project-bot/service import-type ../../electron/main/store',
  'project-bot/service import ../../electron/main/validation',
  'project-bot/service import-type agent-worktrees',
  'project-bot/service import bot-conversation',
  'project-bot/service import-type bot-conversation-index',
  'project-bot/service import-type headless-service',
  'project-bot/service import-type named-bot-tasks',
  'project-bot/service import project-access',
  'project-bot/service import-type project-activity',
]

function moduleId(path: string) {
  return path.replace(/\.[cm]?[jt]sx?$/i, '').toLowerCase()
}

function isProjectBot(id: string) {
  return /^project-bot(?:[/-]|$)/.test(id)
}

function boundaryEdges(file: string, text: string) {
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
    const compatibility = /^project-bot-(commands|service|terminal-view)$/
    if (compatibility.test(from)) {
      if (kind === 'export' && target === from.replace('bot-', 'bot/')) return
    } else if (!compatibility.test(target) && isProjectBot(from) === isProjectBot(target)) return
    if (from === 'bot-cli' && target === 'project-bot/commands'
      && (kind === 'import' || kind === 'import-type')) return
    if (isProjectBot(from) && (target.startsWith('../../src/types/') || target === '../../src/lib/project-bot')) return
    edges.push(`${from} ${kind} ${target}`)
  }

  traverseFast(source, node => {
    switch (node.type) {
      case 'ImportDeclaration':
        record(node.importKind === 'type' ? 'import-type' : 'import', node.source)
        break
      case 'ExportAllDeclaration':
      case 'ExportNamedDeclaration':
        if (node.source) record(node.exportKind === 'type' ? 'export-type' : 'export', node.source)
        break
      case 'TSExternalModuleReference': record('import-equals', node.expression); break
      case 'TSImportType': record('type-import', node.argument); break
      case 'ImportExpression': record('dynamic', node.source); break
    }
  })
  return edges
}

describe('Project Bot backend dependency boundaries', () => {
  it('requires removing retired exceptions and rejects new crossings', () => {
    const files = globSync('**/*.{ts,tsx,mts,cts}', {
      cwd: root, exclude: ['**/node_modules/**', '**/target/**', '**/dist/**', '**/*.test.*', '**/*.spec.*'],
    })
    const edges = files.flatMap(file =>
      boundaryEdges(file.replaceAll('\\', '/'), readFileSync(resolve(root, file), 'utf8')))
    expect(edges.sort()).toEqual([...baseline].sort())
  })

  it.each([
    ['project-bot/new.ts', "import '../workbench-service'", 'project-bot/new import workbench-service'],
    ['project-bot/service.ts', "import { store } from '../../../electron/main/store'", 'project-bot/service import ../../electron/main/store'],
    ['bot-cli.ts', "export * from './project-bot/service'", 'bot-cli export project-bot/service'],
    ['project-bot-commands.ts', "export * from './project-bot/tools'", 'project-bot-commands export project-bot/tools'],
    ['project-bot-terminal-view.ts', "export * from './project-bot/service'", 'project-bot-terminal-view export project-bot/service'],
    ['project-bot/service.ts', "import type { T } from '../project-bot-terminal-view'", 'project-bot/service import-type project-bot-terminal-view'],
    ['workbench-service.ts', "import './project-bot-service'", 'workbench-service import project-bot-service'],
    ['nested/task.ts', "export type { T } from '../project-bot-commands'", 'nested/task export-type project-bot-commands'],
    ['project-bot/nested/task.ts', 'async function run() { await import(`../../bot-control.js`) }', 'project-bot/nested/task dynamic bot-control'],
    ['platform.ts', "import('./other/../project-bot/tools.ts')", 'platform dynamic project-bot/tools'],
    ['platform.ts', "type T = import('./project-bot/service').T", 'platform type-import project-bot/service'],
    ['platform.ts', 'import(path)', 'platform dynamic <computed:path>'],
  ])('detects %s using %s', (file, code, edge) => {
    expect(boundaryEdges(file, code)).toEqual([edge])
    expect(baseline).not.toContain(edge)
  })

  it('allows the CLI protocol, internal modules and shared types without scanning comments or strings', () => {
    expect(boundaryEdges('bot-cli.ts', "import type { ProjectBotCommand } from './project-bot/commands'")).toEqual([])
    expect(boundaryEdges('project-bot/tools.ts', `
      import type { HeadlessJob } from '../../../src/types/api'
      export * from './commands'
      // import '../workbench-service'
      const example = "import('../bot-control')"
    `)).toEqual([])
  })
})
