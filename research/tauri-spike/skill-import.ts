import { lstat, mkdir, opendir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { inflateRawSync } from 'node:zlib'

type ImportFile = { path: string; data: Buffer }
type Skill = { name: string; files: ImportFile[] }

const MAX_FILES = 256
const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_TOTAL_BYTES = 16 * 1024 * 1024
const MAX_ZIP_BYTES = 20 * 1024 * 1024

function safePath(value: string): string {
  if (!value || value.includes('\0') || value.startsWith('/') || value.startsWith('\\') || /^[a-zA-Z]:/.test(value)) {
    throw new Error(`Unsafe skill path: ${value}`)
  }
  const parts = value.replaceAll('\\', '/').split('/')
  if (parts.some((part) => !part || part === '.' || part === '..' || part.includes(':') ||
      [...part].some((char) => char.charCodeAt(0) < 32 || '<>"|?*'.includes(char)) || /[. ]$/.test(part) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new Error(`Unsafe skill path: ${value}`)
  }
  return parts.join('/')
}

function skillName(document: Buffer, fallback?: string): string {
  const text = document.toString('utf8')
  const frontmatter = /^---\s*\r?\n([\s\S]*?)\r?\n---(?:\s*\r?\n|$)/.exec(text)?.[1]
  const raw = frontmatter?.match(/^name:\s*(.*?)\s*$/m)?.[1]
  const name = raw ? raw.replace(/^(?:'([^']*)'|"([^"]*)")$/, '$1$2') : fallback
  if (!name || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(name) || name === '..') {
    throw new Error('Skill needs a safe frontmatter name')
  }
  safePath(name)
  return name
}

function decodeBase64(value: string): Buffer {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error('Invalid base64 skill data')
  }
  if (value.length > Math.ceil(MAX_ZIP_BYTES / 3) * 4 + 4) throw new Error('Skill input is too large')
  return Buffer.from(value, 'base64')
}

function crc32(bytes: Buffer): number {
  let crc = -1
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  return (crc ^ -1) >>> 0
}

function unzip(zip: Buffer): ImportFile[] {
  if (zip.length > MAX_ZIP_BYTES) throw new Error('ZIP is too large')
  let end = -1
  for (let at = zip.length - 22; at >= Math.max(0, zip.length - 22 - 65535); at--) {
    if (zip.readUInt32LE(at) === 0x06054b50 && at + 22 + zip.readUInt16LE(at + 20) === zip.length) {
      end = at
      break
    }
  }
  if (end < 0 || zip.readUInt16LE(end + 4) !== 0 || zip.readUInt16LE(end + 6) !== 0) throw new Error('Invalid ZIP directory')
  const count = zip.readUInt16LE(end + 10)
  const size = zip.readUInt32LE(end + 12)
  const start = zip.readUInt32LE(end + 16)
  if (count > MAX_FILES || count === 0 || count !== zip.readUInt16LE(end + 8) || start + size !== end) {
    throw new Error('Invalid or oversized ZIP directory')
  }
  const files: ImportFile[] = []
  const seen = new Set<string>()
  let offset = start
  let total = 0
  for (let index = 0; index < count; index++) {
    if (offset + 46 > end || zip.readUInt32LE(offset) !== 0x02014b50) throw new Error('Invalid ZIP entry')
    const flags = zip.readUInt16LE(offset + 8)
    const method = zip.readUInt16LE(offset + 10)
    const checksum = zip.readUInt32LE(offset + 16)
    const compressed = zip.readUInt32LE(offset + 20)
    const expanded = zip.readUInt32LE(offset + 24)
    const nameLength = zip.readUInt16LE(offset + 28)
    const extraLength = zip.readUInt16LE(offset + 30)
    const commentLength = zip.readUInt16LE(offset + 32)
    const external = zip.readUInt32LE(offset + 38)
    const local = zip.readUInt32LE(offset + 42)
    const next = offset + 46 + nameLength + extraLength + commentLength
    if (next > end || nameLength === 0 || flags & 1 || (method !== 0 && method !== 8) ||
        compressed === 0xffffffff || expanded === 0xffffffff || local === 0xffffffff) throw new Error('Unsupported ZIP entry')
    const rawName = new TextDecoder('utf-8', { fatal: true }).decode(zip.subarray(offset + 46, offset + 46 + nameLength))
    const directory = rawName.endsWith('/')
    const path = safePath(directory ? rawName.slice(0, -1) : rawName)
    const mode = external >>> 16
    const kind = mode & 0xf000
    if (kind && kind !== (directory ? 0x4000 : 0x8000)) throw new Error('ZIP links and special files are forbidden')
    if (local + 30 > start || zip.readUInt32LE(local) !== 0x04034b50 ||
        zip.readUInt16LE(local + 8) !== method || zip.readUInt16LE(local + 6) !== flags) throw new Error('Invalid ZIP local entry')
    const localNameLength = zip.readUInt16LE(local + 26)
    const localExtraLength = zip.readUInt16LE(local + 28)
    const dataStart = local + 30 + localNameLength + localExtraLength
    if (dataStart + compressed > start ||
        !zip.subarray(local + 30, local + 30 + localNameLength).equals(zip.subarray(offset + 46, offset + 46 + nameLength))) {
      throw new Error('Invalid ZIP entry bounds')
    }
    if (!directory) {
      if (seen.has(path) || expanded > MAX_FILE_BYTES || total + expanded > MAX_TOTAL_BYTES) throw new Error('Duplicate or oversized ZIP file')
      seen.add(path)
      total += expanded
      const compressedData = zip.subarray(dataStart, dataStart + compressed)
      const data = method === 0 ? compressedData : inflateRawSync(compressedData, { maxOutputLength: MAX_FILE_BYTES + 1 })
      if (data.length !== expanded || crc32(data) !== checksum) throw new Error('Corrupt ZIP file')
      files.push({ path, data })
    }
    offset = next
  }
  if (offset !== end) throw new Error('Invalid ZIP directory length')
  return files
}

function collectSkills(files: ImportFile[]): Skill[] {
  const byPath = new Map(files.map((file) => [file.path.toLowerCase(), file]))
  if (byPath.size !== files.length) throw new Error('Duplicate skill file path')
  const manifests = files.filter((file) => basename(file.path) === 'SKILL.md')
  const groups: Skill[] = manifests.map((manifest) => {
    const folder = dirname(manifest.path).replaceAll('\\', '/')
    const prefix = folder === '.' ? '' : `${folder}/`
    const owned = files.filter((file) => file.path.startsWith(prefix) &&
      !manifests.some((other) => other !== manifest && file.path.startsWith(`${dirname(other.path).replaceAll('\\', '/')}/`)))
      .map((file) => ({ path: file.path.slice(prefix.length), data: file.data }))
    return { name: skillName(manifest.data, folder === '.' ? undefined : basename(folder)), files: owned }
  })
  for (const file of files) {
    if (file.path.toLowerCase().endsWith('.md') && basename(file.path) !== 'SKILL.md' &&
        !manifests.some((manifest) => {
          const folder = dirname(manifest.path).replaceAll('\\', '/')
          return folder === '.' || file.path.startsWith(`${folder}/`)
        })) {
      const header = /^---\s*\r?\n([\s\S]*?)\r?\n---/.exec(file.data.toString('utf8'))?.[1]
      if (!header || !/^name:\s*.+$/m.test(header)) continue
      const name = skillName(file.data)
      groups.push({ name, files: [{ path: 'SKILL.md', data: file.data }] })
    }
  }
  if (groups.length === 0) throw new Error('No skill documents found')
  if (new Set(groups.map((group) => group.name.toLowerCase())).size !== groups.length) throw new Error('Duplicate skill names')
  for (const group of groups) {
    const names = group.files.map((file) => safePath(file.path).toLowerCase())
    if (new Set(names).size !== names.length || !names.includes('skill.md')) throw new Error('Invalid skill files')
  }
  return groups
}

export async function importSkills(input: unknown, skillsRoot: string): Promise<{ installed: string[]; skipped: string[] }> {
  if (!input || typeof input !== 'object' || !('files' in input) || !Array.isArray(input.files) ||
      input.files.length < 1 || input.files.length > MAX_FILES) throw new Error('Invalid skill import input')
  const supplied = input.files as unknown[]
  let total = 0
  const files = supplied.map((item): ImportFile => {
    if (!item || typeof item !== 'object' || !('path' in item) || !('data' in item) ||
        typeof item.path !== 'string' || typeof item.data !== 'string') throw new Error('Invalid skill import file')
    const path = safePath(item.path)
    const data = decodeBase64(item.data)
    total += data.length
    if (total > MAX_ZIP_BYTES || data.length > MAX_ZIP_BYTES) throw new Error('Skill input is too large')
    return { path, data }
  })
  const archive = files.length === 1 && files[0].path.toLowerCase().endsWith('.zip')
  if (!archive && files.some((file) => file.path.toLowerCase().endsWith('.zip'))) throw new Error('ZIP must be the only input file')
  const extracted = archive ? unzip(files[0].data) : files
  if (extracted.length > MAX_FILES || extracted.some((file) => file.data.length > MAX_FILE_BYTES) ||
      extracted.reduce((sum, file) => sum + file.data.length, 0) > MAX_TOTAL_BYTES) throw new Error('Skill files are too large')
  return installGroups(collectSkills(extracted), skillsRoot)
}

async function installGroups(groups: Skill[], skillsRoot: string) {
  await mkdir(skillsRoot, { recursive: true })
  if (!(await lstat(skillsRoot)).isDirectory()) throw new Error('Skills root must be a directory')
  const installed: string[] = []
  const skipped: string[] = []
  for (const group of groups) {
    const destination = join(skillsRoot, group.name)
    try {
      await mkdir(destination)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        skipped.push(group.name)
        continue
      }
      throw error
    }
    try {
      for (const file of group.files) {
        const path = join(destination, ...file.path.split('/'))
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, file.data, { flag: 'wx', mode: 0o600 })
      }
      installed.push(group.name)
    } catch (error) {
      await rm(destination, { recursive: true, force: true })
      throw error
    }
  }
  return { installed, skipped }
}

