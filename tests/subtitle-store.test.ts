import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const state = vi.hoisted(() => ({ dir: '' }))
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }))

import {
  listCachedSubtitles,
  normalizeIndex,
  pruneIndex,
  pruneSubtitles,
  readCachedSubtitle,
  saveCachedSubtitle,
  subtitleCacheDir,
  subtitleFileKey,
  subtitleIndexPath
} from '../electron/subtitles/store'
import type { SubtitleCandidate } from '../src/types'

const candidate = (id: string, overrides: Partial<SubtitleCandidate> = {}): SubtitleCandidate => ({
  id,
  provider: 'opensubtitles',
  language: 'zh-cn',
  release: `Show.S01E02.1080p-${id}`,
  format: 'srt',
  downloads: 10,
  ...overrides
})

const key = subtitleFileKey('hash', '/media/show.mkv')
const text = '1\n00:00:01,000 --> 00:00:02,000\n你好\n'

beforeEach(() => { state.dir = mkdtempSync(join(tmpdir(), 'btv-subtitles-')) })
afterEach(() => { rmSync(state.dir, { recursive: true, force: true }) })

describe('subtitle cache', () => {
  it('保存后能列出并读回文本，标记为已下载', () => {
    const saved = saveCachedSubtitle(key, candidate('1'), text, 'https://example.com/1.srt', 'srt')
    expect(saved.candidate.downloaded).toBe(true)
    const list = listCachedSubtitles(key)
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ id: '1', downloaded: true })
    const cached = readCachedSubtitle(key, '1')
    expect(cached?.text).toBe(text)
    expect(cached?.ext).toBe('srt')
  })

  it('命中缓存直接读盘，不需要 provider/网络', () => {
    saveCachedSubtitle(key, candidate('2'), 'WEBVTT\n\n00:01.000 --> 00:02.000\nhi\n', 'https://example.com/2.vtt', 'vtt')
    const cached = readCachedSubtitle(key, '2')
    expect(cached?.ext).toBe('vtt')
    expect(cached?.candidate.id).toBe('2')
  })

  it('同一 candidate 重复下载会替换旧条目而不是堆叠', () => {
    saveCachedSubtitle(key, candidate('3'), 'old', 'https://example.com/3-old.srt', 'srt')
    saveCachedSubtitle(key, candidate('3'), 'new', 'https://example.com/3-new.srt', 'srt')
    expect(listCachedSubtitles(key)).toHaveLength(1)
    expect(readCachedSubtitle(key, '3')?.text).toBe('new')
  })

  it('索引损坏时回退空表，不阻塞后续保存', () => {
    writeFileSync(subtitleIndexPath(), '{ not json', 'utf8')
    expect(listCachedSubtitles(key)).toEqual([])
    saveCachedSubtitle(key, candidate('4'), text, 'https://example.com/4.srt', 'srt')
    expect(listCachedSubtitles(key)).toHaveLength(1)
  })

  it('拒绝索引里越界的缓存文件名', () => {
    writeFileSync(subtitleIndexPath(), JSON.stringify({
      [key]: [{ candidate: candidate('5'), file: '../../evil.srt', sourceUrl: 'x', cachedAt: 1, lastUsedAt: 1 }]
    }), 'utf8')
    expect(listCachedSubtitles(key)).toEqual([])
    expect(normalizeIndex({ bad: 'shape' })).toEqual({})
  })
})

describe('subtitle LRU', () => {
  it('按 lastUsedAt 保留最近使用的 limit 条，并报告淘汰文件', () => {
    const index = {
      a: [{ candidate: candidate('a'), file: `${'a'.repeat(40)}.srt`, sourceUrl: 'a', cachedAt: 1, lastUsedAt: 1 }],
      b: [{ candidate: candidate('b'), file: `${'b'.repeat(40)}.srt`, sourceUrl: 'b', cachedAt: 2, lastUsedAt: 2 }],
      c: [{ candidate: candidate('c'), file: `${'c'.repeat(40)}.srt`, sourceUrl: 'c', cachedAt: 3, lastUsedAt: 3 }]
    }
    const result = pruneIndex(index, 2)
    expect(Object.keys(result.index)).toEqual(['c', 'b'])
    expect(result.removedFiles).toEqual([`${'a'.repeat(40)}.srt`])
  })

  it('pruneSubtitles 清理索引孤儿文件', () => {
    saveCachedSubtitle(key, candidate('6'), text, 'https://example.com/6.srt', 'srt')
    const orphan = `${'f'.repeat(40)}.srt`
    writeFileSync(join(subtitleCacheDir(), orphan), 'orphan', 'utf8')
    pruneSubtitles()
    expect(existsSync(join(subtitleCacheDir(), orphan))).toBe(false)
    expect(readdirSync(subtitleCacheDir()).filter((name) => name === orphan)).toEqual([])
  })
})
