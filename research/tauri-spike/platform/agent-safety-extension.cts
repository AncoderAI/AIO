import { localCliReviewer, needsReview, reviewOperation } from './agent-review'
import { scopedCommand, insideWorkspace, safetyMessage } from './agent-safety'

interface ToolCall {
  toolName: string
  input: { command?: string; path?: string; cwd?: string; workingDirectory?: string }
}

interface ExtensionApi {
  on(name: 'tool_call', handler: (event: ToolCall, context: { cwd: string; model?: { id?: string }; signal?: AbortSignal }) => Promise<{ block: true; reason: string } | undefined>): void
}

async function denyTool(name: string, input: ToolCall['input'], cwd: string, model?: string, signal?: AbortSignal): Promise<boolean> {
  if (!input || typeof input !== 'object') return true
  if (/^(bash|powershell|shell|exec)$/i.test(name) && typeof input.command !== 'string') return true
  const directory = input.workingDirectory ?? input.cwd
  if (directory && !await insideWorkspace(cwd, directory)) return true
  if (/^(?:write|edit|delete|write_file|edit_file|multiedit)$/i.test(name)) {
    const path = input.path ?? (input as { file_path?: string }).file_path
    if (!path || !await insideWorkspace(cwd, path)) return true
  }
  if (typeof input.command === 'string') {
    const check = await scopedCommand(cwd, input.command, directory)
    if (check.reason) return true
    if (needsReview(check.command)) {
      if (!await reviewOperation('Run command', check.command, model, signal, localCliReviewer(model))) return true
      if (check.command !== input.command && (await scopedCommand(cwd, input.command, directory)).reason) return true
    }
  }
  return false
}

function install(api: ExtensionApi) {
  const root = process.cwd()
  api.on('tool_call', async (event, context) => {
    try {
      if (!await denyTool(event.toolName, event.input, root, context?.model?.id, context?.signal)) return
    } catch { /* reject malformed or inaccessible targets */ }
    return { block: true, reason: safetyMessage }
  })
}

async function claudeHook() {
  let raw = ''
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    raw += chunk
    if (raw.length > 4 * 1024 * 1024) throw new Error('oversize')
  }
  const event = JSON.parse(raw)
  if (await denyTool(event.tool_name, event.tool_input, process.cwd(), event.model ?? process.env.AIO_EXECUTION_MODEL)) throw new Error('denied')
}

if (require.main === module && process.argv[2] === '--claude-hook') {
  void claudeHook().catch(() => {
    console.error(safetyMessage)
    process.exitCode = 2
  })
}

export = install
