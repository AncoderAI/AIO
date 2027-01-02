import { crc32, inflateRawSync } from 'node:zlib'

const LOCAL_SIG = 0x04034b50
const CENTRAL_SIG = 0x02014b50
const EOCD_SIG = 0x06054b50
const UTF8_FLAG = 0x800
const STORE = 0
const DOS_TIME = 0
const DOS_DATE = 0x0021

/**
 * @param {string} name
 * @returns {string}
 */
export function normalizeZipName(name) {
  if (typeof name !== 'string' || !name) throw new Error('ZIP entry name is required')
  const normalized = name.replaceAll('\\', '/')
  if (normalized.startsWith('/') || normalized.includes('..') || normalized.includes('\0') || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`Unsafe ZIP entry name: ${name}`)
  }
  if (normalized.endsWith('/')) throw new Error(`Directory ZIP entries are not used: ${name}`)
  return normalized
}

/**
 * @param {Buffer} buffer
 * @param {number} offset
 * @param {number} value
 */
function writeU16(buffer, offset, value) {
  buffer.writeUInt16LE(value, offset)
}

/**
 * @param {Buffer} buffer
 * @param {number} offset
 * @param {number} value
 */
function writeU32(buffer, offset, value) {
  buffer.writeUInt32LE(value >>> 0, offset)
}

/**
 * Deterministic stored ZIP: UTF-8 names, sorted, DOS epoch 1980-01-01, no extra fields.
 * @param {readonly { name: string, bytes: Uint8Array }[]} files
 * @returns {Buffer}
 */
export function createStoredZip(files) {
  if (!Array.isArray(files) || files.length === 0) throw new Error('ZIP requires at least one file')
  const entries = files.map((file) => {
    const name = normalizeZipName(file.name)
    if (!(file.bytes instanceof Uint8Array)) throw new Error(`Invalid bytes for ${name}`)
    const data = Buffer.from(file.bytes)
    return { name, data, crc: crc32(data) >>> 0, nameBytes: Buffer.from(name, 'utf8') }
  }).sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  if (new Set(entries.map((entry) => entry.name)).size !== entries.length) throw new Error('Duplicate ZIP entry name')

  const locals = []
  const centrals = []
  let offset = 0
  for (const entry of entries) {
    const local = Buffer.alloc(30 + entry.nameBytes.length)
    writeU32(local, 0, LOCAL_SIG)
    writeU16(local, 4, 20)
    writeU16(local, 6, UTF8_FLAG)
    writeU16(local, 8, STORE)
    writeU16(local, 10, DOS_TIME)
    writeU16(local, 12, DOS_DATE)
    writeU32(local, 14, entry.crc)
    writeU32(local, 18, entry.data.length)
    writeU32(local, 22, entry.data.length)
    writeU16(local, 26, entry.nameBytes.length)
    writeU16(local, 28, 0)
    entry.nameBytes.copy(local, 30)
    locals.push(local, entry.data)

    const central = Buffer.alloc(46 + entry.nameBytes.length)
    writeU32(central, 0, CENTRAL_SIG)
    writeU16(central, 4, 20)
    writeU16(central, 6, 20)
    writeU16(central, 8, UTF8_FLAG)
    writeU16(central, 10, STORE)
    writeU16(central, 12, DOS_TIME)
    writeU16(central, 14, DOS_DATE)
    writeU32(central, 16, entry.crc)
    writeU32(central, 20, entry.data.length)
    writeU32(central, 24, entry.data.length)
    writeU16(central, 28, entry.nameBytes.length)
    writeU16(central, 30, 0)
    writeU16(central, 32, 0)
    writeU16(central, 34, 0)
    writeU16(central, 36, 0)
    writeU32(central, 38, 0)
    writeU32(central, 42, offset)
    entry.nameBytes.copy(central, 46)
    centrals.push(central)
    offset += local.length + entry.data.length
  }

  const centralDir = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  writeU32(eocd, 0, EOCD_SIG)
  writeU16(eocd, 4, 0)
  writeU16(eocd, 6, 0)
  writeU16(eocd, 8, entries.length)
  writeU16(eocd, 10, entries.length)
  writeU32(eocd, 12, centralDir.length)
  writeU32(eocd, 16, offset)
  writeU16(eocd, 20, 0)
  return Buffer.concat([...locals, centralDir, eocd])
}

/**
 * Accepts any byte view; `Buffer` is assignable to `Uint8Array`.
 * @param {Uint8Array} zip
 * @returns {{ name: string, bytes: Buffer }[]}
 */
export function readStoredZip(zip) {
  if (!Buffer.isBuffer(zip) && !(zip instanceof Uint8Array)) throw new Error('Expected ZIP bytes')
  const bytes = Buffer.from(zip)
  if (bytes.length < 22) throw new Error('ZIP is too small')
  let eocd = -1
  for (let index = bytes.length - 22; index >= 0; index--) {
    if (bytes.readUInt32LE(index) === EOCD_SIG) {
      eocd = index
      break
    }
  }
  if (eocd < 0) throw new Error('ZIP end of central directory is missing')
  const count = bytes.readUInt16LE(eocd + 10)
  const centralSize = bytes.readUInt32LE(eocd + 12)
  const centralOffset = bytes.readUInt32LE(eocd + 16)
  if (centralOffset + centralSize > eocd) throw new Error('ZIP central directory is truncated')
  /** @type {{ name: string, bytes: Buffer }[]} */
  const files = []
  let cursor = centralOffset
  for (let index = 0; index < count; index++) {
    if (bytes.readUInt32LE(cursor) !== CENTRAL_SIG) throw new Error('Invalid ZIP central directory entry')
    const flags = bytes.readUInt16LE(cursor + 8)
    const method = bytes.readUInt16LE(cursor + 10)
    const crc = bytes.readUInt32LE(cursor + 16)
    const compressed = bytes.readUInt32LE(cursor + 20)
    const uncompressed = bytes.readUInt32LE(cursor + 24)
    const nameLen = bytes.readUInt16LE(cursor + 28)
    const extraLen = bytes.readUInt16LE(cursor + 30)
    const commentLen = bytes.readUInt16LE(cursor + 32)
    const localOffset = bytes.readUInt32LE(cursor + 42)
    const name = normalizeZipName(bytes.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8'))
    if (flags & 1) throw new Error(`Encrypted ZIP entry is not allowed: ${name}`)
    if (bytes.readUInt32LE(localOffset) !== LOCAL_SIG) throw new Error(`Invalid ZIP local header: ${name}`)
    const localNameLen = bytes.readUInt16LE(localOffset + 26)
    const localExtraLen = bytes.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const payload = bytes.subarray(dataStart, dataStart + compressed)
    /** @type {Buffer} */
    let data
    if (method === STORE) data = Buffer.from(payload)
    else if (method === 8) data = inflateRawSync(payload)
    else throw new Error(`Unsupported ZIP method ${method} for ${name}`)
    if (data.length !== uncompressed) throw new Error(`ZIP size mismatch: ${name}`)
    if ((crc32(data) >>> 0) !== crc) throw new Error(`ZIP CRC mismatch: ${name}`)
    files.push({ name, bytes: data })
    cursor += 46 + nameLen + extraLen + commentLen
  }
  files.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  return files
}
