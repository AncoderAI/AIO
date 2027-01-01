import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished } from 'vitest'
import { parsePackage } from '../../../research/tauri-spike/contracts/plugins/packages'
import { openPackages, packageDigest } from '../../../research/tauri-spike/platform/plugins/packages'
import { createWiki, manifest, type WikiPage, wikiDigest } from './wiki'

function open() {
  const db = new DatabaseSync(':memory:')
  onTestFinished(() => db.close())
  return openPackages(db, new Set([wikiDigest]))
}

it('exports a parseable static manifest that binds through real SQLite', () => {
  const parsed = parsePackage(manifest)
  expect(parsed).toEqual(JSON.parse(manifest))
  expect(parsed).toMatchObject({ publisher: 'aio', id: 'pilot-wiki', version: '1.0.0', hostApi: 1 })
  expect(parsed.contributions).toHaveLength(1)
  expect(parsed.contributions[0]).toMatchObject({
    kind: 'skill',
    activation: 'manual',
    permissions: [],
    provides: [],
    requires: [],
    optional: [],
  })
  expect(['skill', 'command', 'panel']).toContain(parsed.contributions[0].kind)
  expect(parsed.contributions[0].entry.trim()).not.toBe('')
  expect(wikiDigest).toBe(packageDigest(manifest))

  const store = open()
  expect(store.readOnly).toBe(false)
  expect(store.apply('alpha', { bind: [manifest] }).packages.map((item) => item.digest)).toEqual([wikiDigest])
  expect(store.project('alpha').packages.map((item) => item.digest)).toEqual([wikiDigest])
  expect(store.project('beta')).toEqual({ packages: [], locks: [] })
})

it('searches Chinese and English keywords read-only and hides expired or deleted pages', () => {
  const store = open()
  store.apply('alpha', { bind: [manifest] })
  let current = 1_000
  const pages: WikiPage[] = [
    { id: 'cache', title: '缓存策略 Cache Guide', text: '项目隔离, project isolation and read-only search.', keywords: ['wiki'] },
    { id: 'boundary', title: 'Guide', text: '中文关键词 检索', expiresAt: 2_000 },
    { id: 'expired', title: 'Expired cache', text: 'expired', expiresAt: 1_000 },
    { id: 'deleted', title: 'Deleted cache', text: 'deleted', deleted: true },
  ]
  const wiki = createWiki(
    store,
    () => pages,
    () => current,
  )

  expect(wiki.search('alpha', 'cache').map((hit) => hit.id)).toEqual(['cache'])
  expect(wiki.search('alpha', 'CACHE').map((hit) => hit.id)).toEqual(['cache'])
  expect(wiki.search('alpha', '缓存').map((hit) => hit.id)).toEqual(['cache'])
  expect(wiki.search('alpha', '缓存 cache').map((hit) => hit.id)).toEqual(['cache'])
  expect(wiki.search('alpha', '项目隔离').map((hit) => hit.id)).toEqual(['cache'])
  expect(wiki.search('alpha', 'isolation').map((hit) => hit.id)).toEqual(['cache'])
  expect(wiki.search('alpha', 'wiki').map((hit) => hit.id)).toEqual(['cache'])
  expect(wiki.search('alpha', '中文，检索').map((hit) => hit.id)).toEqual(['boundary'])
  expect(wiki.search('alpha', 'missing')).toEqual([])
  expect(wiki.search('alpha', '   ')).toEqual([])
  expect(wiki.search('alpha', '!!!')).toEqual([])
  expect(wiki.search('alpha', 'cache')[0]).toMatchObject({ title: '缓存策略 Cache Guide', text: '项目隔离, project isolation and read-only search.' })

  current = 1_999
  expect(wiki.search('alpha', '检索').map((hit) => hit.id)).toEqual(['boundary'])
  current = 2_000
  expect(wiki.search('alpha', '检索')).toEqual([])
})

it('isolates projects and rejects calls without that project binding', () => {
  const store = open()
  const data: Record<string, WikiPage[]> = {
    alpha: [{ id: 'alpha-cache', title: 'Alpha cache', text: '缓存' }],
    beta: [{ id: 'beta-cache', title: 'Beta cache', text: '缓存' }],
  }
  const wiki = createWiki(store, (id) => data[id] ?? [])

  expect(() => wiki.search('alpha', 'cache')).toThrow('not bound')
  store.apply('alpha', { bind: [manifest] })
  expect(() => wiki.search('beta', '缓存')).toThrow('not bound')
  expect(wiki.search('alpha', '缓存').map((hit) => hit.id)).toEqual(['alpha-cache'])

  store.apply('beta', { bind: [manifest] })
  expect(wiki.search('alpha', 'cache').map((hit) => hit.id)).toEqual(['alpha-cache'])
  expect(wiki.search('beta', 'cache').map((hit) => hit.id)).toEqual(['beta-cache'])

  store.apply('alpha', { unbind: [wikiDigest] })
  expect(() => wiki.search('alpha', 'cache')).toThrow('not bound')
  expect(wiki.search('beta', '缓存').map((hit) => hit.id)).toEqual(['beta-cache'])
})

