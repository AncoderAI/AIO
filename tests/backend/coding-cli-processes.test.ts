import { describe, expect, it } from 'vitest'
import { associateCodingTasks, classifyCodingCliProcesses, classifyCodingCliProcessSnapshot, commandArguments } from '../../electron/main/coding-cli-processes'
import { CODING_TASK_SUMMARY_MAX_CHARS, summarizeCodingTask } from '../../src/lib/coding-task-summary'
import { appendTerminalContextToPrompt } from '../../src/lib/terminal-context'

describe('coding CLI process discovery', () => {
  it('recognizes native CLI executables and returns a deterministic minimal projection', () => {
    expect(classifyCodingCliProcesses([
      { pid: 22, name: 'omp.exe', commandLine: 'omp.exe secret prompt' },
      { pid: 8, name: '/opt/bin/claude', commandLine: '/opt/bin/claude' },
      { pid: 14, name: 'codex', commandLine: 'codex exec' },
    ])).toEqual([
      { agent: 'claude', pid: 8 },
      { agent: 'codex', pid: 14 },
      { agent: 'omp', pid: 22 },
    ])
  })

  it('recognizes common Node and Bun package entrypoints', () => {
    expect(classifyCodingCliProcesses([
      { pid: 31, name: 'node.exe', commandLine: '"C:\\Program Files\\nodejs\\node.exe" "C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js"' },
      { pid: 32, name: 'node', commandLine: '/usr/bin/node /usr/lib/node_modules/@openai/codex/bin/codex.js' },
      { pid: 33, name: 'bun', commandLine: 'bun /home/me/node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js' },
    ])).toEqual([
      { agent: 'claude', pid: 31 },
      { agent: 'codex', pid: 32 },
      { agent: 'omp', pid: 33 },
    ])
  })

  it('does not classify helpers or prompts that merely mention a CLI', () => {
    expect(classifyCodingCliProcesses([
      { pid: 41, name: 'aio-terminal-host.exe', commandLine: 'aio-terminal-host.exe claude.exe' },
      { pid: 42, name: 'node.exe', commandLine: 'node.exe app.js "look at @anthropic-ai/claude-code/cli.js"' },
      { pid: 43, name: 'powershell.exe', commandLine: 'powershell.exe -Command codex' },
      { pid: 44, name: 'claude-helper.exe', commandLine: 'claude-helper.exe' },
      { pid: 45, name: 'Codex.exe', executablePath: 'C:\\Users\\Me\\AppData\\Local\\Programs\\OpenAI\\Codex\\Codex.exe' },
      { pid: 46, name: 'node.exe', commandLine: 'node.exe app.js @openai/codex/bin/codex.js' },
      { pid: 47, name: 'node.exe', commandLine: 'node.exe -e "@anthropic-ai/claude-code/cli.js"' },
      { pid: 48, name: 'Codex.exe', executablePath: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.2.3_x64__abc\\app\\Codex.exe' },
      { pid: 49, name: 'claude.exe', executablePath: 'C:\\Users\\Me\\AppData\\Local\\AnthropicClaude\\app-1.2.3\\claude.exe' },
      { pid: 50, name: '/Applications/Claude.app/Contents/MacOS/Claude', commandLine: '/Applications/Claude.app/Contents/MacOS/Claude' },
      { pid: 51, name: '/Applications/Codex.app/Contents/MacOS/Codex', commandLine: '/Applications/Codex.app/Contents/MacOS/Codex' },
      { pid: -1, name: 'omp.exe' },
    ])).toEqual([])
  })

  it('keeps true CLI binaries shipped beside desktop applications', () => {
    expect(classifyCodingCliProcesses([
      { pid: 63, name: '/Applications/Codex.app/Contents/Resources/codex' },
      { pid: 61, name: 'codex.exe', executablePath: 'C:\\Users\\Me\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe' },
      { pid: 62, name: 'claude.exe', executablePath: 'C:\\Users\\Me\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Anthropic.ClaudeCode_abc\\claude.exe' },
    ])).toEqual([
      { agent: 'claude', pid: 62 },
      { agent: 'codex', pid: 61 },
      { agent: 'codex', pid: 63 },
    ])
  })

  it('parses quoted Windows paths without exposing arguments in the result', () => {
    expect(commandArguments('"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Me\\cli.js" --flag')).toEqual([
      'C:\\Program Files\\nodejs\\node.exe',
      'C:\\Users\\Me\\cli.js',
      '--flag',
    ])
  })

  it('associates summaries only by an exact PID or matching direct wrapper parent', () => {
    const processes = [
      { agent: 'claude' as const, pid: 71, parentPid: 701 },
      { agent: 'claude' as const, pid: 72, parentPid: 702 },
      { agent: 'codex' as const, pid: 73, parentPid: 703 },
      { agent: 'omp' as const, pid: 74, parentPid: 704 },
    ]
    const tasks = new Map([
      [701, { agent: 'claude' as const, summary: 'Review login flow' }],
      [72, { agent: 'claude' as const, summary: 'Fix terminal cleanup' }],
      [703, { agent: 'claude' as const, summary: 'Wrong agent must not leak' }],
      [999, { agent: 'omp' as const, summary: 'Unrelated task' }],
    ])
    expect(associateCodingTasks(processes, tasks)).toEqual([
      { agent: 'claude', pid: 71, taskSummary: 'Review login flow' },
      { agent: 'claude', pid: 72, taskSummary: 'Fix terminal cleanup' },
      { agent: 'codex', pid: 73 },
      { agent: 'omp', pid: 74 },
    ])
  })

  it('uses explicit one-shot task arguments but does not guess from interactive or flagged commands', () => {
    expect([
      classifyCodingCliProcessSnapshot({ pid: 80, name: 'codex.exe', commandLine: 'codex.exe exec "Implement process activity"' }),
      classifyCodingCliProcessSnapshot({ pid: 81, name: 'claude.exe', commandLine: 'claude.exe --print "Review the API"' }),
      classifyCodingCliProcessSnapshot({ pid: 82, name: 'codex.exe', commandLine: 'codex.exe --ask-for-approval never "Private interactive prompt"' }),
      classifyCodingCliProcessSnapshot({ pid: 83, name: 'omp.exe', commandLine: 'omp.exe -p "Check session storage"' }),
      classifyCodingCliProcessSnapshot({ pid: 84, name: 'omp.exe', commandLine: 'omp.exe --goal=Improve-caching' }),
      classifyCodingCliProcessSnapshot({ pid: 85, name: 'codex.exe', commandLine: 'codex.exe exec --help' }),
      classifyCodingCliProcessSnapshot({ pid: 86, name: 'codex.exe', commandLine: 'codex.exe exec resume' }),
      classifyCodingCliProcessSnapshot({ pid: 87, name: 'claude.exe', commandLine: 'claude.exe -p --version' }),
      classifyCodingCliProcessSnapshot({ pid: 88, name: 'omp.exe', commandLine: 'omp.exe -p @secret.txt' }),
      classifyCodingCliProcessSnapshot({ pid: 89, name: 'claude.exe', commandLine: 'claude.exe "Fix the login flow"' }),
      classifyCodingCliProcessSnapshot({ pid: 90, name: 'codex.exe', commandLine: 'codex.exe exec "修复终端进程回收"' }),
    ]).toEqual([
      { agent: 'codex', pid: 80, parentPid: undefined, startedAtMs: undefined, explicitTaskSummary: 'Implement process activity' },
      { agent: 'claude', pid: 81, parentPid: undefined, startedAtMs: undefined, explicitTaskSummary: 'Review the API' },
      { agent: 'codex', pid: 82, parentPid: undefined, startedAtMs: undefined },
      { agent: 'omp', pid: 83, parentPid: undefined, startedAtMs: undefined, explicitTaskSummary: 'Check session storage' },
      { agent: 'omp', pid: 84, parentPid: undefined, startedAtMs: undefined, explicitTaskSummary: 'Improve-caching' },
      { agent: 'codex', pid: 85, parentPid: undefined, startedAtMs: undefined },
      { agent: 'codex', pid: 86, parentPid: undefined, startedAtMs: undefined },
      { agent: 'claude', pid: 87, parentPid: undefined, startedAtMs: undefined },
      { agent: 'omp', pid: 88, parentPid: undefined, startedAtMs: undefined },
      { agent: 'claude', pid: 89, parentPid: undefined, startedAtMs: undefined, explicitTaskSummary: 'Fix the login flow' },
      { agent: 'codex', pid: 90, parentPid: undefined, startedAtMs: undefined, explicitTaskSummary: '修复终端进程回收' },
    ])
    expect(associateCodingTasks([
      { agent: 'codex', pid: 81, explicitTaskSummary: 'Implement process activity' },
      { agent: 'claude', pid: 82, nativeTaskSummary: 'Native session title' },
      { agent: 'omp', pid: 83, nativeTaskSummary: 'Fallback title' },
      { agent: 'codex', pid: 84 },
    ])).toEqual([
      { agent: 'codex', pid: 81, taskSummary: 'Implement process activity' },
      { agent: 'claude', pid: 82, taskSummary: 'Native session title' },
      { agent: 'omp', pid: 83, taskSummary: 'Fallback title' },
      { agent: 'codex', pid: 84 },
    ])
  })

  it('normalizes task text and bounds the rendered summary by Unicode characters', () => {
    expect(summarizeCodingTask('  Fix\r\n\tthe   terminal\u0000today  ')).toBe('Fix the terminal today')
    const summary = summarizeCodingTask('界'.repeat(CODING_TASK_SUMMARY_MAX_CHARS + 10))
    expect([...summary]).toHaveLength(CODING_TASK_SUMMARY_MAX_CHARS)
    expect(summary.endsWith('…')).toBe(true)
    expect(summarizeCodingTask(appendTerminalContextToPrompt('Explain the failure', {
      tabId: 'tab', label: 'PowerShell 1', text: 'SECRET_CONTEXT', truncated: false,
    }))).toBe('Explain the failure')
  })
})
