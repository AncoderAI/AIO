import { describe, expect, it } from 'vitest'
import {
  buildWikiSnapshot,
  validateWikiFiles,
  WIKI_MAX_FILES,
  WIKI_MAX_FILE_BYTES,
  WIKI_MAX_QUERY_LENGTH,
  WIKI_MAX_TOTAL_BYTES,
} from '../../src/lib/wiki-search'

describe('wiki snapshot search', () => {
  it('searches multiple Markdown files in Chinese and English and returns clean snippets', () => {
    const snapshot = buildWikiSnapshot([
      {
        name: 'cache.md',
        content: '---\ntitle: "缓存策略 **Cache** Guide"\n---\n# Ignored heading\n项目隔离 and **read-only** search with [docs](https://example.test/private).\n',
      },
      {
        name: 'ops.markdown',
        content: '# 运维 Runbook\n重启前先检查 `缓存`；then restart safely.\n',
      },
      {
        name: 'plain.md',
        content: '只有正文，没有标题。',
      },
    ])

    expect(snapshot.fileCount).toBe(3)
    expect(snapshot.search('CACHE').map(hit => hit.title)).toEqual(['缓存策略 Cache Guide'])
    expect(snapshot.search('缓存 cache').map(hit => hit.title)).toEqual(['缓存策略 Cache Guide'])
    expect(snapshot.search('缓存').map(hit => hit.title)).toEqual(['缓存策略 Cache Guide', '运维 Runbook'])
    expect(snapshot.search('项目隔离').map(hit => hit.title)).toEqual(['缓存策略 Cache Guide'])
    expect(snapshot.search('中文，检索')).toEqual([])
    expect(snapshot.search('只有正文').map(hit => hit.title)).toEqual(['plain'])
    expect(snapshot.search('plain').map(hit => hit.snippet)).toEqual(['只有正文，没有标题。'])
    expect(snapshot.search('   ')).toEqual([])
    expect(snapshot.search('!!!')).toEqual([])

    const hit = snapshot.search('read-only')[0]
    expect(hit.snippet).toContain('read-only')
    expect(hit.snippet).not.toContain('**')
    expect(hit.snippet).not.toContain('https://example.test')
    expect(hit.snippet).not.toContain('title:')
    expect(JSON.stringify(snapshot.search('private'))).not.toContain('https://example.test')
  })

  it('splits Chinese punctuation and rejects invalid queries without echoing input', () => {
    const snapshot = buildWikiSnapshot([
      { name: 'guide.md', content: '# Guide\n中文关键词 检索与缓存。' },
      { name: 'other.md', content: '# Other\n仅包含缓存。' },
    ])

    expect(snapshot.search('中文，检索').map(hit => hit.title)).toEqual(['Guide'])
    expect(snapshot.search('缓存 检索').map(hit => hit.title)).toEqual(['Guide'])
    expect(() => snapshot.search('x'.repeat(WIKI_MAX_QUERY_LENGTH + 1))).toThrow('Invalid wiki query')
    expect(() => snapshot.search(42 as never)).toThrow('Invalid wiki query')
    expect(() => buildWikiSnapshot([{ name: 'broken.md', content: 1 as never }])).toThrow('Invalid wiki source file')
  })

  it('enforces file count, extension, per-file size and total size limits', () => {
    expect(validateWikiFiles([])).toBe('count')
    expect(validateWikiFiles(Array.from({ length: WIKI_MAX_FILES + 1 }, (_, index) => ({ name: `${index}.md`, size: 1 })))).toBe('count')
    expect(validateWikiFiles([{ name: 'notes.txt', size: 1 }])).toBe('type')
    expect(validateWikiFiles([{ name: 'notes.md', size: WIKI_MAX_FILE_BYTES + 1 }])).toBe('size')
    expect(validateWikiFiles([{ name: 'notes.md', size: -1 }])).toBe('size')
    expect(validateWikiFiles([
      { name: 'a.md', size: WIKI_MAX_FILE_BYTES },
      { name: 'b.md', size: WIKI_MAX_FILE_BYTES },
      { name: 'c.markdown', size: WIKI_MAX_FILE_BYTES },
      { name: 'd.md', size: WIKI_MAX_FILE_BYTES },
    ])).toBeNull()
    expect(validateWikiFiles([
      { name: 'a.md', size: WIKI_MAX_FILE_BYTES },
      { name: 'b.md', size: WIKI_MAX_FILE_BYTES },
      { name: 'c.md', size: WIKI_MAX_FILE_BYTES },
      { name: 'd.md', size: WIKI_MAX_FILE_BYTES },
      { name: 'e.md', size: 1 },
    ])).toBe('total')
    expect(WIKI_MAX_TOTAL_BYTES).toBe(1_048_576)
  })
})
