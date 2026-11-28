import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { ProjectSearchService } from '../../electron/main/project-search'

const roots: string[] = []
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'aio-project-search-'))
  roots.push(root)
  const service = new ProjectSearchService(async (candidate) => {
    if (resolve(candidate) !== root) throw new TypeError('unauthorized root')
    return root
  })
  return { root, service }
}
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })

describe('ProjectSearchService', () => {
  it('searches repository text and returns 1-based UTF-16 columns', async () => {
    const { root, service } = await fixture()
    await mkdir(join(root, 'src'))
    await writeFile(join(root, 'src', 'index.ts'), '😀 needle first\nconst value = needle;\n// NEEDLE again\n')
    await writeFile(join(root, 'logo.png'), 'needle')
    expect(await service.searchCode(root, 'needle', 'code-1')).toEqual({
      matches: [
        { path: 'src/index.ts', line: 1, column: 4, preview: '😀 needle first' },
        { path: 'src/index.ts', line: 2, column: 15, preview: 'const value = needle;' },
        { path: 'src/index.ts', line: 3, column: 4, preview: '// NEEDLE again' },
      ],
      truncated: false,
    })
  })

  it('finds repository text paths and ignores generated directories and binary resources', async () => {
    const { root, service } = await fixture()
    await mkdir(join(root, 'src'))
    await mkdir(join(root, 'node_modules'))
    await writeFile(join(root, 'src', 'FeatureService.cs'), 'text')
    await writeFile(join(root, 'node_modules', 'FeatureVendor.ts'), 'text')
    await writeFile(join(root, 'feature.png'), 'binary')
    expect(await service.searchFiles(root, 'feature', 'files-1')).toEqual({
      paths: ['src/FeatureService.cs'],
      truncated: false,
    })
  })

  it('supports UTF-16 CRLF content and cancellation', async () => {
    const { root, service } = await fixture()
    await writeFile(join(root, 'Legacy.sln'), Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('Project needle\r\nSecond needle\r\n', 'utf16le'),
    ]))
    expect((await service.searchCode(root, 'needle', 'utf16')).matches).toMatchObject([
      { path: 'Legacy.sln', line: 1, column: 9 },
      { path: 'Legacy.sln', line: 2, column: 8 },
    ])

    const running = service.searchCode(root, 'missing', 'cancel-me')
    expect(service.cancel('cancel-me')).toBe(true)
    await expect(running).rejects.toThrow(/cancelled/)
  })

  it('rejects roots outside the authorized project', async () => {
    const { service } = await fixture()
    await expect(service.searchFiles(tmpdir(), 'file', 'denied')).rejects.toThrow(/unauthorized/)
  })
})
