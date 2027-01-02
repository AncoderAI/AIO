#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const DEFAULT_OUT = join(repoRoot, 'docs/record/plugin-p8/host-freeze')
const REQUIRED_EXTRACTED = [
  'ancoder-tauri-spike.exe',
  'probe-sidecar/node.exe',
  'probe-sidecar/aio-terminal-host.exe',
  'probe-sidecar/workbench-service.cjs',
]

/**
 * @typedef {{ path: string, bytes: number, sha256: string, class: string, immutable: true }} HostInventoryFile
 * @typedef {{ fileCount: number, missingRequired: string[], files: HostInventoryFile[] }} HostInventory
 * @typedef {{ id: string, status: string, reason: string }} BlockedItem
 * @typedef {{ role: string, name: string, path: string, bytes: number, sha256: string, immutable: true }} HostPackage
 * @typedef {{
 *   schema: string,
 *   unit: string,
 *   design: string,
 *   startedUtc: string,
 *   environment: Record<string, string>,
 *   freeze: { status: string, frozenAt: string | null, reason: string },
 *   packages: { setup?: HostPackage, portable?: HostPackage },
 *   extracted: { setup?: HostInventory, portable?: HostInventory },
 *   mutable: {
 *     projectData: { status: string, note: string },
 *     externalPolicy: { status: string, note: string },
 *   },
 *   frontendAssets: { status: string, reason: string, executable?: HostInventoryFile | null },
 *   blocked: BlockedItem[],
 *   notSubstitutedBy: string[],
 *   status: string,
 *   finishedUtc?: string,
 *   indexPath?: string,
 * }} FrozenHostReport
 */

/**
 * @param {Uint8Array | string} data
 * @returns {string}
 */
export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex')
}

/**
 * @param {string} directory
 * @param {string} prefix
 * @param {{ path: string, abs: string }[]} out
 */
function walkFiles(directory, prefix, out) {
  for (const name of readdirSync(directory).sort()) {
    const abs = join(directory, name)
    const path = prefix ? `${prefix}/${name}` : name
    const info = lstatSync(abs)
    if (info.isSymbolicLink()) throw new Error(`Refusing symlink in host inventory: ${path}`)
    if (info.isDirectory()) walkFiles(abs, path.replaceAll('\\', '/'), out)
    else if (info.isFile()) out.push({ path: path.replaceAll('\\', '/'), abs })
    else throw new Error(`Unsupported host file type: ${path}`)
  }
}

/**
 * @param {string} relativePath
 * @returns {{ class: string, immutable: true }}
 */
export function classifyHostFile(relativePath) {
  const path = relativePath.replaceAll('\\', '/')
  if (path === 'ancoder-tauri-spike.exe') return { class: 'executable', immutable: true }
  if (path === 'probe-sidecar/node.exe') return { class: 'bundled-node', immutable: true }
  if (path.startsWith('probe-sidecar/')) return { class: 'sidecar', immutable: true }
  if (path.startsWith('assets/') || path.includes('/assets/')) return { class: 'frontend-asset', immutable: true }
  return { class: 'other-immutable', immutable: true }
}

/**
 * @param {string} packagePath
 * @param {string} extractRoot
 */
function extractPackage(packagePath, extractRoot) {
  mkdirSync(extractRoot, { recursive: true })
  const sevenZip = spawnSync('7z.exe', ['x', packagePath, `-o${extractRoot}`, '-y'], { encoding: 'utf8' })
  if (sevenZip.error || sevenZip.status !== 0) {
    throw new Error(`7z extract failed for ${packagePath}: ${sevenZip.stderr || sevenZip.stdout || sevenZip.error}`)
  }
}

/**
 * @param {string} root
 */
export function inventoryExtractedTree(root) {
  /** @type {{ path: string, abs: string }[]} */
  const files = []
  walkFiles(root, '', files)
  const entries = files.map((file) => {
    const bytes = readFileSync(file.abs)
    return {
      path: file.path,
      bytes: bytes.length,
      sha256: sha256Hex(bytes),
      ...classifyHostFile(file.path),
    }
  }).sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
  const missing = REQUIRED_EXTRACTED.filter((path) => !entries.some((entry) => entry.path === path || entry.path.endsWith(`/${path}`)))
  return { fileCount: entries.length, missingRequired: missing, files: entries }
}

/**
 * @param {string} filePath
 * @param {string} role
 * @returns {HostPackage}
 */
