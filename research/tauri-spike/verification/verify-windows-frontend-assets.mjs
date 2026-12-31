import { readFile, readdir } from 'node:fs/promises'
import { isAbsolute } from 'node:path'

const [executable, ...extra] = process.argv.slice(2)
if (!executable || !isAbsolute(executable) || extra.length) {
  throw new Error('Usage: node verify-windows-frontend-assets.mjs <absolute extracted AIO executable>')
}

const assets = await readdir(new URL('../workbench-dist/assets/', import.meta.url), { withFileTypes: true })
const expected = assets.filter((entry) => entry.isFile() && /\.(?:css|js)$/.test(entry.name))
if (!expected.some((entry) => entry.name.endsWith('.js')) || !expected.some((entry) => entry.name.endsWith('.css'))) {
  throw new Error('No current Vite JavaScript and CSS assets found. Prepare the workbench before verifying.')
}

// Tauri compresses the contents but embeds the asset paths as lookup keys.
// Vite's content-hashed filenames change when their bundled content changes.
const binary = await readFile(executable)
const missing = expected.filter(({ name }) => !binary.includes(`assets/${name}`))
if (missing.length) {
  throw new Error(`The executable embeds stale workbench assets. Missing: ${missing.map(({ name }) => name).join(', ')}`)
}
console.log(`Verified ${expected.length} current workbench assets in the extracted executable`)