it('requires binding on every call and refreshes deletion, reinstall and boundary state', () => {
  const store = open()
  let pages: WikiPage[] = [{ id: 'one', title: 'Cache', text: '缓存' }]
  const wiki = createWiki(
    store,
    () => pages,
    () => 100,
  )

  store.apply('alpha', { bind: [manifest] })
  expect(wiki.search('alpha', 'cache').map((hit) => hit.id)).toEqual(['one'])

  const oldTicket = store.installed()[0]
  store.apply('alpha', { unbind: [wikiDigest] })
  expect(() => wiki.search('alpha', 'cache')).toThrow('not bound')
  expect(store.collect(oldTicket)).toBe(true)
  expect(store.installed()).toEqual([])

  pages = [{ id: 'two', title: 'Cache', text: '重新安装' }]
  store.apply('alpha', { bind: [manifest] })
  const newTicket = store.installed()[0]
  expect(newTicket.generation).not.toBe(oldTicket.generation)
  expect(wiki.search('alpha', 'cache').map((hit) => hit.id)).toEqual(['two'])
  expect(wiki.search('alpha', '重新安装').map((hit) => hit.id)).toEqual(['two'])

  pages = [{ id: 'boundary', title: 'Boundary', text: 'edge' }]
  expect(wiki.search('alpha', 'boundary').map((hit) => hit.id)).toEqual(['boundary'])
  expect(wiki.search('alpha', 'edge').map((hit) => hit.id)).toEqual(['boundary'])
  pages = [{ id: 'third', title: 'Cache', text: '第三' }]
  expect(wiki.search('alpha', 'cache').map((hit) => hit.id)).toEqual(['third'])

  expect(() => wiki.search('alpha', 1 as never)).toThrow('Invalid wiki query')
  expect(() => wiki.search('alpha', 'x'.repeat(1_025))).toThrow('Invalid wiki query')
  expect(() => wiki.search('', 'cache')).toThrow('Invalid key')
  pages = [{ id: 'bad', title: 'Missing text' } as never]
  expect(() => wiki.search('alpha', 'bad')).toThrow('Invalid wiki page')
  pages = [{ id: 'bad-expiry', title: 'Expiry', text: 'x', expiresAt: Number.NaN }]
  expect(() => wiki.search('alpha', 'expiry')).toThrow('Invalid wiki page')
})

it('reflects in-place removals, replacements and field edits in the same source array', () => {
  const store = open()
  store.apply('alpha', { bind: [manifest] })
  const pages: WikiPage[] = [{ id: 'one', title: 'Cache Guide', text: '缓存正文', keywords: ['alpha'] }]
  const wiki = createWiki(
    store,
    () => pages,
    () => 100,
  )
  expect(wiki.search('alpha', 'cache').map((hit) => hit.id)).toEqual(['one'])
  expect(wiki.search('alpha', '缓存').map((hit) => hit.id)).toEqual(['one'])
  expect(wiki.search('alpha', 'alpha').map((hit) => hit.id)).toEqual(['one'])

  pages[0].title = 'Renamed'
  pages[0].text = 'updated body'
  pages[0].keywords = ['beta']
  expect(wiki.search('alpha', 'cache')).toEqual([])
  expect(wiki.search('alpha', '缓存')).toEqual([])
  expect(wiki.search('alpha', 'alpha')).toEqual([])
  expect(wiki.search('alpha', 'beta').map((hit) => hit.id)).toEqual(['one'])
  expect(wiki.search('alpha', 'updated').map((hit) => hit.id)).toEqual(['one'])

  pages[0] = { id: 'two', title: 'Replacement', text: 'new 内容', keywords: ['gamma'] }
  expect(wiki.search('alpha', 'updated')).toEqual([])
  expect(wiki.search('alpha', 'beta')).toEqual([])
  expect(wiki.search('alpha', 'gamma').map((hit) => hit.id)).toEqual(['two'])
  expect(wiki.search('alpha', '内容').map((hit) => hit.id)).toEqual(['two'])

  pages[0] = { id: 'three', title: 'Cache', text: 'temp', expiresAt: 101 }
  expect(wiki.search('alpha', 'cache').map((hit) => hit.id)).toEqual(['three'])
  pages[0] = { id: 'three', title: 'Cache', text: 'expired', expiresAt: 100 }
  expect(wiki.search('alpha', 'cache')).toEqual([])

  pages.splice(0, 1, { id: 'four', title: 'Fresh', text: '保留' })
  expect(wiki.search('alpha', 'cache')).toEqual([])
  pages.length = 0
  expect(wiki.search('alpha', 'fresh')).toEqual([])
  expect(wiki.search('alpha', '保留')).toEqual([])
})

it('rejects read-only catalogs and catalog or source read failures', () => {
  const db = new DatabaseSync(':memory:')
  onTestFinished(() => db.close())
  const store = openPackages(db, new Set([wikiDigest]))
  store.apply('alpha', { bind: [manifest] })
  let reads = 0
  const wiki = createWiki(store, () => {
    reads++
    return [{ id: 'one', title: 'Cache', text: 'x' }]
  })
  expect(wiki.search('alpha', 'cache').map((hit) => hit.id)).toEqual(['one'])
  expect(reads).toBe(1)

  db.exec('UPDATE catalog SET format=2')
  expect(store.readOnly).toBe(true)
  expect(() => wiki.search('alpha', 'cache')).toThrow('read-only')
  expect(reads).toBe(1)

  const corrupt = new DatabaseSync(':memory:')
  onTestFinished(() => corrupt.close())
  const corruptStore = openPackages(corrupt, new Set([wikiDigest]))
  corruptStore.apply('alpha', { bind: [manifest] })
  const brokenSource = createWiki(corruptStore, () => {
    throw Error('source failed')
  })
  expect(() => brokenSource.search('alpha', 'cache')).toThrow('source failed')
  corrupt.exec("DELETE FROM resolutions WHERE project='alpha'")
  expect(() => createWiki(corruptStore, () => []).search('alpha', 'cache')).toThrow('Missing locks')
})
