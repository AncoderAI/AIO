// xterm 6 expects a color-space slot even in the short RGB form (48:2:r:g:b).
// Keep incomplete CSI parameters per terminal across replay and live writes.
export function createTerminalColorNormalizer() {
  let pending = ''
  return (chunk: string) => {
    const data = pending + chunk
    // biome-ignore lint/suspicious/noControlCharactersInRegex: ESC and CSI introduce terminal controls.
    const tail = /(?:\x1b(?:\[[\d:;]{0,256})?|\x9b[\d:;]{0,256})$/.exec(data)
    pending = tail?.[0] ?? ''
    const ready = tail ? data.slice(0, tail.index) : data
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Match only SGR controls introduced by ESC [ or CSI.
    return ready.replace(/(\x1b\[|\x9b)([\d;]*:[\d:;]*)m/g, (_, prefix, params: string) =>
      prefix + params.replace(/(^|;)([345]8:2:)(\d{1,3}:\d{1,3}:\d{1,3})(?=;|$)/g, '$1$2:$3') + 'm')
  }
}
