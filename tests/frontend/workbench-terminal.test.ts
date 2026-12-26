// @vitest-environment node
import { expect, it } from 'vitest'
import { WorkbenchTerminal } from '../../src/lib/workbench-terminal'

it('keeps OSC 8 links through wrapped row merges and releases them with scrollback', async () => {
  const terminal = new WorkbenchTerminal({ cols: 40, rows: 5, scrollback: 3 })
  const write = (text: string) => new Promise<void>(resolve => terminal.write(text, resolve))
  const links = (terminal as unknown as {
    _core: { _oscLinkService: { getLinkData(id: number): { uri: string } | undefined } }
  })._core._oscLinkService
  const uri = 'https://example.com/release'
  try {
    await write('x'.repeat(42) + `\x1b]8;;${uri}\x07LINK\x1b]8;;\x07\r\nend`)
    const cell = terminal.buffer.active.getLine(1)?.getCell(2)
    const id = (cell as unknown as { extended: { urlId: number } }).extended.urlId
    expect(links.getLinkData(id)?.uri).toBe(uri)
    terminal.resize(90, 5)
    const moved = terminal.buffer.active.getLine(0)?.getCell(42)
    expect(moved?.getChars()).toBe('L')
    expect(moved).toMatchObject({ extended: { urlId: id } })
    expect(links.getLinkData(id)?.uri).toBe(uri)
    await write('\r\n'.repeat(12))
    expect(links.getLinkData(id)).toBeUndefined()
  } finally {
    terminal.dispose()
  }
})
