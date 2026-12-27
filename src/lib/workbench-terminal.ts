import { Terminal } from '@xterm/xterm'

// xterm 6.0 drops the URI when reflow deletes a wrapped row's last marker.
// Keep the marker on the logical line too, so normal scrollback eviction
// still releases the link. Remove this workaround once xterm handles reflow.
interface OscLinks {
  _dataByLinkId: Map<number, { lines: { line: number }[] }>
  addLineToLink(id: number, row: number): void
}

export class WorkbenchTerminal extends Terminal {
  override resize(cols: number, rows: number) {
    if (cols > this.cols && this.buffer.active.type === 'normal') {
      const links = (this as unknown as { _core?: { _oscLinkService?: OscLinks } })._core?._oscLinkService
      if (links?._dataByLinkId instanceof Map && typeof links.addLineToLink === 'function') {
        const buffer = this.buffer.normal
        for (const [id, entry] of links._dataByLinkId) {
          for (const marker of entry.lines) {
            let row = marker.line
            while (row > 0 && buffer.getLine(row)?.isWrapped) row--
            if (row !== marker.line) links.addLineToLink(id, row)
          }
        }
      }
    }
    super.resize(cols, rows)
  }
}
