// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useExternalFilePreview } from '../../src/components/ExternalFilePreview'
import { MarkdownText } from '../../src/components/MarkdownText'
import { transcriptFileTarget, type FilePreviewLink } from '../../src/lib/file-preview-link'
import { I18nProvider } from '../../src/lib/i18n'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

it.each(['md', 'html', 'ts'])('shows external %s only as inert text after a click', async (extension) => {
  const path = 'C:/Users/beyon/AppData/Local/AIO/T3CodeWatch/history.' + extension
  const text = '<script>alert(1)</script><img src="https://example.com">[link](https://example.com)'
  const read = vi.fn(async () => text)
  function Transcript() {
    const { preview, showPreview } = useExternalFilePreview(read)
    const open = (file: FilePreviewLink) => {
      const target = transcriptFileTarget(file, 'D:/project', ['D:/project'])
      if (target?.kind === 'external') void showPreview(target.path)
    }
    return <><MarkdownText text={'[History](' + path + ')'} onOpenFileLink={open} />{preview}</>
  }
  const container = document.createElement('div')
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(<I18nProvider preference="en">
        <Transcript />
      </I18nProvider>)
    })
    expect(read).not.toHaveBeenCalled()
    await act(async () => container.querySelector<HTMLButtonElement>('button.markdown-file-preview')?.click())
    expect(read).toHaveBeenCalledExactlyOnceWith(path)
    const dialog = document.querySelector('[role="dialog"]')
    expect(dialog?.querySelector('pre')?.textContent).toBe(text)
    expect(dialog?.querySelector('a, img, script, iframe, textarea, input, [contenteditable]')).toBeNull()
    expect(dialog?.querySelectorAll('button')).toHaveLength(1)
    act(() => dialog?.querySelector('button')?.click())
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  } finally {
    act(() => root.unmount())
  }
})
