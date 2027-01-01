import type { ProjectPackages, ResourcePackage } from '../../../research/tauri-spike/contracts/plugins/packages'
import { packageDigest } from '../../../research/tauri-spike/platform/plugins/packages'

export const manifest = JSON.stringify({
  publisher: 'aio',
  id: 'pilot-wiki',
  version: '1.0.0',
  hostApi: 1,
  contributions: [
    {
      id: 'wiki-search',
      kind: 'skill',
      entry: 'AIO P5 wiki pilot: read-only project Wiki search with Chinese and English keywords. 只读项目 Wiki 检索，支持中英文关键词。',
      activation: 'manual',
      permissions: [],
      provides: [],
      requires: [],
      optional: [],
    },
  ],
} satisfies ResourcePackage)

export const wikiDigest = packageDigest(manifest)

export interface WikiPage {
  id: string
  title: string
  text: string
  keywords?: readonly string[]
  expiresAt?: number
  deleted?: boolean
}

export interface WikiHit {
  id: string
  title: string
  text: string
  score: number
}

type Store = { readonly readOnly: boolean; project(id: string): Pick<ProjectPackages, 'packages'> }

function normalize(value: string) {
  return value.normalize('NFKC').toLowerCase()
}

function termsOf(query: string) {
  return [...new Set(normalize(query).match(/[a-z0-9_]+|[\u3400-\u9fff]+/gu) ?? [])]
}

function prepare(page: WikiPage) {
  if (
    !page ||
    typeof page.id !== 'string' ||
    !page.id.trim() ||
    typeof page.title !== 'string' ||
    typeof page.text !== 'string' ||
    (page.expiresAt !== undefined && (typeof page.expiresAt !== 'number' || !Number.isFinite(page.expiresAt))) ||
    (page.deleted !== undefined && typeof page.deleted !== 'boolean') ||
    (page.keywords !== undefined && (!Array.isArray(page.keywords) || page.keywords.some((word) => typeof word !== 'string')))
  ) {
    throw new TypeError('Invalid wiki page')
  }
  const title = normalize(page.title)
  const text = normalize(page.text)
  const keywords = normalize((page.keywords ?? []).join('\n'))
  return { page, title, text, keywords, haystack: `${title}\n${keywords}\n${text}` }
}

export function createWiki(store: Store, pages: (projectId: string) => readonly WikiPage[], now: () => number = Date.now) {
  return {
    search(projectId: string, query: string): WikiHit[] {
      if (store.readOnly) throw new Error('Wiki catalog is read-only')
      const bound = store.project(projectId).packages.some((item) => item.digest === wikiDigest)
      if (!bound) throw new Error('Wiki package not bound to project')
      if (typeof query !== 'string' || query.length > 1024) throw new TypeError('Invalid wiki query')
      const terms = termsOf(query)
      if (!terms.length) return []

      const current = now()
      const hits: WikiHit[] = []
      for (const raw of pages(projectId)) {
        const doc = prepare(raw)
        const { page } = doc
        if (page.deleted || (page.expiresAt !== undefined && page.expiresAt <= current)) continue
        if (!terms.every((term) => doc.haystack.includes(term))) continue
        let score = 0
        for (const term of terms) {
          if (doc.title.includes(term)) score += 3
          else if (doc.keywords.includes(term)) score += 2
          else score += 1
        }
        hits.push({ id: page.id, title: page.title, text: page.text, score })
      }
      return hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id, 'en'))
    },
  }
}
