import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { CodeReaderService } from '../../electron/main/code-reader'
import { isPathWithin } from '../../electron/main/validation'

const roots: string[] = []

function utf16Be(text: string): Buffer {
  const littleEndian = Buffer.from(text, 'utf16le')
  for (let index = 0; index < littleEndian.length; index += 2) {
    const first = littleEndian[index]
    littleEndian[index] = littleEndian[index + 1]
    littleEndian[index + 1] = first
  }
  return Buffer.concat([Buffer.from([0xfe, 0xff]), littleEndian])
}

async function fixture(): Promise<{ root: string; service: CodeReaderService }> {
  const root = await mkdtemp(join(tmpdir(), 'aio-code-reader-'))
  roots.push(root)
  const canonicalRoot = await realpath(root)
  return {
    root,
    service: new CodeReaderService(async (rootValue, pathValue) => {
      const authorizedRoot = await realpath(rootValue)
      const path = await realpath(pathValue)
      if (authorizedRoot !== canonicalRoot || !isPathWithin(authorizedRoot, path)) throw new Error('unauthorized')
      return { root: authorizedRoot, path }
    }),
  }
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('CodeReaderService', () => {
  it('indexes native newlines and reads bounded unicode pages', async () => {
    const { root, service } = await fixture()
    const path = join(root, 'reader.ts')
    await writeFile(path, 'one\r\ntwo\n三\r\n')

    const opened = await service.openCodeFile(root, path)
    expect(opened).toMatchObject({ fileName: 'reader.ts', totalLines: 4, kind: 'source' })
    expect(await service.readCodeLines(opened.id, 0, 4)).toEqual({ start: 0, lines: ['one', 'two', '三', ''] })
    expect(await service.readCodeLines(opened.id, 1, 2)).toEqual({ start: 1, lines: ['two', '三'] })
    await service.closeCodeFile(opened.id)
    await expect(service.readCodeLines(opened.id, 0, 1)).rejects.toThrow(/not open/)
  })

  it('supports bounded Markdown and JSON text previews', async () => {
    const { root, service } = await fixture()
    const markdown = join(root, 'README.md')
    const json = join(root, 'data.json')
    await writeFile(markdown, '# Heading\n\nText')
    await writeFile(json, '{"enabled":true}')

    const md = await service.openCodeFile(root, markdown)
    const data = await service.openCodeFile(root, json)
    expect(md.kind).toBe('markdown')
    expect(data.kind).toBe('json')
    expect(await service.readCodeText(md.id)).toBe('# Heading\n\nText')
    expect(await service.readCodeText(data.id)).toBe('{"enabled":true}')
    await service.closeAll()
  })

  it('reads UTF-8 BOM and UTF-16 BOM source without exposing the BOM', async () => {
    const { root, service } = await fixture()
    const utf8 = join(root, 'utf8.ts')
    const utf16Le = join(root, 'utf16-le.ts')
    const utf16BePath = join(root, 'utf16-be.ts')
    await writeFile(utf8, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('alpha\r\n中文\n')]))
    await writeFile(utf16Le, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('alpha\r\n中文\n', 'utf16le')]))
    await writeFile(utf16BePath, utf16Be('alpha\r\n中文\n'))

    for (const path of [utf8, utf16Le, utf16BePath]) {
      const opened = await service.openCodeFile(root, path)
      expect(opened.totalLines).toBe(3)
      expect(await service.readCodeLines(opened.id, 0, 3)).toEqual({
        start: 0,
        lines: ['alpha', '中文', ''],
      })
      expect(await service.readCodeText(opened.id)).toBe('alpha\r\n中文\n')
    }
    await service.closeAll()
  })

  it('reads Windows ANSI and GB18030 source files without changing their bytes', async () => {
    const { root, service } = await fixture()
    const windowsAnsi = join(root, 'windows-ansi.c')
    const gb18030 = join(root, 'gb18030.c')
    const ansiBytes = Buffer.from([0x2f, 0x2a, 0x20, 0xa9, 0x20, 0x2a, 0x2f, 0x0a])
    const gbBytes = Buffer.from([0x2f, 0x2a, 0x20, 0xd6, 0xd0, 0xce, 0xc4, 0x20, 0x2a, 0x2f, 0x0a])
    await writeFile(windowsAnsi, ansiBytes)
    await writeFile(gb18030, gbBytes)

    const ansi = await service.openCodeFile(root, windowsAnsi)
    const gb = await service.openCodeFile(root, gb18030)
    expect(await service.readCodeLines(ansi.id, 0, 2)).toEqual({ start: 0, lines: ['/* © */', ''] })
    expect(await service.readCodeLines(gb.id, 0, 2)).toEqual({ start: 0, lines: ['/* 中文 */', ''] })
    expect(await readFile(windowsAnsi)).toEqual(ansiBytes)
    expect(await readFile(gb18030)).toEqual(gbBytes)
    await service.closeAll()
  })

  it('detects legacy encoding after an ASCII prefix and keeps BOM declarations strict', async () => {
    const { root, service } = await fixture()
    const delayedAnsi = join(root, 'delayed-ansi.c')
    const malformedBom = join(root, 'malformed-bom.c')
    await writeFile(delayedAnsi, Buffer.concat([Buffer.from('a'.repeat(9_000)), Buffer.from([0xa9, 0x0a])]))
    await writeFile(malformedBom, Buffer.from([0xef, 0xbb, 0xbf, 0xa9]))

    const opened = await service.openCodeFile(root, delayedAnsi)
    expect((await service.readCodeLines(opened.id, 0, 1)).lines[0]?.endsWith('©')).toBe(true)
    await expect(service.openCodeFile(root, malformedBom)).rejects.toThrow(/utf-8/i)
    await service.closeAll()
  })

  it('rejects unsupported, binary, oversized preview, and outside-root paths', async () => {
    const { root, service } = await fixture()
    const image = join(root, 'image.png')
    const binary = join(root, 'binary.js')
    const markdown = join(root, 'large.md')
    const outside = resolve(root, '..', 'outside.ts')
    await writeFile(image, 'text')
    await writeFile(binary, Buffer.from([0x61, 0, 0x62]))
    await writeFile(markdown, 'x'.repeat(512 * 1024 + 1))
    await writeFile(outside, 'outside')
    try {
      await expect(service.openCodeFile(root, image)).rejects.toThrow(/Only repository text files/)
      await expect(service.openCodeFile(root, binary)).rejects.toThrow(/Binary/)
      const opened = await service.openCodeFile(root, markdown)
      await expect(service.readCodeText(opened.id)).rejects.toThrow(/512 KiB/)
      await expect(service.openCodeFile(root, outside)).rejects.toThrow(/unauthorized/)
    } finally {
      await rm(outside, { force: true })
      await service.closeAll()
    }
  })

  it('reads legacy text and rejects disallowed control characters', async () => {
    const { root, service } = await fixture()
    const invalidUtf8 = join(root, 'invalid.ts')
    const controlled = join(root, 'controlled.ts')
    const controlledUtf16 = join(root, 'controlled-utf16.ts')
    const allowedControls = join(root, 'allowed.ts')
    await writeFile(invalidUtf8, Buffer.from([0x61, 0xc3, 0x28]))
    await writeFile(controlled, 'alpha\u001bbeta')
    await writeFile(controlledUtf16, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('alpha\u0001beta', 'utf16le')]))
    await writeFile(allowedControls, 'alpha\tbeta\fnext\n')

    const legacy = await service.openCodeFile(root, invalidUtf8)
    expect(await service.readCodeLines(legacy.id, 0, 1)).toEqual({ start: 0, lines: ['aÃ('] })
    await expect(service.openCodeFile(root, controlled)).rejects.toThrow(/control characters/)
    await expect(service.openCodeFile(root, controlledUtf16)).rejects.toThrow(/control characters/)
    const opened = await service.openCodeFile(root, allowedControls)
    expect(await service.readCodeLines(opened.id, 0, 2)).toEqual({
      start: 0,
      lines: ['alpha\tbeta\fnext', ''],
    })
    await service.closeAll()
  })

  it('uses a sparse line index for large files and detects changes', async () => {
    const { root, service } = await fixture()
    const path = join(root, 'large.rs')
    const content = Array.from({ length: 10_000 }, (_, index) => `let value_${index} = ${index};`).join('\n')
    await writeFile(path, content)
    const opened = await service.openCodeFile(root, path)
    expect(opened.totalLines).toBe(10_000)
    expect((await service.readCodeLines(opened.id, 8_190, 5)).lines).toEqual([
      'let value_8190 = 8190;',
      'let value_8191 = 8191;',
      'let value_8192 = 8192;',
      'let value_8193 = 8193;',
      'let value_8194 = 8194;',
    ])
    await writeFile(path, content + '\nchanged')
    await expect(service.readCodeLines(opened.id, 0, 1)).rejects.toThrow(/changed on disk/)
  })

  it('caps one line page to 256 KiB', async () => {
    const { root, service } = await fixture()
    const path = join(root, 'bounded.ts')
    await writeFile(path, Array.from({ length: 2_000 }, () => 'x'.repeat(1_023)).join('\n'))
    const opened = await service.openCodeFile(root, path)
    const page = await service.readCodeLines(opened.id, 0, 2_000)
    expect(page.lines.length).toBeGreaterThan(200)
    expect(page.lines.length).toBeLessThan(300)
    expect(page.lines.reduce((size, line) => size + Buffer.byteLength(line), 0)).toBeLessThanOrEqual(256 * 1024)
    await service.closeAll()
  })
})
