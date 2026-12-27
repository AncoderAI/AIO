import { describe, expect, it } from 'vitest'
import { absoluteProjectPath, parseFilePreviewLink, transcriptFileTarget } from '../../src/lib/file-preview-link'

describe('Bot reply file links', () => {
  it('routes cross-drive Markdown clicks to read-only text and keeps workspace previews internal', () => {
    const target = (href: string) => transcriptFileTarget(parseFilePreviewLink(href)!, 'D:/worktree', ['D:/project'])
    const path = 'C:/Users/beyon/AppData/Local/AIO/T3CodeWatch/history.md'
    expect(target(path)).toEqual({ kind: 'external', path })
    expect(target('D:/project/history.md')).toEqual({ kind: 'project', root: 'D:/project', relativePath: 'history.md' })
    expect(target('history.md')).toEqual({ kind: 'project', root: 'D:/worktree', relativePath: 'history.md' })
    expect(target('D:/project/index.html')?.kind).toBe('html')
    for (const name of ['index.html', 'main.ts', 'file.json', 'script.ps1']) {
      expect(target('C:/outside/' + name)?.kind).toBe('external')
    }
    for (const name of ['NUL.md', 'file:stream.md']) {
      expect(target('C:/outside/' + name)).toBeUndefined()
    }
  })

  it('accepts project-relative and local absolute file paths', () => {
    expect(parseFilePreviewLink('docs/Example%20Report.md')).toEqual({ path: 'docs/Example Report.md', absolute: false })
    expect(parseFilePreviewLink('/D:/work/report.html')).toEqual({ path: 'D:/work/report.html', absolute: true })
    expect(parseFilePreviewLink('file:///D:/work/main.c#L42C7')).toEqual({ path: 'D:/work/main.c', absolute: true, line: 42, column: 7 })
    expect(parseFilePreviewLink('D:\\work\\main.c:12:3')).toEqual({ path: 'D:/work/main.c', absolute: true, line: 12, column: 3 })
    expect(absoluteProjectPath('D:\\work', 'docs/Report.md')).toBe('D:\\work\\docs\\Report.md')
  })

  it('leaves web links, fragments, remote file URIs and unsupported paths alone', () => {
    for (const href of ['https://example.com/test.html', '#content', 'file://host/share/README.md',
      '//host/share/README.md', 'javascript%3Aalert.html', '../README.md', '%2e%2e/README.md', 'file%00.md', 'report.pdf', 'docs/']) {
      expect(parseFilePreviewLink(href), href).toBeUndefined()
    }
  })
})
