type Json = Record<string, unknown>

export interface GatewayProtocolUpstream {
  baseURL: string
  driver?: string
  openaiBaseURL?: string
}

export interface GatewayUpstreamRequest {
  url: string
  headers: Record<string, string>
  body: Json
  adapt(response: Response): Promise<Response>
}

type Dialect = 'anthropic' | 'chat' | 'responses'

const jsonHeaders = { 'content-type': 'application/json' }

function object(value: unknown): Json | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function endpoint(base: string, path: string): string {
  const url = new URL(base)
  const root = url.pathname.replace(/\/+$/, '')
  const suffix = path.startsWith('/v1/') && root.endsWith('/v1') ? path.slice(3) : path
  url.pathname = `${root}${suffix}`.replace(/\/{2,}/g, '/')
  return url.toString()
}

function requestDialect(path: string): Dialect {
  return /\/messages$/.test(path) ? 'anthropic' : /\/responses$/.test(path) ? 'responses' : 'chat'
}

function textBlocks(value: unknown): string {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  return value.flatMap((part) => {
    const row = object(part)
    return row && ['text', 'input_text', 'output_text'].includes(string(row.type) ?? '') && typeof row.text === 'string' ? [row.text] : []
  }).join('\n')
}

function anthropicContent(value: unknown): unknown[] {
  if (typeof value === 'string') return value ? [{ type: 'text', text: value }] : []
  if (!Array.isArray(value)) return []
  const blocks: unknown[] = []
  for (const part of value) {
    const row = object(part)
    if (!row) continue
    const type = string(row.type)
    if (type === 'text' || type === 'input_text' || type === 'output_text') {
      if (typeof row.text === 'string' && row.text) blocks.push({ type: 'text', text: row.text })
      continue
    }
    if (type === 'image_url' || type === 'input_image') {
      const image = object(row.image_url)
      const url = string(image?.url) ?? string(row.image_url)
      const match = url?.match(/^data:([^;]+);base64,(.+)$/)
      if (match) blocks.push({ type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } })
      else if (url) blocks.push({ type: 'image', source: { type: 'url', url } })
      continue
    }
    if (type === 'tool_result' || type === 'function_call_output') {
      blocks.push({ type: 'tool_result', tool_use_id: string(row.tool_use_id) ?? string(row.call_id) ?? '', content: string(row.content) ?? string(row.output) ?? '' })
      continue
    }
    if (type === 'tool_use' || type === 'function_call') {
      let input = row.input
      if (input === undefined && typeof row.arguments === 'string') {
        try { input = JSON.parse(row.arguments) } catch { input = {} }
      }
      blocks.push({ type: 'tool_use', id: string(row.id) ?? string(row.call_id) ?? '', name: string(row.name) ?? '', input: object(input) ?? {} })
    }
  }
  return blocks
}

function openAiContent(value: unknown): unknown {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  const rows: unknown[] = []
  for (const part of value) {
    const row = object(part)
    if (!row) continue
    if (row.type === 'text' || row.type === 'input_text' || row.type === 'output_text') {
      if (typeof row.text === 'string' && row.text) rows.push({ type: 'text', text: row.text })
      continue
    }
    if (row.type === 'image' && object(row.source)?.type === 'base64') {
      const source = object(row.source)!
      rows.push({ type: 'image_url', image_url: { url: `data:${source.media_type};base64,${source.data}` } })
    } else if (row.type === 'image' && object(row.source)?.type === 'url') {
      rows.push({ type: 'image_url', image_url: { url: object(row.source)?.url } })
    }
  }
  return rows.length === 1 && object(rows[0])?.type === 'text' ? object(rows[0])?.text : rows
}

function toolsForAnthropic(value: unknown): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.flatMap((tool) => {
    const row = object(tool)
    const fn = object(row?.function)
    const name = string(row?.name) ?? string(fn?.name)
    if (!name) return []
    return [{ name, description: string(row?.description) ?? string(fn?.description), input_schema: object(row?.input_schema) ?? object(fn?.parameters) ?? { type: 'object', properties: {} } }]
  })
}