function hashPackage(filePath, role) {
  const info = lstatSync(filePath)
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`${role} must be a regular file`)
  const bytes = readFileSync(filePath)
  return {
    role,
    name: basename(filePath),
    path: filePath,
    bytes: bytes.length,
    sha256: sha256Hex(bytes),
    immutable: true,
  }
}

/**
 * @param {{ hasPackages: boolean }} input
 */
function blockedItems(input) {
  /** @type {{ id: string, status: string, reason: string }[]} */
  const items = [
    {
      id: 'f-not-merged',
      status: 'blocked',
      reason: 'Unit F host integration is still changing shared host files; P8 frozen dual packages were not built this round',
    },
  ]
  if (!input.hasPackages) {
    items.push({
      id: 'no-frozen-host-packages',
      status: 'blocked',
      reason: 'No current P8 installer/portable packages are available to freeze; D:\\Github\\Ancoder\\AIO\\release is empty and this round must not package desktop dual packages',
    })
  }
  items.push(
    {
      id: 'real-acl',
      status: 'blocked',
      reason: 'No real protected-policy deployment authority; elevated/real ACL paths were not exercised',
    },
    {
      id: 'native-confirmation',
      status: 'blocked',
      reason: 'Native confirmation on frozen dual packages was not run; F host bridge is not merged',
    },
    {
      id: 'third-party-signature',
      status: 'blocked',
      reason: 'No independent third-party publisher or real SDK/release signing keys',
    },
    {
      id: 'dual-package-l11',
      status: 'blocked',
      reason: 'Windows installer and portable L11 on a frozen P8 host was not executed; P3b/P7/L12 results are not substitutes',
    },
    {
      id: 'sdk-release-signature',
      status: 'blocked',
      reason: 'SDK .sdk.json/.sdk.sig.json require a root-authorized SDK release key from the protected management channel',
    },
  )
  return items
}

/**
 * @param {{
 *   setupPath?: string
 *   portablePath?: string
 *   setupRoot?: string
 *   portableRoot?: string
 *   outputDirectory?: string
 *   extractRoot?: string
 * }} [options]
 */
