function schemaPrefix(input: string): string {
  let depth = 0
  if (input.startsWith('{')) {
    for (const token of input.matchAll(/"(?:[^"\\]|\\.)*"|[{}]/g)) {
      if (token[0] === '{') depth++
      if (token[0] !== '}' || --depth !== 0) continue
      const schema = input.slice(0, token.index + 1)
      if (input.length > schema.length && !/\s/.test(input[schema.length])) break
      try { JSON.parse(schema) } catch { break }
      return schema
    }
  }
  throw new TypeError('Expected a JSON object for --json-schema')
}

/** Parse only the option prefix. The remaining text goes verbatim to stream-json. */
export function parseClaudeCommand(command: string) {
  const flags: string[] = []
  let prompt = command.trimStart()
  while (prompt.startsWith('-')) {
    if (/^--\s/.test(prompt)) {
      prompt = prompt.slice(3)
      break
    }
    const match = /^(--agent|--effort|--max-budget-usd|--max-turns|--json-schema)\s+/.exec(prompt)
    if (!match) throw new TypeError('Unknown or incomplete Claude Code option')
    const [, flag] = match
    prompt = prompt.slice(match[0].length)
    const value = flag === '--json-schema' ? schemaPrefix(prompt) : /^\S+/.exec(prompt)?.[0] ?? ''
    const valid = flag === '--agent' ? /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,255}$/.test(value)
      : flag === '--effort' ? /^(low|medium|high|xhigh|max)$/.test(value)
      : flag === '--max-turns' ? /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))
      : flag === '--json-schema' || (/^\d+(?:\.\d+)?$/.test(value) && Number.isFinite(Number(value)) && Number(value) > 0)
    if (!valid || flags.includes(flag)) throw new TypeError(`Invalid or duplicate Claude Code option: ${flag}`)
    flags.push(flag, value)
    prompt = prompt.slice(value.length).trimStart()
  }
  const nativeCommand = /^\/(?:context|list-agents)$|^\/compact(?:\s|$)|^\/goal\s+\S/.test(prompt.trim())
  if (!nativeCommand && (!flags.length || !prompt.trim() || prompt.trimStart().startsWith('/'))) {
    throw new TypeError('Expected /context, /list-agents, /compact [instructions], /goal objective, or Claude Code options and a prompt')
  }
  return { flags, prompt, nativeCommand }
}

export function claudeFeatures(operation: string): string[] {
  const features: string[] = []
  let parsed: ReturnType<typeof parseClaudeCommand>
  try { parsed = parseClaudeCommand(operation) } catch { return features }
  const { flags, prompt, nativeCommand } = parsed
  for (let i = 0; i < flags.length; i += 2) {
    if (flags[i] === '--agent') features.push('Agent')
    if (flags[i] === '--effort') features.push(`Thinking · ${flags[i + 1]}`)
    if (flags[i] === '--json-schema') features.push('JSON Schema')
    if (flags[i] === '--max-turns') features.push(`Turns ≤${flags[i + 1]}`)
  }
  if (nativeCommand) {
    const name = prompt.trim().slice(1).split(/\s/, 1)[0]
    features.push(name === 'goal' ? 'Goal' : name)
  }
  return features
}