function toolsForOpenAi(value: unknown): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.flatMap((tool) => {
    const row = object(tool)
    const name = string(row?.name)
    if (!name) return []
    return [{ type: 'function', function: { name, description: string(row?.description), parameters: object(row?.input_schema) ?? { type: 'object', properties: {} } } }]
  })
}

function toolChoiceForAnthropic(value: unknown): unknown {
  if (value === 'required') return { type: 'any' }
  if (value === 'auto') return { type: 'auto' }
  if (value === 'none' || value === undefined) return undefined
  const row = object(value)
  const fn = object(row?.function)
  const name = string(row?.name) ?? string(fn?.name)
  return name ? { type: 'tool', name } : value
}

function toolChoiceForOpenAi(value: unknown): unknown {
  if (typeof value === 'string' || value === undefined) return value
  const row = object(value)
  if (row?.type === 'any') return 'required'
  if (row?.type === 'auto') return 'auto'
  return row?.type === 'tool' && typeof row.name === 'string' ? { type: 'function', function: { name: row.name } } : value
}

function responsesInput(body: Json): Json[] {
  if (typeof body.input === 'string') return [{ role: 'user', content: body.input }]
  if (!Array.isArray(body.input)) return []
  const messages: Json[] = []
  for (const item of body.input) {
    const row = object(item)
    if (!row) continue
    if (row.type === 'function_call_output') messages.push({ role: 'tool', tool_call_id: string(row.call_id) ?? '', content: string(row.output) ?? '' })
    else if (row.type === 'function_call') messages.push({ role: 'assistant', content: '', tool_calls: [{ id: string(row.call_id) ?? string(row.id) ?? '', type: 'function', function: { name: string(row.name) ?? '', arguments: string(row.arguments) ?? '{}' } }] })
    else messages.push({ role: string(row.role) ?? 'user', content: openAiContent(row.content) })
  }
  return messages
}

function toOpenAiChat(body: Json, dialect: Dialect, model: string): Json {
  if (dialect === 'chat') return { ...body, model }
  if (dialect === 'responses') {
    return {
      model,
      messages: [...(body.instructions ? [{ role: 'system', content: String(body.instructions) }] : []), ...responsesInput(body)],
      stream: body.stream === true,
      ...(body.stream === true ? { stream_options: { include_usage: true } } : {}),
      tools: Array.isArray(body.tools) ? body.tools.map((tool) => {
        const row = object(tool) ?? {}
        return object(row.function) ? row : { type: 'function', function: { name: row.name, description: row.description, parameters: row.parameters } }
      }) : undefined,
      tool_choice: toolChoiceForOpenAi(body.tool_choice),
      max_tokens: body.max_output_tokens,
      temperature: body.temperature,
      top_p: body.top_p,
    }
  }
  const messages: Json[] = []
  if (body.system) messages.push({ role: 'system', content: textBlocks(body.system) })
  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    const row = object(message)
    if (!row) continue
    const blocks = anthropicContent(row.content)
    const toolResults = blocks.filter((block) => object(block)?.type === 'tool_result')
    if (toolResults.length) {
      for (const result of toolResults) messages.push({ role: 'tool', tool_call_id: object(result)?.tool_use_id, content: object(result)?.content })
    }
    const toolUses = blocks.filter((block) => object(block)?.type === 'tool_use')
    const content = blocks.filter((block) => !['tool_use', 'tool_result'].includes(string(object(block)?.type) ?? ''))
    if (!content.length && !toolUses.length) continue
    messages.push({
      role: row.role,
      content: openAiContent(content),
      ...(toolUses.length ? { tool_calls: toolUses.map((tool) => ({ id: object(tool)?.id, type: 'function', function: { name: object(tool)?.name, arguments: JSON.stringify(object(tool)?.input ?? {}) } })) } : {}),
    })
  }
  return { model, messages, stream: body.stream === true, max_tokens: body.max_tokens, temperature: body.temperature, top_p: body.top_p, stop: body.stop_sequences, tools: toolsForOpenAi(body.tools), tool_choice: toolChoiceForOpenAi(body.tool_choice) }
}

