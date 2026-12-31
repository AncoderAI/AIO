import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { importSkills } from '../../research/tauri-spike/skills/skill-import'

const roots: string[] = []
async function root(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'aio-skill-import-'))
  roots.push(path)
  return path
}

afterEach(async () => {
  for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true })
})

function file(path: string, body: string | Buffer) {
  return { path, data: Buffer.from(body).toString('base64') }
}

function document(name: string): string {
  return `---\nname: ${name}\ndescription: Imported skill\n---\n\n# ${name}\n`
}

function crc32(bytes: Buffer): number {
  let crc = -1
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  return (crc ^ -1) >>> 0
}

function zip(entries: Array<{ path: string; body: string; mode?: number; method?: number }>): Buffer {
  const locals: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.path)
    const body = Buffer.from(entry.body)
    const method = entry.method ?? 8
    const compressed = method === 8 ? deflateRawSync(body) : body
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(crc32(body), 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(body.length, 22)
    local.writeUInt16LE(name.length, 26)
    locals.push(local, name, compressed)

    const record = Buffer.alloc(46)
    record.writeUInt32LE(0x02014b50, 0)
    record.writeUInt16LE(0x031e, 4)
    record.writeUInt16LE(20, 6)
    record.writeUInt16LE(method, 10)
    record.writeUInt32LE(crc32(body), 16)
    record.writeUInt32LE(compressed.length, 20)
    record.writeUInt32LE(body.length, 24)
    record.writeUInt16LE(name.length, 28)
    record.writeUInt32LE(((entry.mode ?? 0o100644) << 16) >>> 0, 38)
    record.writeUInt32LE(offset, 42)
    central.push(record, name)
    offset += local.length + name.length + compressed.length
  }
  const middle = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(middle.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, middle, end])
}

describe('importSkills', () => {
  it('installs a standalone SKILL.md and a named Markdown document', async () => {
    const skills = join(await root(), 'skills')
    expect(await importSkills({ files: [file('SKILL.md', document('standalone'))] }, skills)).toEqual({ installed: ['standalone'], skipped: [] })
    expect(await importSkills({ files: [file('other.md', document('renamed'))] }, skills)).toEqual({ installed: ['renamed'], skipped: [] })
    expect(await readFile(join(skills, 'renamed', 'SKILL.md'), 'utf8')).toBe(document('renamed'))
  })

  it('installs several folders with their companion files', async () => {
    const skills = join(await root(), 'skills')
    const result = await importSkills({ files: [
      file('pack/alpha/SKILL.md', document('alpha')),
      file('pack/alpha/references/guide.md', 'guide'),
      file('pack/beta/SKILL.md', document('beta')),
      file('pack/beta/scripts/check.sh', 'echo ok'),
    ] }, skills)
    expect(result).toEqual({ installed: ['alpha', 'beta'], skipped: [] })
    expect(await readFile(join(skills, 'alpha', 'references', 'guide.md'), 'utf8')).toBe('guide')
    expect(await readFile(join(skills, 'beta', 'scripts', 'check.sh'), 'utf8')).toBe('echo ok')
  })

  it('installs multiple skills from one deflated ZIP', async () => {
    const skills = join(await root(), 'skills')
    const archive = zip([
      { path: 'bundle/README.md', body: '# Skill pack' },
      { path: 'bundle/first/SKILL.md', body: document('first') },
      { path: 'bundle/first/references/notes.md', body: 'notes' },
      { path: 'bundle/second/SKILL.md', body: document('second'), method: 0 },
    ])
    expect(await importSkills({ files: [file('skills.zip', archive)] }, skills)).toEqual({ installed: ['first', 'second'], skipped: [] })
    expect(await readFile(join(skills, 'first', 'references', 'notes.md'), 'utf8')).toBe('notes')
  })

  it('skips existing destinations without changing their files', async () => {
    const skills = join(await root(), 'skills')
    await mkdir(join(skills, 'first'), { recursive: true })
    await writeFile(join(skills, 'first', 'SKILL.md'), 'original')
    const result = await importSkills({ files: [file('first/SKILL.md', document('first')), file('second/SKILL.md', document('second'))] }, skills)
    expect(result).toEqual({ installed: ['second'], skipped: ['first'] })
    expect(await readFile(join(skills, 'first', 'SKILL.md'), 'utf8')).toBe('original')
  })

  it.each(['../escape/SKILL.md', '/absolute/SKILL.md', 'C:/drive/SKILL.md', 'a/./SKILL.md', 'a/../../SKILL.md', 'CON/SKILL.md', 'a./SKILL.md'])('rejects unsafe upload path %s', async (path) => {
    const skills = join(await root(), 'skills')
    await expect(importSkills({ files: [file(path, document('escape'))] }, skills)).rejects.toThrow(/Unsafe skill path/)
  })

  it('rejects ZIP traversal and links before installing any skill', async () => {
    const skills = join(await root(), 'skills')
    for (const entries of [
      [{ path: 'ok/SKILL.md', body: document('ok') }, { path: '../escape', body: 'bad' }],
      [{ path: 'ok/SKILL.md', body: document('ok') }, { path: 'ok/link', body: 'target', mode: 0o120777 }],
    ]) {
      await expect(importSkills({ files: [file('skills.zip', zip(entries))] }, skills)).rejects.toThrow()
    }
    await expect(readdir(skills)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects malformed ZIP, bad base64, oversize files, and duplicate names', async () => {
    const skills = join(await root(), 'skills')
    await expect(importSkills({ files: [file('skills.zip', 'not a zip')] }, skills)).rejects.toThrow()
    await expect(importSkills({ files: [{ path: 'SKILL.md', data: '###' }] }, skills)).rejects.toThrow(/base64/)
    await expect(importSkills({ files: [file('SKILL.md', document('huge') + 'x'.repeat(2 * 1024 * 1024))] }, skills)).rejects.toThrow(/too large/)
    await expect(importSkills({ files: [file('a/SKILL.md', document('same')), file('b/SKILL.md', document('same'))] }, skills)).rejects.toThrow(/Duplicate skill names/)
  })

  it('bounds decompression and rejects a damaged ZIP checksum', async () => {
    const skills = join(await root(), 'skills')
    const bomb = zip([{ path: 'huge/SKILL.md', body: document('huge') + 'x'.repeat(2 * 1024 * 1024) }])
    await expect(importSkills({ files: [file('huge.zip', bomb)] }, skills)).rejects.toThrow(/oversized ZIP file/)
    const damaged = zip([{ path: 'good/SKILL.md', body: document('good') }])
    damaged.writeUInt32LE(0, damaged.indexOf(Buffer.from('PK\x01\x02')) + 16)
    await expect(importSkills({ files: [file('damaged.zip', damaged)] }, skills)).rejects.toThrow(/Corrupt ZIP file/)
    await expect(readdir(skills)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('does not follow an existing destination symlink', async () => {
    const base = await root()
    const skills = join(base, 'skills')
    const outside = join(base, 'outside')
    await mkdir(skills)
    await mkdir(outside)
    await symlink(outside, join(skills, 'linked'), 'junction')
    expect(await importSkills({ files: [file('SKILL.md', document('linked'))] }, skills)).toEqual({ installed: [], skipped: ['linked'] })
    expect(await readdir(outside)).toEqual([])
  })
})
