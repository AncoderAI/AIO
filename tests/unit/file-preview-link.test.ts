import { describe, expect, it } from 'vitest'
import { absoluteProjectPath, parseFilePreviewLink } from '../../src/lib/file-preview-link'

describe('Bot reply file links', () => {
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
