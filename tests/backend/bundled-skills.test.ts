import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { readSkillDocument } from '../../electron/main/plugins/catalog'

// This test locks the shape of assets/omp-skills, the package root passed to
// OMP's `--extension` sibling discovery (electron/main/agent-rpc/harness-adapter.ts).
// A directory root pulls in every standard package sub-tree OMP recognizes
// (skills/, hooks/, tools/, commands/, rules/, prompts/, .mcp.json) — this test
// keeps the injected surface limited to the skill content we authored, plus
// the long-run playbook which is a system-prompt file (not an OMP skill).

const packageRoot = fileURLToPath(new URL('../../assets/omp-skills', import.meta.url))
const skillDir = join(packageRoot, 'skills', 'omp-headless')
const skillPath = join(skillDir, 'SKILL.md')
const referencesDir = join(skillDir, 'references')

const MAX_SKILL_BYTES = 32 * 1024

function listFilesRecursive(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listFilesRecursive(path))
    else out.push(path)
  }
  return out
}

describe('bundled omp-headless skill package', () => {
  it('exposes skills/ plus the long-run playbook sibling (no hooks/tools/commands/rules/prompts/.mcp.json)', () => {
    const topLevel = readdirSync(packageRoot)
    expect([...topLevel].sort()).toEqual(['long-run', 'skills'])
    expect(existsSync(join(packageRoot, 'long-run', 'iteration-playbook.md'))).toBe(true)
  })

  it('has SKILL.md with both name and description in frontmatter', async () => {
    const document = await readSkillDocument(skillPath)
    expect(document.frontmatter.name).toBe('omp-headless')
    expect(document.frontmatter.description).toBeTruthy()
    expect(document.frontmatter.description!.length).toBeGreaterThan(20)
  })

  it('links only to references/*.md files that actually exist', async () => {
    const document = await readSkillDocument(skillPath)
    const linked = [...document.body.matchAll(/\(references\/([a-zA-Z0-9_-]+\.md)\)/g)].map((match) => match[1])
    expect(linked.length).toBeGreaterThan(0)
    const existing = new Set(readdirSync(referencesDir))
    for (const name of linked) expect(existing.has(name)).toBe(true)
    // No orphaned reference file that SKILL.md never routes to.
    for (const name of existing) expect(linked).toContain(name)
  })

  it('bounds every file in the package under a byte ceiling', () => {
    for (const path of listFilesRecursive(packageRoot)) {
      expect(statSync(path).size, path).toBeLessThan(MAX_SKILL_BYTES)
    }
  })

  it('keeps the skill directory non-recursive (SKILL.md is one level under skills/, per OMP discovery)', () => {
    const skillsRootEntries = readdirSync(join(packageRoot, 'skills'), { withFileTypes: true })
    expect(skillsRootEntries.every((entry) => entry.isDirectory())).toBe(true)
    expect(readFileSync(skillPath, 'utf8').startsWith('---\n')).toBe(true)
  })
})
