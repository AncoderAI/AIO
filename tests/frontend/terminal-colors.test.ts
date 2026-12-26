// @vitest-environment node
import { Terminal } from '@xterm/xterm'
import { expect, it } from 'vitest'
import { createTerminalColorNormalizer } from '../../src/lib/terminal-colors'

it('renders short RGB colors across replay and live output boundaries', async () => {
  const terminal = new Terminal({ allowProposedApi: true })
  const normalize = createTerminalColorNormalizer()
  try {
    for (const char of '\x1b[1;38:2:12:34:56;48:2:200:40:40mX') terminal.write(normalize(char))
    await new Promise<void>((resolve) => terminal.write('\x1b[0m', resolve))
    const cell = terminal.buffer.active.getLine(0)?.getCell(0)
    expect(cell?.getBgColor()).toBe(0xc82828)
    expect(cell?.getFgColor()).toBe(0x0c2238)
    expect(cell?.isBold()).toBeTruthy()
  } finally {
    terminal.dispose()
  }
})

it('preserves explicit color spaces, indexed colors, plain text and other controls', () => {
  const normalize = createTerminalColorNormalizer()
  const text = '48:2:1:2:3\x1b[38:2::1:2:3;48:2:0:1:2:3m\x1b[48;2;1;2;3m\x1b[38:5:42m\x1b[2J'
  expect(normalize(text)).toBe(text)
  expect(normalize('\x1b[58:2:1')).toBe('')
  expect(createTerminalColorNormalizer()(':2:3m')).toBe(':2:3m')
  expect(normalize(':2:3m')).toBe('\x1b[58:2::1:2:3m')
})
