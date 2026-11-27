import { createHash } from 'node:crypto'
import { chmod, cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ptySource = new URL('../../node_modules/node-pty/', import.meta.url)

function ptyEntries(platform, architecture) {
  return ['lib/', 'LICENSE', 'package.json', 'prebuilds/' + platform + '-' + architecture + '/']
}

async function ptyFiles(directory, relative = '') {
  const paths = []
  for (const entry of await readdir(resolve(directory, relative), { withFileTypes: true })) {
    const name = relative ? `${relative}/${entry.name}` : entry.name
    if (entry.isSymbolicLink()) throw new Error(`Unexpected link in node-pty resources: ${name}`)
    if (entry.isDirectory()) paths.push(...await ptyFiles(directory, name))
    else paths.push(name)
  }
  return paths
}

async function verifyPtyInventory(directory, platform, architecture) {
  const source = fileURLToPath(ptySource)
  const expected = []
  for (const entry of ptyEntries(platform, architecture)) {
    if (entry.endsWith('/')) expected.push(...await ptyFiles(source, entry.slice(0, -1)))
    else expected.push(entry)
  }
  const expectedFiles = expected.filter((file) => !file.endsWith('.pdb')).sort()
  const actualFiles = (await ptyFiles(directory)).sort()
  if (JSON.stringify(expectedFiles) !== JSON.stringify(actualFiles)) {
    throw new Error('node-pty resource list does not match the selected ' + platform + '-' + architecture + ' prebuild')
  }
  return { source, expectedFiles }
}

async function verifyPty(directory, platform, architecture) {
  const { source, expectedFiles } = await verifyPtyInventory(directory, platform, architecture)
  for (const file of expectedFiles) {
    const [original, packaged] = await Promise.all([
      readFile(resolve(source, file)),
      readFile(resolve(directory, file)),
    ])
    if (!original.equals(packaged)) throw new Error(`node-pty resource mismatch: ${file}`)
  }
}

const [, , source, expectedHash] = process.argv
if (source === '--verify-windows-pty') {
  await verifyPty(resolve(expectedHash), 'win32', process.arch)
  console.log('Verified staged Windows node-pty resource inventory and content')
  process.exit(0)
}
if (source === '--verify-pty-inventory') {
  const [, , , platform, architecture, directory] = process.argv
  if (!platform || !architecture || !directory) {
    throw new Error('Usage: node stage-node.mjs --verify-pty-inventory <platform> <architecture> <node-pty directory>')
  }
  await verifyPtyInventory(resolve(directory), platform, architecture)
  console.log('Verified packaged ' + platform + '-' + architecture + ' node-pty resource inventory')
  process.exit(0)
}
if (source === '--verify-pty') {
  const [, , , platform, architecture, directory] = process.argv
  if (!platform || !architecture || !directory) {
    throw new Error('Usage: node stage-node.mjs --verify-pty <platform> <architecture> <node-pty directory>')
  }
  await verifyPty(resolve(directory), platform, architecture)
  console.log('Verified staged ' + platform + '-' + architecture + ' node-pty resource inventory and content')
  process.exit(0)
}
if (!source || !/^[a-f\d]{64}$/i.test(expectedHash ?? '')) {
  throw new Error('Usage: node stage-node.mjs <node executable> <trusted SHA-256>')
}
const bytes = await readFile(source)
const actualHash = createHash('sha256').update(bytes).digest('hex')
if (actualHash !== expectedHash.toLowerCase()) throw new Error('Node executable checksum mismatch')
const name = process.platform === 'win32' ? 'node.exe' : 'node'
const destination = new URL(`./sidecar/${name}`, import.meta.url)
// Windows locks running binaries. A verified, identical staged copy is ready to use.
const current = await readFile(destination).catch((error) => {
  if (error.code === 'ENOENT') return null
  throw error
})
if (!current?.equals(bytes)) await writeFile(destination, bytes)
if (process.platform !== 'win32') await chmod(destination, 0o755)
console.log(`Staged ${name} (SHA-256 ${actualHash})`)

if (process.platform !== 'win32' && process.platform !== 'darwin') process.exit(0)

const vendorRoot = new URL('./sidecar/node_modules/node-pty/', import.meta.url)
const alreadyStaged = await verifyPty(fileURLToPath(vendorRoot), process.platform, process.arch).then(() => true, () => false)
if (alreadyStaged) {
  console.log('Verified existing ' + process.platform + '-' + process.arch + ' node-pty prebuilds')
  process.exit(0)
}
await rm(vendorRoot, { recursive: true, force: true })
await mkdir(new URL('prebuilds/', vendorRoot), { recursive: true })
for (const entry of ptyEntries(process.platform, process.arch)) {
  await cp(new URL(entry, ptySource), new URL(entry, vendorRoot), {
    recursive: true,
    filter: (path) => !path.endsWith('.pdb'),
  })
}
if (process.platform !== 'win32') {
  await chmod(new URL('prebuilds/' + process.platform + '-' + process.arch + '/spawn-helper', vendorRoot), 0o755)
}
await verifyPty(fileURLToPath(vendorRoot), process.platform, process.arch)
console.log('Staged node-pty ' + process.platform + '-' + process.arch + ' prebuilds')
