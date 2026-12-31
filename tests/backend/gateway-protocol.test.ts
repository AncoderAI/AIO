import { describe, expect, it } from 'vitest'
import { upstreamRequest } from '../../research/tauri-spike/gateway/gateway-protocol'

function jsonResponse(value: unknown) {
  return new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json', 'x-fixture': 'yes' } })
}

function eventResponse(events: Array<[string, unknown]>) {
  const text = events.map(([event, value]) => `event: ${event}\ndata: ${JSON.stringify(value)}\n\n`).join('')
  return new Response(text, { headers: { 'content-type': 'text/event-stream' } })
}

async function events(response: Response) {
  const rows: Array<{ event?: string; data: unknown }> = []
  for (const block of (await response.text()).split('\n\n').filter(Boolean)) {
    const event = block.split('\n').find((line) => line.startsWith('event:'))?.slice(6).trim()
    const data = block.split('\n').find((line) => line.startsWith('data:'))?.slice(5).trim()
    if (data) rows.push({ ...(event ? { event } : {}), data: data === '[DONE]' ? data : JSON.parse(data) })
  }
  return rows
}

describe('native gateway protocol', () => {
  it('passes Anthropic messages to Anthropic-compatible providers with native auth', async () => {
    const request = upstreamRequest('/v1/messages', {
      model: 'route', max_tokens: 32, messages: [{ role: 'user', content: 'hello' }],
    }, { baseURL: 'https://api.deepseek.com/anthropic', driver: 'anthropic-compatible' }, 'deepseek-chat', 'secret')
    expect(request.url).toBe('https://api.deepseek.com/anthropic/v1/messages')
    expect(request.headers).toMatchObject({ 'x-api-key': 'secret', 'anthropic-version': '2023-06-01' })
    expect(request.body).toMatchObject({ model: 'deepseek-chat', max_tokens: 32 })
    const response = jsonResponse({ type: 'message', content: [{ type: 'text', text: 'done' }] })
    expect(await request.adapt(response)).toBe(response)
  })

  it('converts OpenAI chat messages, images and tools to Anthropic', async () => {
    const request = upstreamRequest('/v1/chat/completions', {
      model: 'route', stream: false,
      messages: [
        { role: 'system', content: 'policy' },
        { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }, { type: 'image_url', image_url: { url: 'https://example.test/image.png' } }] },
        { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: 'file' },
      ],
      tools: [{ type: 'function', function: { name: 'read', description: 'Read', parameters: { type: 'object' } } }],
      tool_choice: { type: 'function', function: { name: 'read' } },
    }, { baseURL: 'https://anthropic.example/v1', driver: 'anthropic-compatible' }, 'claude-model', 'key')
    expect(request.url).toBe('https://anthropic.example/v1/messages')
    expect(request.body).toMatchObject({ model: 'claude-model', system: 'policy', tools: [{ name: 'read', description: 'Read', input_schema: { type: 'object' } }], tool_choice: { type: 'tool', name: 'read' } })
    expect(request.body.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }, { type: 'image', source: { type: 'url', url: 'https://example.test/image.png' } }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'read', input: { path: 'a' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'file' }] },
    ])
    const adapted = await request.adapt(jsonResponse({
      id: 'msg_1', type: 'message', model: 'claude-model', stop_reason: 'tool_use',
      content: [{ type: 'text', text: 'checking' }, { type: 'tool_use', id: 'tool_1', name: 'read', input: { path: 'b' } }],
      usage: { input_tokens: 2, output_tokens: 3 },
    }))
    expect(await adapted.json()).toMatchObject({
      object: 'chat.completion',
      choices: [{ message: { content: 'checking', tool_calls: [{ id: 'tool_1', function: { name: 'read', arguments: '{"path":"b"}' } }] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
    })
  })

  it('uses an OpenAI mirror for OpenAI callers on an Anthropic-compatible provider', async () => {
    const request = upstreamRequest('/v1/chat/completions', {
      model: 'route', max_tokens: 12, messages: [{ role: 'user', content: 'hi' }],
    }, {
      baseURL: 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic',
      driver: 'anthropic-compatible',
      openaiBaseURL: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    }, 'qwen', 'token')
    expect(request.url).toBe('https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions')
    expect(request.headers.authorization).toBe('Bearer token')
    expect(request.body).toMatchObject({ model: 'qwen', max_tokens: 12, messages: [{ role: 'user', content: 'hi' }] })
    const response = jsonResponse({
      id: 'chat_1', model: 'qwen', choices: [{ message: { role: 'assistant', content: 'answer' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 5 },
    })
    expect(await request.adapt(response)).toBe(response)
  })

  it('converts Anthropic callers through an OpenAI-compatible provider', async () => {
    const request = upstreamRequest('/v1/messages', {
      model: 'route', system: 'system', max_tokens: 12,
      messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool_1', content: 'ok' }, { type: 'text', text: 'continue' }] }],
      tools: [{ name: 'read', input_schema: { type: 'object' } }],
      tool_choice: { type: 'any' },
    }, { baseURL: 'https://openai.example/v1', driver: 'openai-compatible' }, 'qwen', 'token')
    expect(request.body).toMatchObject({
      model: 'qwen', max_tokens: 12, tool_choice: 'required',
      messages: [{ role: 'system', content: 'system' }, { role: 'tool', tool_call_id: 'tool_1', content: 'ok' }, { role: 'user', content: 'continue' }],
      tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }],
    })
    const adapted = await request.adapt(jsonResponse({ id: 'chat_1', model: 'qwen', choices: [{ message: { role: 'assistant', content: 'answer' }, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 5 } }))
    expect(await adapted.json()).toMatchObject({ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'answer' }], stop_reason: 'end_turn', usage: { input_tokens: 4, output_tokens: 5 } })
  })

  it('converts Responses input and output through OpenAI chat', async () => {
    const request = upstreamRequest('/v1/responses', {
      model: 'route', instructions: 'policy', max_output_tokens: 64,
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'inspect' }] },
        { type: 'function_call_output', call_id: 'call_1', output: 'done' },
      ],
      tools: [{ type: 'function', name: 'read', description: 'Read', parameters: { type: 'object' } }],
    }, { baseURL: 'https://openai.example/v1', driver: 'openai-compatible' }, 'model-a', 'key')
    expect(request.url).toBe('https://openai.example/v1/chat/completions')
    expect(request.body).toMatchObject({
      model: 'model-a', max_tokens: 64,
      messages: [{ role: 'system', content: 'policy' }, { role: 'user', content: 'inspect' }, { role: 'tool', tool_call_id: 'call_1', content: 'done' }],
    })
    const adapted = await request.adapt(jsonResponse({
      id: 'chat_2', model: 'model-a', choices: [{ message: { content: 'result', tool_calls: [{ id: 'call_2', function: { name: 'write', arguments: '{}' } }] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 6, completion_tokens: 7, total_tokens: 13 },
    }))
    expect(await adapted.json()).toMatchObject({
      object: 'response', status: 'completed',
      output: [
        { type: 'message', content: [{ type: 'output_text', text: 'result' }] },
        { type: 'function_call', call_id: 'call_2', name: 'write', arguments: '{}' },
      ],
      usage: { input_tokens: 6, output_tokens: 7, total_tokens: 13 },
    })
  })

  it('translates Anthropic text and tool streaming to OpenAI chat events', async () => {
    const request = upstreamRequest('/v1/chat/completions', { model: 'route', stream: true, messages: [{ role: 'user', content: 'go' }] }, { baseURL: 'https://anthropic.example', driver: 'anthropic-compatible' }, 'claude', 'key')
    const response = eventResponse([
      ['message_start', { type: 'message_start', message: { id: 'msg_s', model: 'claude' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'A' } }],
      ['content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tool_1', name: 'read', input: {} } }],
      ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"a"}' } }],
      ['message_stop', { type: 'message_stop' }],
    ])
    const rows = await events(await request.adapt(response))
    expect(rows.map((row) => row.data)).toEqual(expect.arrayContaining([
      expect.objectContaining({ choices: [expect.objectContaining({ delta: { content: 'A' } })] }),
      expect.objectContaining({ choices: [expect.objectContaining({ delta: { tool_calls: [expect.objectContaining({ id: 'tool_1' })] } })] }),
      '[DONE]',
    ]))
  })

  it('translates OpenAI chat text and tool streaming to Anthropic events', async () => {
    const request = upstreamRequest('/v1/messages', { model: 'route', stream: true, messages: [{ role: 'user', content: 'go' }] }, { baseURL: 'https://openai.example/v1' }, 'model', 'key')
    const response = new Response([
      `data: ${JSON.stringify({ id: 'chat_s', model: 'model', choices: [{ delta: { content: 'A' }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ id: 'chat_s', model: 'model', choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read', arguments: '{"path":' } }] }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ id: 'chat_s', model: 'model', choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a"}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`,
      'data: [DONE]\n\n',
    ].join(''), { headers: { 'content-type': 'text/event-stream' } })
    const rows = await events(await request.adapt(response))
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'message_start' }),
      expect.objectContaining({ event: 'content_block_delta', data: expect.objectContaining({ delta: { type: 'text_delta', text: 'A' } }) }),
      expect.objectContaining({ event: 'content_block_start', data: expect.objectContaining({ content_block: expect.objectContaining({ id: 'call_1', name: 'read' }) }) }),
      expect.objectContaining({ event: 'content_block_delta', data: expect.objectContaining({ delta: { type: 'input_json_delta', partial_json: '"a"}' } }) }),
      expect.objectContaining({ event: 'message_stop' }),
    ]))
  })

  it('preserves text and tool lifecycle when translating chat streaming to Responses', async () => {
    const request = upstreamRequest('/v1/responses', { model: 'route', stream: true, input: 'go' }, {
      baseURL: 'https://api.deepseek.com/anthropic', driver: 'anthropic-compatible', openaiBaseURL: 'https://api.deepseek.com/v1',
    }, 'deepseek-chat', 'key')
    expect(request.url).toBe('https://api.deepseek.com/v1/chat/completions')
    const response = new Response([
      `data: ${JSON.stringify({ id: 'chat_r', model: 'deepseek-chat', choices: [{ delta: { content: 'A' }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ id: 'chat_r', model: 'deepseek-chat', choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read', arguments: '{"path":' } }] }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ id: 'chat_r', model: 'deepseek-chat', choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a"}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`,
      'data: [DONE]\n\n',
    ].join(''), { headers: { 'content-type': 'text/event-stream' } })
    const rows = await events(await request.adapt(response))
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'response.output_text.delta', data: expect.objectContaining({ delta: 'A' }) }),
      expect.objectContaining({ event: 'response.output_item.added', data: expect.objectContaining({ item: expect.objectContaining({ type: 'function_call', call_id: 'call_1' }) }) }),
      expect.objectContaining({ event: 'response.function_call_arguments.delta', data: expect.objectContaining({ delta: '"a"}' }) }),
      expect.objectContaining({ event: 'response.output_item.done', data: expect.objectContaining({ item: expect.objectContaining({ type: 'function_call', arguments: '{"path":"a"}' }) }) }),
      expect.objectContaining({ event: 'response.completed' }),
    ]))
    expect(rows.some((row) => row.data === '[DONE]')).toBe(false)
  })

  it('preserves upstream errors without translating them', async () => {
    const request = upstreamRequest('/v1/messages', { model: 'route', messages: [] }, { baseURL: 'https://openai.example/v1' }, 'model', 'key')
    const response = new Response('{"error":"rate limit"}', { status: 429, headers: { 'content-type': 'application/json' } })
    expect(await request.adapt(response)).toBe(response)
  })

  it('retains text and trailing token counts in the completed Responses event', async () => {
    const request = upstreamRequest('/v1/responses', { stream: true, input: 'go' }, { baseURL: 'http://localhost/v1' }, 'model', '')
    const body = [
      { id: 'chat_1', model: 'model', choices: [{ delta: { content: 'hello' }, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } },
    ].map((row) => `data: ${JSON.stringify(row)}\r\n\r\n`).join('')
    const rows = await events(await request.adapt(new Response(`${body}data: [DONE]\n\n`)))
    expect(rows.filter((row) => row.event === 'response.completed')).toMatchObject([{
      data: { response: { output: [{ content: [{ text: 'hello' }] }], usage: { input_tokens: 7, output_tokens: 2 } } },
    }])
  })

  it('omits authorization headers for local providers without a key', () => {
    const openai = upstreamRequest('/v1/chat/completions', { messages: [] }, { baseURL: 'http://127.0.0.1:9000/v1' }, 'local', '')
    const anthropic = upstreamRequest('/v1/messages', { messages: [] }, { baseURL: 'http://127.0.0.1:9001', driver: 'anthropic-compatible' }, 'local', '')
    expect(openai.headers).not.toHaveProperty('authorization')
    expect(anthropic.headers).not.toHaveProperty('x-api-key')
  })
})