/** Only a discovered SKILL.md owns its directory. Never copy a loose file's siblings. */
export async function copyLocalSkill(manifest: string, id: string, skillsRoot: string) {
  const files: ImportFile[] = []
  let total = 0
  let entries = 0
  async function collect(path: string, relative: string): Promise<void> {
    if (++entries > 1024 || relative.length > 1024) throw new Error('Skill directory is too large')
    const info = await lstat(path)
    if (info.isSymbolicLink()) throw new Error('Skill links are not supported')
    if (info.isDirectory()) {
      for await (const entry of await opendir(path)) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
        await collect(join(path, entry.name), relative ? relative + '/' + entry.name : entry.name)
      }
      return
    }
    total += info.size
    if (!info.isFile() || files.length >= MAX_FILES || info.size > MAX_FILE_BYTES || total > MAX_TOTAL_BYTES) {
      throw new Error('Unsupported or oversized skill file')
    }
    files.push({ path: safePath(relative), data: await readFile(path) })
  }
  if (basename(manifest) === 'SKILL.md') await collect(dirname(manifest), '')
  else await collect(manifest, 'SKILL.md')
  if (!files.some((file) => file.path === 'SKILL.md')) throw new Error('Missing skill document')
  await installGroups([{ name: safePath('local-' + id), files }], skillsRoot)
}
