import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { discoverBundledSkills, readSkillDocument } from '../../electron/main/plugins/catalog'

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
  it('exposes skills/ and agents/ plus the long-run playbook sibling (no hooks/tools/commands/rules/prompts/.mcp.json)', () => {
    const topLevel = readdirSync(packageRoot)
    expect([...topLevel].sort()).toEqual(['agents', 'long-run', 'skills'])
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
    expect(readFileSync(skillPath, 'utf8').replace(/\r\n/g, '\n').startsWith('---\n')).toBe(true)
  })
})

const skillsRoot = join(packageRoot, 'skills')
const skillNames = readdirSync(skillsRoot, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)

/** Resolves a prose skill reference, which may drop the `principle-` prefix. */
function resolveSkillReference(name: string): string | undefined {
  if (skillNames.includes(name)) return name
  if (skillNames.includes(`principle-${name}`)) return `principle-${name}`
  return undefined
}

describe('bundled skill pack', () => {
  it('gives every skill a frontmatter description (OMP silently drops undescribed skills)', async () => {
    for (const name of skillNames) {
      const document = await readSkillDocument(join(skillsRoot, name, 'SKILL.md'))
      expect(document.frontmatter.description, `${name} has no frontmatter description`).toBeTruthy()
      expect(document.frontmatter.description!.length, name).toBeGreaterThan(20)
    }
  })

  it('names every skill after its directory, so /skill:<name> is predictable', async () => {
    for (const name of skillNames) {
      const document = await readSkillDocument(join(skillsRoot, name, 'SKILL.md'))
      expect(document.frontmatter.name, `${name} frontmatter name`).toBe(name)
    }
  })

  it('lets exactly one router plus the app reference skill be model-invocable', async () => {
    const invocable: string[] = []
    for (const name of skillNames) {
      const document = await readSkillDocument(join(skillsRoot, name, 'SKILL.md'))
      if (document.frontmatter.disableModelInvocation !== 'true') invocable.push(name)
    }
    // The pack is a routed system: poteto-mode matches the task to a playbook
    // and reaches the rest through skill://. Opening a second entry point puts
    // 30-odd skills in competition for the same trigger.
    expect(invocable.sort()).toEqual(['omp-headless', 'poteto-mode'])
  })

  it('resolves every skill-to-skill reference to a bundled skill', () => {
    const dangling: string[] = []
    for (const path of listFilesRecursive(skillsRoot)) {
      if (!path.endsWith('.md')) continue
      const body = readFileSync(path, 'utf8')
      for (const match of body.matchAll(/\*\*([a-z][a-z0-9-]{2,})\*\*(?= (?:principle )?skill\b)/g)) {
        if (!resolveSkillReference(match[1])) dangling.push(`${path.slice(skillsRoot.length + 1)} -> **${match[1]}**`)
      }
      for (const match of body.matchAll(/(?:^|\s)the \*\*([a-z][a-z0-9-]{2,})\*\*/gm)) {
        if (!resolveSkillReference(match[1])) dangling.push(`${path.slice(skillsRoot.length + 1)} -> the **${match[1]}**`)
      }
    }
    expect([...new Set(dangling)]).toEqual([])
  })

  it('limits worktree cleanup to individual verified paths', () => {
    const guide = readFileSync(join(skillsRoot, 'poteto-mode', 'playbooks', 'worktree-cleanup.md'), 'utf8')
    expect(guide).toContain('git worktree remove -- <path>')
    expect(guide).not.toMatch(/git worktree (?:prune|remove (?:--force|-f)\b)|rm -rf/)
  })

  it('resolves every playbook and reference link to a file that exists', () => {
    const missing: string[] = []
    for (const path of listFilesRecursive(skillsRoot)) {
      if (!path.endsWith('.md')) continue
      const skillDir = join(skillsRoot, path.slice(skillsRoot.length + 1).split(sep)[0])
      const body = readFileSync(path, 'utf8')
      for (const match of body.matchAll(/`?(playbooks|references)\/([a-zA-Z0-9_.-]+\.md)`?/g)) {
        if (!existsSync(join(skillDir, match[1], match[2]))) missing.push(`${path.slice(skillsRoot.length + 1)} -> ${match[1]}/${match[2]}`)
      }
    }
    expect([...new Set(missing)]).toEqual([])
  })

  it('carries no reference to a harness the app does not ship', () => {
    const residue: string[] = []
    // The pack is ported from a Cursor plugin. These names all resolve to
    // something that does not exist under OMP, so a re-sync from upstream
    // that reintroduces one would send the agent at a dead end.
    const banned = /cursor|subagent_type|generalPurpose|cursor-team-kit|control-ui|control-cli|\.mdc\b|cloud agent|cloud VM/i
    for (const path of listFilesRecursive(skillsRoot)) {
      if (!path.endsWith('.md') || path.includes('omp-headless')) continue
      for (const [index, line] of readFileSync(path, 'utf8').split('\n').entries()) {
        if (banned.test(line)) residue.push(`${path.slice(skillsRoot.length + 1)}:${index + 1}`)
      }
    }
    expect(residue).toEqual([])
  })

  it('enumerates every bundled skill through the catalog, so the library matches the injected set', async () => {
    const records = await discoverBundledSkills(packageRoot)
    expect(records.map((record) => record.name).sort()).toEqual([...skillNames].sort())
    expect(records.every((record) => record.kind === 'skill' && record.location === 'bundled' && record.enabled)).toBe(true)
    // Descriptions come from the files, not a hardcoded table that can drift.
    const router = records.find((record) => record.name === 'poteto-mode')
    expect(router?.description).toMatch(/playbook/i)
  })

  it('ships each bundled subagent with the frontmatter OMP requires', () => {
    const agents = readdirSync(join(packageRoot, 'agents'))
    expect(agents.sort()).toEqual(['comment-sicko.md', 'night-audit-reviewer.md', 'poteto-agent.md'])
    for (const agent of agents) {
      const body = readFileSync(join(packageRoot, 'agents', agent), 'utf8')
      expect(body.replace(/\r\n/g, '\n').startsWith('---\n'), agent).toBe(true)
      // OMP fails parsing for an agent file missing either field.
      expect(body, agent).toMatch(/^name: .+$/m)
      expect(body, agent).toMatch(/^description: .+$/m)
    }
  })
})