export function inventoryFrozenHost(options = {}) {
  const outputDirectory = resolve(options.outputDirectory ?? DEFAULT_OUT)
  const repoRelative = relative(repoRoot, outputDirectory)
  const insideRepo = repoRelative && !repoRelative.startsWith('..') && !isAbsolute(repoRelative)
  if (insideRepo) {
    const allowed = relative(join(repoRoot, 'docs/record'), outputDirectory)
    if (allowed.startsWith('..') || isAbsolute(allowed)) {
      throw new Error('Refusing to write host inventory inside the git worktree outside docs/record')
    }
  }

  const startedUtc = new Date().toISOString()
  /** @type {FrozenHostReport} */
  const report = {
    schema: 'aio.plugin-p8.frozen-host-inventory.v1',
    unit: 'G',
    design: 'docs/plugin/P8-DESIGN.md §7 step 1',
    startedUtc,
    environment: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      cwd: process.cwd(),
    },
    freeze: {
      status: 'blocked',
      frozenAt: null,
      reason: 'Host is not frozen: unit F is unmerged and this round is forbidden from packaging desktop dual packages',
    },
    packages: {},
    extracted: {},
    mutable: {
      projectData: { status: 'listed-separately', note: 'Mutable project data is outside the host package and was not inventoried as immutable' },
      externalPolicy: { status: 'listed-separately', note: 'External protected policy is not part of the host package and was not present' },
    },
    frontendAssets: {
      status: 'blocked',
      reason: 'Frontend assets are embedded in ancoder-tauri-spike.exe; current workbench-dist is absent and no frozen executable was available to hash asset names',
    },
    blocked: blockedItems({ hasPackages: Boolean(options.setupPath && options.portablePath) }),
    notSubstitutedBy: ['P3b', 'P7', 'L12'],
    status: 'blocked',
  }

  const extractBase = options.extractRoot ?? mkdtempSync(join(tmpdir(), 'aio-plugin-p8-host-'))
  const createdExtract = !options.extractRoot
  try {
    if (options.setupPath) {
      report.packages = { ...report.packages, setup: hashPackage(resolve(options.setupPath), 'installer') }
    }
    if (options.portablePath) {
      report.packages = { ...report.packages, portable: hashPackage(resolve(options.portablePath), 'portable') }
    }

    const setupRoot = options.setupRoot
      ?? (options.setupPath ? join(extractBase, 'setup') : undefined)
    const portableRoot = options.portableRoot
      ?? (options.portablePath ? join(extractBase, 'portable') : undefined)

    if (options.setupPath && !options.setupRoot) extractPackage(resolve(options.setupPath), /** @type {string} */ (setupRoot))
    if (options.portablePath && !options.portableRoot) extractPackage(resolve(options.portablePath), /** @type {string} */ (portableRoot))

    if (setupRoot && existsSync(setupRoot)) {
      const inventory = inventoryExtractedTree(setupRoot)
      report.extracted = { ...report.extracted, setup: inventory }
      if (!inventory.missingRequired.length) {
        report.frontendAssets = {
          status: 'partial',
          reason: 'Hashed extracted host files; embedded frontend asset names still require the frozen executable bytes',
          executable: inventory.files.find((file) => file.path.endsWith('ancoder-tauri-spike.exe')) ?? null,
        }
      }
    }
    if (portableRoot && existsSync(portableRoot)) {
      report.extracted = {
        ...report.extracted,
        portable: inventoryExtractedTree(portableRoot),
      }
    }

    const haveBothPackages = Boolean(options.setupPath && options.portablePath)
    const haveExtracted = Boolean(setupRoot && portableRoot && existsSync(setupRoot) && existsSync(portableRoot))
    if (haveBothPackages && haveExtracted) {
      report.freeze = {
        status: 'inventoried-not-frozen',
        frozenAt: null,
        reason: 'Package bytes were hashed, but this is not a P8 freeze while unit F remains unmerged',
      }
      report.status = 'blocked'
    }
  } finally {
    if (createdExtract) rmSync(extractBase, { recursive: true, force: true })
  }

  report.finishedUtc = new Date().toISOString()
  mkdirSync(outputDirectory, { recursive: true })
  const indexPath = join(outputDirectory, 'index.json')
  writeFileSync(indexPath, `${JSON.stringify(report, null, 2)}\n`)

  const sumsLines = []
  const packages = report.packages
  if (packages.setup) sumsLines.push(`${packages.setup.sha256}  ${packages.setup.name}`)
  if (packages.portable) sumsLines.push(`${packages.portable.sha256}  ${packages.portable.name}`)
  sumsLines.sort()
  writeFileSync(join(outputDirectory, 'SHA256SUMS.txt'), sumsLines.length ? `${sumsLines.join('\n')}\n` : '')
  for (const role of /** @type {const} */ (['setup', 'portable'])) {
    const inventory = report.extracted[role]
    if (!inventory) continue
    const lines = inventory.files.map((file) => `${file.sha256}  ${file.path}`)
    writeFileSync(join(outputDirectory, `${role}.files.SHA256SUMS.txt`), lines.length ? `${lines.join('\n')}\n` : '')
  }
  writeFileSync(join(outputDirectory, 'FORMAT.txt'), [
    'aio.plugin-p8.frozen-host-inventory.v1',
    'Each immutable file: path, bytes, lowercase SHA-256, class, immutable=true.',
    'SHA256SUMS.txt covers installer/portable package files only: lowercase sha256, two spaces, file name, LF, ascending.',
    'setup.files.SHA256SUMS.txt and portable.files.SHA256SUMS.txt cover extracted immutable host files: lowercase sha256, two spaces, relative path, LF, path ascending.',
    'Mutable project data and external policy are listed separately and never mixed into the immutable host list.',
    'status=blocked when F is unmerged, packages are missing, or L11/ACL/native confirmation/third-party signing were not executed.',
    'P3b, P7 and L12 evidence must not be copied in as P8 L11 pass results.',
    '',
  ].join('\n'))
  return { ...report, indexPath }
}

function parseArgs(argv) {
  /** @type {{ setupPath?: string, portablePath?: string, setupRoot?: string, portableRoot?: string, outputDirectory?: string, extractRoot?: string }} */
  const options = {}
  for (let index = 0; index < argv.length; index++) {
    const item = argv[index]
    if (item === '--setup') options.setupPath = argv[++index]
    else if (item === '--portable') options.portablePath = argv[++index]
    else if (item === '--setup-root') options.setupRoot = argv[++index]
    else if (item === '--portable-root') options.portableRoot = argv[++index]
    else if (item === '--out') options.outputDirectory = argv[++index]
    else if (item === '--extract-root') options.extractRoot = argv[++index]
    else throw new Error(`Unknown argument: ${item}`)
  }
  return options
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const report = inventoryFrozenHost(parseArgs(process.argv.slice(2)))
    process.stdout.write(`${JSON.stringify({
      ok: true,
      status: report.status,
      indexPath: report.indexPath,
      blocked: report.blocked,
    }, null, 2)}\n`)
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