function toAnthropic(body: Json, dialect: Dialect, model: string): Json {
  if (dialect === 'anthropic') return { ...body, model }
  const source = dialect === 'responses' ? { ...body, messages: responsesInput(body), system: body.instructions, max_tokens: body.max_output_tokens } : body
  const system: string[] = []
  const messages: Json[] = []
  for (const message of Array.isArray(source.messages) ? source.messages : []) {
    const row = object(message)
    if (!row) continue
    if (row.role === 'system' || row.role === 'developer') {
      system.push(textBlocks(row.content))
      continue
    }
    if (row.role === 'tool') {
      messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: string(row.tool_call_id) ?? '', content: textBlocks(row.content) }] })
      continue
    }
    const content = anthropicContent(row.content)
    if (Array.isArray(row.tool_calls)) {
      for (const call of row.tool_calls) {
        const item = object(call)
        const fn = object(item?.function)
        let input: unknown = {}
        try { input = JSON.parse(string(fn?.arguments) ?? '{}') } catch { /* malformed arguments stay empty */ }
        content.push({ type: 'tool_use', id: string(item?.id) ?? '', name: string(fn?.name) ?? '', input })
      }
    }
    messages.push({ role: row.role === 'assistant' ? 'assistant' : 'user', content })
  }
  return {
    model,
    messages,
    system: system.length ? system.join('\n\n') : undefined,
    max_tokens: source.max_tokens ?? 4096,
    stream: source.stream === true,
    temperature: source.temperature,
    top_p: source.top_p,
    stop_sequences: source.stop,
    tools: toolsForAnthropic(source.tools),
    tool_choice: toolChoiceForAnthropic(source.tool_choice),
  }
}

function responseHeaders(response: Response, contentType = 'application/json'): Headers {
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  headers.set('content-type', contentType)
  return headers
}

function anthropicJsonToChat(value: Json): Json {
  const content = Array.isArray(value.content) ? value.content : []
  const text = content.filter((part) => object(part)?.type === 'text').map((part) => string(object(part)?.text) ?? '').join('')
  const toolCalls = content.filter((part) => object(part)?.type === 'tool_use').map((part) => {
    const row = object(part)!
    return { id: row.id, type: 'function', function: { name: row.name, arguments: JSON.stringify(row.input ?? {}) } }
  })
  return {
    id: value.id,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: value.model,
    choices: [{ index: 0, message: { role: 'assistant', content: text, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, finish_reason: value.stop_reason === 'tool_use' ? 'tool_calls' : value.stop_reason === 'max_tokens' ? 'length' : 'stop' }],
    usage: { prompt_tokens: object(value.usage)?.input_tokens ?? 0, completion_tokens: object(value.usage)?.output_tokens ?? 0, total_tokens: Number(object(value.usage)?.input_tokens ?? 0) + Number(object(value.usage)?.output_tokens ?? 0) },
  }
}

function chatJsonToAnthropic(value: Json): Json {
  const choice = object(Array.isArray(value.choices) ? value.choices[0] : undefined) ?? {}
  const message = object(choice.message) ?? {}
  const content: unknown[] = []
  if (message.content) content.push({ type: 'text', text: textBlocks(message.content) })
  for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    const row = object(call) ?? {}
    const fn = object(row.function) ?? {}
    let input: unknown = {}
    try { input = JSON.parse(string(fn.arguments) ?? '{}') } catch { /* malformed arguments stay empty */ }
    content.push({ type: 'tool_use', id: row.id, name: fn.name, input })
  }
  const usage = object(value.usage) ?? {}
  return { id: value.id, type: 'message', role: 'assistant', model: value.model, content, stop_reason: choice.finish_reason === 'tool_calls' ? 'tool_use' : choice.finish_reason === 'length' ? 'max_tokens' : 'end_turn', stop_sequence: null, usage: { input_tokens: usage.prompt_tokens ?? 0, output_tokens: usage.completion_tokens ?? 0 } }
}

