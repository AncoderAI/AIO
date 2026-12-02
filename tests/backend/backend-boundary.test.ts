import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

const repositoryRoot = process.cwd()
const backendRoots = ['electron/main', 'research/tauri-spike']
const sourceImportPattern = /(?:from\s+|import\()\s*['"][^'"]*src\//

function typescriptFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'ui') return []
      return typescriptFiles(path)
    }
    if (!entry.name.endsWith('.ts') || entry.name === 'workbench-renderer.ts') return []
    return [path]
  })
}

describe('backend dependency boundary', () => {
  it('does not import contracts or helpers from the renderer source tree', () => {
    const violations = backendRoots
      .flatMap((root) => typescriptFiles(join(repositoryRoot, root)))
      .filter((file) => sourceImportPattern.test(readFileSync(file, 'utf8')))
      .map((file) => relative(repositoryRoot, file))

    expect(violations).toEqual([])
  })
})
