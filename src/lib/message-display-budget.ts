export const MAX_MARKDOWN_RENDER_UNITS = 8192

/** Keep UTF-16 pairs intact at fixed offsets, without indexing the entire message. */
export function messageDisplayOffset(text: string, offset: number): number {
  const unit = text.charCodeAt(offset)
  const previous = text.charCodeAt(offset - 1)
  return unit >= 0xdc00 && unit <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff ? offset - 1 : offset
}
