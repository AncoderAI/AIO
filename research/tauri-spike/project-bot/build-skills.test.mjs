import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readProjectDefines } from './build-skills.mjs'

test('project defines match the original serialized prompts, tool order and raw scripts', async () => {
  const read = (file) => readFile(new URL('./skills/project-' + file, import.meta.url), 'utf8')
  const skill = async (name) => (await read(name + '/SKILL.md')).replace(/^---[\s\S]*?---\s*/, '')
  const tools = {}
  for (const [name, scripts] of Object.entries({
    init: ['draft'], policy: ['policy'], approvals: ['pending'], git: ['status', 'track'],
    usage: [], routing: ['routing'], automation: ['automation'], repos: ['plan', 'repository'], dependencies: [],
    handoff: ['handoff'], review: ['review'], messaging: ['messaging'], resources: ['resources'], limits: ['limits'],
  })) {
    tools[name] = await skill(name)
    for (const script of scripts) {
      tools[script + 'Script'] = await read(name + '/scripts/' + script + '.mjs')
    }
  }
  assert.deepEqual(await readProjectDefines(), {
    AIO_PROJECT_TOOLS: JSON.stringify(tools),
    AIO_PROJECT_OVERVIEW_SKILL: JSON.stringify(await skill('overview')),
    AIO_PROJECT_CONTEXT_SKILL: JSON.stringify(await skill('context')),
    AIO_PROJECT_AGENT_SKILL: JSON.stringify(await skill('agent')),
  })
})

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), 'project-skills-'))
  t.after(() => rm(parent, { recursive: true, force: true }))
  const root = join(parent, 'skills')
  const scripts = join(root, 'project-demo/scripts')
  await mkdir(scripts, { recursive: true })
  await writeFile(join(root, 'project-demo/SKILL.md'), 'demo')
  return { root, scripts, parent }
}

test('rejects duplicate prompt, tool and flattened script keys', async (t) => {
  const { root, scripts } = await fixture(t)
  await writeFile(join(scripts, 'run.mjs'), 'run')
  const prompt = ['AIO_PROJECT_DEMO_SKILL', 'demo']
  await assert.rejects(readProjectDefines(root, { prompts: [prompt, prompt], tools: [] }), /Duplicate.*DEMO/)
  for (const tools of [
    [['demo', []], ['demo', []]],
    [['demo', ['run', 'run']]],
    [['demo', ['run']], ['other', ['run']]],
  ]) {
    await assert.rejects(readProjectDefines(root, { prompts: [], tools }), /Duplicate/)
  }
})

test('missing prompts, tool skills and scripts fail the build', async (t) => {
  const { root } = await fixture(t)
  for (const manifest of [
    { prompts: [['AIO_PROJECT_DEMO_SKILL', 'missing']], tools: [] },
    { prompts: [], tools: [['missing', []]] },
    { prompts: [], tools: [['demo', ['missing']]] },
  ]) {
    await assert.rejects(readProjectDefines(root, manifest), /missing/)
  }
})

test('rejects invalid names before reading paths or overriding non-project defines', async (t) => {
  const { root } = await fixture(t)
  for (const manifest of [
    { prompts: [['AIO_BOT_SKILL_TEXT', 'demo']], tools: [] },
    { prompts: [['AIO_PROJECT_DEMO_SKILL', '../demo']], tools: [] },
    { prompts: [], tools: [['demo/../../outside', []]] },
    { prompts: [], tools: [['demo', ['..\\outside']]] },
    { prompts: [], tools: [['demo', ['C:/outside']]] },
  ]) {
    await assert.rejects(readProjectDefines(root, manifest), /Invalid/)
  }
})

test('rejects a linked skill outside the build root', async (t) => {
  const { parent, root } = await fixture(t)
  await writeFile(join(parent, 'SKILL.md'), 'outside')
  await symlink(parent, join(root, 'project-linked'), 'junction')
  await assert.rejects(readProjectDefines(root, { prompts: [], tools: [['linked', []]] }), /linked/)
})

test('checks undeclared scripts even in unlisted skills, excluding test files', async (t) => {
  const { root, scripts } = await fixture(t)
  const manifest = { prompts: [], tools: [['demo', []]] }
  await writeFile(join(scripts, 'run.test.mjs'), 'throw Error()')
  assert.deepEqual(await readProjectDefines(root, manifest), { AIO_PROJECT_TOOLS: '{"demo":"demo"}' })
  for (const folder of [scripts, join(root, 'project-other/scripts/nested')]) {
    await mkdir(folder, { recursive: true })
    const file = join(folder, 'extra.mjs')
    await writeFile(file, 'throw Error()')
    await assert.rejects(readProjectDefines(root, manifest), /Undeclared.*extra\.mjs/)
    await rm(file)
  }
})
