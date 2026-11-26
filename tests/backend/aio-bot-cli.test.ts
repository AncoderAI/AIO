import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseBotCliArgs, requestBotControl } from '../../research/tauri-spike/bot-cli'

afterEach(() => vi.unstubAllGlobals())

describe('AIO Bot CLI', () => {
  it('allows a shell to stream a multiline prompt without passing shell delimiters', () => {
    expect(parseBotCliArgs(['send', 'worker', '--stdin', '--json'])).toEqual({
      command: 'send', args: { terminalId: 'worker', stdin: true }, json: true,
    })
    expect(parseBotCliArgs(['create', 'codex', '--stdin', '--model', 'gpt-5.6-codex', '--json'])).toEqual({
      command: 'create', args: { agent: 'codex', model: 'gpt-5.6-codex', stdin: true }, json: true,
    })
  })
  it('parses terminal lifecycle commands into bounded structured arguments', () => {
    expect(parseBotCliArgs(['list', '--json'])).toEqual({ command: 'list', args: {}, json: true })
    expect(parseBotCliArgs(['create', 'claude', '--model', 'claude-opus-4-5'])).toEqual({ command: 'create', args: { agent: 'claude', model: 'claude-opus-4-5' }, json: false })
    expect(parseBotCliArgs(['create', 'codex'])).toEqual({ command: 'create', args: { agent: 'codex' }, json: false })
    expect(parseBotCliArgs(['send', 'terminal-1', 'fix', 'the', 'test'])).toEqual({ command: 'send', args: { terminalId: 'terminal-1', prompt: 'fix the test' }, json: false })
    expect(parseBotCliArgs(['close', 'terminal-1'])).toEqual({ command: 'close', args: { terminalId: 'terminal-1' }, json: false })
    expect(parseBotCliArgs(['events', '--wait', '25000'])).toEqual({ command: 'events', args: { waitMs: 25000 }, json: false })
    expect(parseBotCliArgs(['report', 'done', 'tests', 'pass'])).toEqual({ command: 'report', args: { status: 'done', summary: 'tests pass' }, json: false })
  })

  it('rejects malformed or unsupported commands before contacting the host', () => {
    expect(() => parseBotCliArgs(['create', 'shell'])).toThrow(/omp, claude, or codex/)
    expect(() => parseBotCliArgs(['create', 'codex', '--model'])).toThrow(/valid model id/)
    expect(() => parseBotCliArgs(['create', 'codex', '--model', "bad\nmodel"])).toThrow(/valid model id/)
    expect(() => parseBotCliArgs(['create', 'claude', '--stdin'])).toThrow(/only for Codex/)
    expect(() => parseBotCliArgs(['send', 'terminal-1'])).toThrow(/prompt/)
    expect(() => parseBotCliArgs(['close', 'one', 'two'])).toThrow(/one terminal id/)
    expect(() => parseBotCliArgs(['events', '--wait', '25001'])).toThrow(/25000/)
  })

  it('sends an authenticated request to the loopback control API', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ terminalId: 'worker-1' }), { status: 201, headers: { 'content-type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)
    const parsed = parseBotCliArgs(['create', 'codex', '--model', 'gpt-5.6-codex'])
    if ('help' in parsed) throw new Error('Unexpected help')
    const result = await requestBotControl('http://127.0.0.1:12345', 'secret', parsed)
    expect(result).toEqual({ terminalId: 'worker-1' })
    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, init] = (fetchMock.mock.calls as unknown as [URL, RequestInit][])[0]
    expect(String(url)).toBe('http://127.0.0.1:12345/v1/terminals')
    expect(init).toMatchObject({ method: 'POST', headers: { authorization: 'Bearer secret', 'content-type': 'application/json' }, body: JSON.stringify({ agent: 'codex', model: 'gpt-5.6-codex' }) })

    const native = parseBotCliArgs(['create', 'codex', '--stdin'])
    if ('help' in native) throw new Error('Unexpected help')
    delete native.args.stdin
    native.args.initialPrompt = 'Inspect the tests.\nFix the failure.'
    await requestBotControl('http://127.0.0.1:12345', 'secret', native)
    const [, nativeInit] = (fetchMock.mock.calls as unknown as [URL, RequestInit][])[1]
    expect(nativeInit).toMatchObject({ method: 'POST', body: JSON.stringify({ agent: 'codex', initialPrompt: 'Inspect the tests.\nFix the failure.' }) })

    const send = parseBotCliArgs(['send', 'worker-1', 'fix', 'the', 'tests'])
    if ('help' in send) throw new Error('Unexpected help')
    await requestBotControl('http://127.0.0.1:12345', 'secret', send)
    const [sendUrl, sendInit] = (fetchMock.mock.calls as unknown as [URL, RequestInit][])[2]
    expect(String(sendUrl)).toBe('http://127.0.0.1:12345/v1/terminals/worker-1/input')
    expect(sendInit).toMatchObject({ method: 'POST', body: JSON.stringify({ data: 'fix the tests' }) })
  })
})
