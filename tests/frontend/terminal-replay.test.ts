import { describe, expect, it } from 'vitest'
import { TerminalReplayBuffer } from '../../src/lib/terminal-replay'

describe('TerminalReplayBuffer', () => {
  it('replays worker output and a fast exit without crossing terminal ids', () => {
    const buffer = new TerminalReplayBuffer()
    buffer.remember({ terminalId: 'worker-a', data: 'first ' })
    buffer.remember({ terminalId: 'worker-b', data: 'other' })
    buffer.remember({ terminalId: 'worker-a', data: 'screen' })
    buffer.remember({ terminalId: 'worker-a', exitCode: 9 })
    buffer.pause('worker-a')

    expect(buffer.shouldForward('worker-a')).toBe(false)
    expect(buffer.shouldForward('worker-b')).toBe(true)
    expect(buffer.adopt('worker-a')).toEqual({
      data: 'first screen',
      exit: { terminalId: 'worker-a', exitCode: 9 },
    })
    expect(buffer.shouldForward('worker-a')).toBe(true)
    expect(buffer.adopt('worker-b')).toEqual({ data: 'other' })
  })

  it('discards replay for a terminal created by the renderer', () => {
    const buffer = new TerminalReplayBuffer()
    buffer.remember({ terminalId: 'interactive', data: 'prompt' })
    buffer.finishRendererCreate('interactive')
    buffer.remember({ terminalId: 'interactive', data: 'later' })

    expect(buffer.adopt('interactive')).toEqual({ data: '' })
  })
})
