import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { CodeReaderService } from '../../electron/main/code-reader'
import { isPathWithin } from '../../electron/main/validation'

const roots: string[] = []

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
      await expect(service.openCodeFile(root, image)).rejects.toThrow(/Only source code/)
      await expect(service.openCodeFile(root, binary)).rejects.toThrow(/Binary/)
      const opened = await service.openCodeFile(root, markdown)
      await expect(service.readCodeText(opened.id)).rejects.toThrow(/512 KiB/)
      await expect(service.openCodeFile(root, outside)).rejects.toThrow(/unauthorized/)
    } finally {
      await rm(outside, { force: true })
      await service.closeAll()
    }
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
