import { lstat, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { projectBuildManifest } from './build-manifest.mjs'

const skillsRoot = fileURLToPath(new URL('./skills/', import.meta.url))

function checkName(name) {
  if (typeof name !== 'string' || !/^[a-z][a-z0-9-]*$/.test(name)) {
    throw new Error('Invalid project skill or script name: ' + name)
  }
}

function declare(entries, key, file) {
  if (entries.has(key)) throw new Error('Duplicate project build key: ' + key)
  entries.set(key, file)
}

// Inspect the source tree only at build time. Discovery never adds an asset.
async function checkScripts(root, declared, prefix = '') {
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const file = prefix + entry.name
    if (entry.isSymbolicLink()) throw new Error('Unexpected project skill link: ' + file)
    if (entry.isDirectory()) {
      await checkScripts(root, declared, file + '/')
    } else if (file.includes('/scripts/') && !file.endsWith('.test.mjs') && !declared.has(file)) {
      throw new Error('Undeclared project script: ' + file)
    }
  }
}

async function readEntries(root, entries) {
  const result = {}
  for (const [key, file] of entries) {
    const text = await readFile(join(root, file), 'utf8')
    result[key] = file.endsWith('/SKILL.md') ? text.replace(/^---[\s\S]*?---\s*/, '') : text
  }
  return result
}

export async function readProjectDefines(root = skillsRoot, manifest = projectBuildManifest) {
  const prompts = new Map()
  const tools = new Map()
  for (const [key, name] of manifest.prompts) {
    if (typeof key !== 'string' || !/^AIO_PROJECT_[A-Z0-9_]+_SKILL$/.test(key)) {
      throw new Error('Invalid project define: ' + key)
    }
    checkName(name)
    declare(prompts, key, 'project-' + name + '/SKILL.md')
  }
  for (const [name, scripts] of manifest.tools) {
    checkName(name)
    const folder = 'project-' + name + '/'
    declare(tools, name, folder + 'SKILL.md')
    for (const script of scripts) {
      checkName(script)
      declare(tools, script + 'Script', folder + 'scripts/' + script + '.mjs')
    }
  }

  if (!(await lstat(root)).isDirectory()) throw new Error('Invalid project skills root: ' + root)
  await checkScripts(root, new Set(tools.values()))
  const defines = { AIO_PROJECT_TOOLS: JSON.stringify(await readEntries(root, tools)) }
  for (const [key, text] of Object.entries(await readEntries(root, prompts))) {
    defines[key] = JSON.stringify(text)
  }
  return defines
}
