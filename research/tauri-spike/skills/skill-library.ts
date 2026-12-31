import { lstat, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { PluginService } from '../../../electron/main/plugins'
import { discoverPlugins, discoverSkillLibrary } from '../../../electron/main/plugins/catalog'
import { copyLocalSkill } from './skill-import'

export const aioSkillRoot = () => join(homedir(), '.aio', 'skills')
const disabledRoot = () => join(homedir(), '.aio', 'disabled-skills')
const libraries = [
  ['Codex', '.codex/skills'], ['Claude', '.claude/skills'], ['PI', '.pi/agent/skills'], ['Grok', '.grok/skills'],
] as const

export const discoverAioPlugins: typeof discoverPlugins = async (agentDir, project, harness) => {
  const home = homedir()
  const catalog = await discoverPlugins(agentDir, project, harness)
  const installed = await discoverSkillLibrary(aioSkillRoot(), 'user', home)
  const disabled = new Set(await readdir(disabledRoot()).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return []
  }))
  const copies = new Map<string, typeof installed[number]>()
  const paths = new Set(installed.map((skill) => skill.path))
  for (const skill of installed) {
    skill.source = 'AIO'
    skill.enabled = !disabled.has(skill.id)
    const folder = basename(dirname(skill.path ?? ''))
    if (folder.startsWith('local-')) copies.set(folder.slice(6), skill)
  }
  for (const [provider, directory] of libraries) {
    for (const root of [home, project]) {
      if (!root) continue
      const records = await discoverSkillLibrary(join(root, directory), root === home ? 'user' : 'project', root)
      for (const skill of records) catalog.skills.push({ ...skill, source: provider })
    }
  }
  const available = catalog.skills.filter((skill) => {
    if (skill.kind !== 'skill' || !skill.path) return true
    if (paths.has(skill.path)) return false
    paths.add(skill.path)
    const copy = copies.get(skill.id)
    if (copy) {
      if (copy.name === 'local-' + skill.id) copy.name = skill.name
      return false
    }
    skill.source ??= 'OMP'
    skill.enabled = false
    return true
  })
  return { ...catalog, skills: [...installed, ...available] }
}

export async function setAioSkillEnabled(plugins: PluginService, path: unknown, enabled: unknown, project: unknown) {
  if (typeof path !== 'string' || typeof enabled !== 'boolean') throw new TypeError('Invalid skill selection')
  const catalog = await plugins.list(project)
  const skill = catalog.skills.find((item) => item.kind === 'skill' && item.path === path)
  if (!skill) throw new Error('Skill is no longer available')
  if (skill.source !== 'AIO') {
    if (!enabled) return path
    await copyLocalSkill(path, skill.id, aioSkillRoot())
    return join(aioSkillRoot(), 'local-' + skill.id, 'SKILL.md')
  }
  const root = disabledRoot()
  await mkdir(root, { recursive: true })
  if (!(await lstat(root)).isDirectory()) throw new Error('Invalid skill state directory')
  const marker = join(root, skill.id)
  if (enabled) await rm(marker, { force: true })
  else if (skill.enabled) await writeFile(marker, '', { flag: 'wx' })
  return path
}
