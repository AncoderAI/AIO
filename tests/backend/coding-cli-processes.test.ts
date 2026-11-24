import { describe, expect, it } from 'vitest'
import { classifyCodingCliProcesses, commandArguments } from '../../electron/main/coding-cli-processes'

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
})