function chatJsonToResponses(value: Json): Json {
  const choice = object(Array.isArray(value.choices) ? value.choices[0] : undefined) ?? {}
  const message = object(choice.message) ?? {}
  const output: unknown[] = []
  if (message.content) output.push({ id: `msg_${value.id ?? ''}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: textBlocks(message.content), annotations: [] }] })
  for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    const row = object(call) ?? {}
    const fn = object(row.function) ?? {}
    output.push({ type: 'function_call', id: row.id, call_id: row.id, name: fn.name, arguments: fn.arguments, status: 'completed' })
  }
  const usage = object(value.usage) ?? {}
  return { id: value.id, object: 'response', status: 'completed', model: value.model, output, usage: { input_tokens: usage.prompt_tokens ?? 0, output_tokens: usage.completion_tokens ?? 0, total_tokens: usage.total_tokens ?? 0 } }
}

function anthropicJsonToResponses(value: Json): Json {
  return chatJsonToResponses(anthropicJsonToChat(value))
}

async function adaptJson(response: Response, from: Dialect, to: Dialect): Promise<Response> {
  if (!response.ok || from === to) return response
  const value = object(await response.json()) ?? {}
  const converted = from === 'anthropic'
    ? to === 'chat' ? anthropicJsonToChat(value) : anthropicJsonToResponses(value)
    : to === 'anthropic' ? chatJsonToAnthropic(value) : chatJsonToResponses(value)
  return new Response(JSON.stringify(converted), { status: response.status, statusText: response.statusText, headers: responseHeaders(response) })
}

function sse(response: Response, convert: (event: string, value: Json | '[DONE]') => Array<{ event?: string; value: unknown }>): Response {
  if (!response.body) return response
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let buffer = ''
  const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer = (buffer + decoder.decode(chunk, { stream: true })).replace(/\r\n/g, '\n')
      let boundary = buffer.indexOf('\n\n')
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const event = block.split('\n').find((line) => line.startsWith('event:'))?.slice(6).trim() ?? ''
        const data = block.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n')
        if (data) {
          try {
            const value = data === '[DONE]' ? data : JSON.parse(data)
            for (const row of convert(event, value)) {
              const payload = row.value === '[DONE]' ? '[DONE]' : JSON.stringify(row.value)
              controller.enqueue(encoder.encode(`${row.event ? `event: ${row.event}\n` : ''}data: ${payload}\n\n`))
            }
          } catch { controller.enqueue(encoder.encode(`${block}\n\n`)) }
        }
        boundary = buffer.indexOf('\n\n')
      }
    },
    flush(controller) {
      if (buffer) controller.enqueue(encoder.encode(buffer))
      for (const row of convert('', '[DONE]')) {
        if (row.event) controller.enqueue(encoder.encode(`event: ${row.event}\ndata: ${JSON.stringify(row.value)}\n\n`))
      }
    },
  }))
  return new Response(stream, { status: response.status, statusText: response.statusText, headers: responseHeaders(response, 'text/event-stream') })
}

function anthropicStreamToChat(response: Response, responses: boolean): Response {
  let id = ''
  let model = ''
  let textStarted = false
  return sse(response, (event, value) => {
    if (value === '[DONE]') return []
    const type = string(value.type) ?? event
    if (type === 'message_start') {
      const message = object(value.message) ?? {}
      id = string(message.id) ?? id
      model = string(message.model) ?? model
      return responses ? [{ event: 'response.created', value: { type: 'response.created', response: { id, object: 'response', status: 'in_progress', model, output: [] } } }] : []
    }
    if (type === 'content_block_start' && object(value.content_block)?.type === 'tool_use') {
      const block = object(value.content_block)!
      if (responses) return [{ event: 'response.output_item.added', value: { type: 'response.output_item.added', output_index: value.index, item: { type: 'function_call', id: block.id, call_id: block.id, name: block.name, arguments: '', status: 'in_progress' } } }]
      return [{ value: { id, object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: { tool_calls: [{ index: value.index, id: block.id, type: 'function', function: { name: block.name, arguments: '' } }] }, finish_reason: null }] } }]
    }
    if (type === 'content_block_delta') {
      const delta = object(value.delta) ?? {}
      if (delta.type === 'text_delta') {
        if (responses && !textStarted) {
          textStarted = true
          return [
            { event: 'response.output_item.added', value: { type: 'response.output_item.added', output_index: value.index, item: { id: `msg_${id}`, type: 'message', role: 'assistant', status: 'in_progress', content: [] } } },
            { event: 'response.content_part.added', value: { type: 'response.content_part.added', output_index: value.index, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } } },
            { event: 'response.output_text.delta', value: { type: 'response.output_text.delta', output_index: value.index, content_index: 0, delta: delta.text } },
          ]
        }
        return responses
        ? [{ event: 'response.output_text.delta', value: { type: 'response.output_text.delta', output_index: value.index, content_index: 0, delta: delta.text } }]
        : [{ value: { id, object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: { content: delta.text }, finish_reason: null }] } }]
      }
      if (delta.type === 'input_json_delta') return responses
        ? [{ event: 'response.function_call_arguments.delta', value: { type: 'response.function_call_arguments.delta', output_index: value.index, delta: delta.partial_json } }]
        : [{ value: { id, object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: { tool_calls: [{ index: value.index, function: { arguments: delta.partial_json } }] }, finish_reason: null }] } }]
    }
    if (type === 'message_stop') return responses
      ? [{ event: 'response.completed', value: { type: 'response.completed', response: { id, object: 'response', status: 'completed', model } } }]
      : [{ value: { id, object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] } }, { value: '[DONE]' }]
    return []
  })
}

function chatStreamToAnthropic(response: Response): Response {
  let started = false
  let textStarted = false
  const toolIndexes = new Set<number>()
  return sse(response, (_event, value) => {
    if (value === '[DONE]') return []
    const choice = object(Array.isArray(value.choices) ? value.choices[0] : undefined)
    const delta = object(choice?.delta) ?? {}
    const rows: Array<{ event?: string; value: unknown }> = []
    if (!started) {
      started = true
      rows.push({ event: 'message_start', value: { type: 'message_start', message: { id: value.id, type: 'message', role: 'assistant', model: value.model, content: [], stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } } } })
    }
    if (typeof delta.content === 'string') {
      if (!textStarted) { textStarted = true; rows.push({ event: 'content_block_start', value: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } }) }
      rows.push({ event: 'content_block_delta', value: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: delta.content } } })
    }
    for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      const row = object(call) ?? {}
      const fn = object(row.function) ?? {}
      const index = typeof row.index === 'number' ? row.index + 1 : toolIndexes.size + 1
      if (!toolIndexes.has(index)) {
        toolIndexes.add(index)
        rows.push({ event: 'content_block_start', value: { type: 'content_block_start', index, content_block: { type: 'tool_use', id: row.id, name: fn.name, input: {} } } })
      }
      if (typeof fn.arguments === 'string' && fn.arguments) rows.push({ event: 'content_block_delta', value: { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: fn.arguments } } })
    }
    if (choice?.finish_reason) {
      if (textStarted) rows.push({ event: 'content_block_stop', value: { type: 'content_block_stop', index: 0 } })
      for (const index of toolIndexes) rows.push({ event: 'content_block_stop', value: { type: 'content_block_stop', index } })
      rows.push({ event: 'message_delta', value: { type: 'message_delta', delta: { stop_reason: choice.finish_reason === 'tool_calls' ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 0 } } })
      rows.push({ event: 'message_stop', value: { type: 'message_stop' } })
    }
    return rows
  })
}

function chatStreamToResponses(response: Response): Response {
  let id = ''
  let model = ''
  let created = false
  let textStarted = false
  let text = ''
  let finished = false
  let completed = false
  let usage: Json | undefined
  const output: Json[] = []
  const tools = new Map<number, { id?: unknown; name?: unknown; arguments: string }>()
  return sse(response, (_event, value) => {
    if (value === '[DONE]') {
      if (!finished || completed) return []
      completed = true
      return [{ event: 'response.completed', value: { type: 'response.completed', response: {
        id, object: 'response', status: 'completed', model, output, usage,
      } } }]
    }
    // Chat providers may send usage in a separate chunk after finish_reason.
    const counts = object(value.usage)
    if (counts) usage = {
      input_tokens: counts.prompt_tokens, output_tokens: counts.completion_tokens,
      total_tokens: counts.total_tokens, input_tokens_details: counts.prompt_tokens_details,
    }
    id = string(value.id) ?? id
    model = string(value.model) ?? model
    const choice = object(Array.isArray(value.choices) ? value.choices[0] : undefined)
    const delta = object(choice?.delta) ?? {}
    const rows: Array<{ event?: string; value: unknown }> = []
    if (!created) {
      created = true
      rows.push({ event: 'response.created', value: { type: 'response.created', response: { id, object: 'response', status: 'in_progress', model, output: [] } } })
    }
    if (typeof delta.content === 'string') {
      text += delta.content
      if (!textStarted) {
        textStarted = true
        rows.push({ event: 'response.output_item.added', value: { type: 'response.output_item.added', output_index: 0, item: { id: `msg_${id}`, type: 'message', role: 'assistant', status: 'in_progress', content: [] } } })
        rows.push({ event: 'response.content_part.added', value: { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } } })
      }
      rows.push({ event: 'response.output_text.delta', value: { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: delta.content } })
    }
    for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      const row = object(call) ?? {}
      const fn = object(row.function) ?? {}
      const index = typeof row.index === 'number' ? row.index + (textStarted ? 1 : 0) : tools.size + (textStarted ? 1 : 0)
      const existing = tools.get(index)
      if (!existing) {
        const tool = { id: row.id, name: fn.name, arguments: '' }
        tools.set(index, tool)
        rows.push({ event: 'response.output_item.added', value: { type: 'response.output_item.added', output_index: index, item: { type: 'function_call', id: tool.id, call_id: tool.id, name: tool.name, arguments: '', status: 'in_progress' } } })
      } else if (row.id !== undefined) existing.id = row.id
      if (fn.name !== undefined) tools.get(index)!.name = fn.name
      if (typeof fn.arguments === 'string' && fn.arguments) {
        tools.get(index)!.arguments += fn.arguments
        rows.push({ event: 'response.function_call_arguments.delta', value: { type: 'response.function_call_arguments.delta', output_index: index, delta: fn.arguments } })
      }
    }
    if (choice?.finish_reason && !finished) {
      finished = true
      if (textStarted) {
        const part = { type: 'output_text', text, annotations: [] }
        rows.push({ event: 'response.output_text.done', value: { type: 'response.output_text.done', output_index: 0, content_index: 0, text } })
        rows.push({ event: 'response.content_part.done', value: { type: 'response.content_part.done', output_index: 0, content_index: 0, part } })
        output[0] = { id: `msg_${id}`, type: 'message', role: 'assistant', status: 'completed', content: [part] }
      }
      for (const [index, tool] of tools) {
        output[index] = { type: 'function_call', id: tool.id, call_id: tool.id, name: tool.name, arguments: tool.arguments, status: 'completed' }
      }
      output.forEach((item, index) => {
        rows.push({ event: 'response.output_item.done', value: { type: 'response.output_item.done', output_index: index, item } })
      })
    }
    return rows
  })
}

export function upstreamRequest(path: string, body: Json, upstream: GatewayProtocolUpstream, model: string, apiKey: string): GatewayUpstreamRequest {
  const incoming = requestDialect(path)
  const anthropic = upstream.driver === 'anthropic-compatible' && (incoming === 'anthropic' || !upstream.openaiBaseURL)
  const outgoing: Dialect = anthropic ? 'anthropic' : 'chat'
  const targetBase = anthropic ? upstream.baseURL : upstream.openaiBaseURL ?? upstream.baseURL
  const targetPath = anthropic ? '/v1/messages' : '/v1/chat/completions'
  const requestBody = anthropic ? toAnthropic(body, incoming, model) : toOpenAiChat(body, incoming, model)
  const headers = anthropic
    ? { ...jsonHeaders, ...(apiKey ? { 'x-api-key': apiKey } : {}), 'anthropic-version': '2023-06-01' }
    : { ...jsonHeaders, ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) }
  return {
    url: endpoint(targetBase, targetPath),
    headers,
    body: requestBody,
    adapt: async (response) => {
      if (!response.ok || incoming === outgoing) return response
      const contentType = response.headers.get('content-type') ?? ''
      const streaming = contentType.includes('text/event-stream') || requestBody.stream === true
      if (!streaming) return adaptJson(response, outgoing, incoming)
      if (outgoing === 'anthropic') return anthropicStreamToChat(response, incoming === 'responses')
      if (incoming === 'anthropic') return chatStreamToAnthropic(response)
      return chatStreamToResponses(response)
    },
  }
}
