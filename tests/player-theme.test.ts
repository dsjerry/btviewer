import { describe, expect, it } from 'vitest'
import {
  parsePlayerColorCache, playerAccentVars, rememberPlayerColor, resolvePlayerColorWithDeps,
  type PlayerColorCache
} from '../src/services/player-theme'
import { contrastRatio } from '../src/services/spectrum-color'

function makeStorage(initial: PlayerColorCache = {}) {
  let cache: PlayerColorCache = { ...initial }
  return {
    read: () => cache,
    write: (next: PlayerColorCache) => { cache = next },
    peek: () => cache
  }
}

describe('播放器动态取色缓存', () => {
  it('清洗缓存里的非法条目并限制数量', () => {
    const raw: Record<string, unknown> = { a: '#ABC', bad: 'nope', num: 12, b: '#112233' }
    for (let index = 0; index < 150; index += 1) raw[`k${index}`] = '#010203'
    const parsed = parsePlayerColorCache(raw)
    expect(parsed.a).toBe('#aabbcc')
    expect(parsed.bad).toBeUndefined()
    expect(parsed.num).toBeUndefined()
    expect(Object.keys(parsed).length).toBeLessThanOrEqual(120)
  })

  it('新颜色插入到最前，重复颜色去重并保留上限', () => {
    let cache: PlayerColorCache = { a: '#111111', b: '#222222' }
    cache = rememberPlayerColor(cache, 'c', '#333333')
    expect(Object.keys(cache)[0]).toBe('c')
    expect(cache.c).toBe('#333333')
    cache = rememberPlayerColor(cache, 'a', '#abcdef')
    expect(Object.keys(cache)[0]).toBe('a')
    expect(cache.a).toBe('#abcdef')
    expect(rememberPlayerColor(cache, 'x', 'zzz')).toEqual(cache)
  })

  it('优先使用内存/本地缓存，命中封面后写入缓存', async () => {
    const storage = makeStorage()
    const memo = new Map<string, string | null>()
    let coverLoads = 0
    const deps = {
      key: 'hash:/movie.mkv',
      loadCover: async () => { coverLoads += 1; return 'data:image/png;base64,cover' },
      loadThumbnail: async () => 'data:image/png;base64,thumb',
      extract: async (src: string) => src.includes('cover') ? ['#ff747a', '#7cc7ff'] : ['#56e0cd'],
      storage,
      memo
    }
    expect(await resolvePlayerColorWithDeps(deps)).toBe('#ff747a')
    expect(await resolvePlayerColorWithDeps(deps)).toBe('#ff747a')
    expect(coverLoads).toBe(1)
    expect(storage.peek()['hash:/movie.mkv']).toBe('#ff747a')

    // 新进程/清空内存后仍然命中本地缓存，不再加载封面
    const freshMemo = new Map<string, string | null>()
    expect(await resolvePlayerColorWithDeps({ ...deps, memo: freshMemo })).toBe('#ff747a')
    expect(coverLoads).toBe(1)
  })

  it('封面缺失或提取失败时回退缩略图，再失败回退 null 且不写缓存', async () => {
    const storage = makeStorage()
    const memo = new Map<string, string | null>()
    const thumbResult = await resolvePlayerColorWithDeps({
      key: 'hash:/no-cover.mp4',
      loadCover: async () => null,
      loadThumbnail: async () => 'data:image/png;base64,thumb',
      extract: async () => ['#cba78d'],
      storage,
      memo
    })
    expect(thumbResult).toBe('#cba78d')
    expect(storage.peek()['hash:/no-cover.mp4']).toBe('#cba78d')

    const fallbackMemo = new Map<string, string | null>()
    const failedStorage = makeStorage()
    const none = await resolvePlayerColorWithDeps({
      key: 'hash:/broken.mp4',
      loadCover: async () => { throw new Error('ffmpeg missing') },
      loadThumbnail: async () => null,
      extract: async () => [],
      storage: failedStorage,
      memo: fallbackMemo
    })
    expect(none).toBeNull()
    expect(failedStorage.peek()['hash:/broken.mp4']).toBeUndefined()
    // 本次会话负缓存：不会反复触发封面/缩略图加载
    let calls = 0
    const cachedNull = await resolvePlayerColorWithDeps({
      key: 'hash:/broken.mp4',
      loadCover: async () => { calls += 1; return 'data:image/png;base64,cover' },
      loadThumbnail: async () => null,
      extract: async () => [],
      storage: failedStorage,
      memo: fallbackMemo
    })
    expect(cachedNull).toBeNull()
    expect(calls).toBe(0)
  })

  it('动态取色变量保证播放器控件可读对比度且不覆盖视频帧', () => {
    for (const hex of ['#d8f36a', '#224488', '#ff747a', '#ffffff', '#101010']) {
      const vars = playerAccentVars(hex)
      expect(vars['--accent-raw']).toMatch(/^#[0-9a-f]{6}$/)
      expect(contrastRatio(vars['--accent-raw'], '#11110f')).toBeGreaterThanOrEqual(4.5)
      expect(contrastRatio(vars['--accent-raw'], vars['--accent-on'])).toBeGreaterThanOrEqual(4.5)
      expect(contrastRatio(vars['--accent-raw'], '#0b0c0a')).toBeGreaterThanOrEqual(4.5)
      expect(vars['--player-ambient']).toBe(vars['--accent-raw'])
      expect(vars['--accent-raw-playback']).toBe(vars['--accent-raw'])
    }
  })
})
