import { describe, expect, it } from 'vitest'
import { rankSubtitles, subtitleScore } from '../electron/subtitles/rank'
import type { SubtitleCandidate } from '../src/types'

const candidate = (overrides: Partial<SubtitleCandidate> & Pick<SubtitleCandidate, 'id'>): SubtitleCandidate => ({
  provider: 'opensubtitles',
  language: 'en',
  release: 'Release',
  format: 'srt',
  downloads: 0,
  ...overrides
})

const query = { language: ['zh-cn', 'zh-tw', 'en'] }

describe('rankSubtitles', () => {
  it('语言偏好优先：中文 > 繁体 > 英文', () => {
    const list = [
      candidate({ id: 'en', language: 'en', downloads: 100 }),
      candidate({ id: 'tw', language: 'zh-tw', downloads: 10 }),
      candidate({ id: 'cn', language: 'zh-cn', downloads: 1 })
    ]
    expect(rankSubtitles(list, { ...query }).map((item) => item.id)).toEqual(['cn', 'tw', 'en'])
  })

  it('第一语言偏好压过下载量，偏好内部仍按下载量排序', () => {
    const list = [
      candidate({ id: 'en-hot', language: 'en', downloads: 99999 }),
      candidate({ id: 'cn-small', language: 'zh-cn', downloads: 2 }),
      candidate({ id: 'cn-big', language: 'zh-cn', downloads: 200 })
    ]
    expect(rankSubtitles(list, { ...query }).map((item) => item.id)).toEqual(['cn-big', 'cn-small', 'en-hot'])
  })

  it('集数匹配加分，明确不匹配的集数降权', () => {
    const list = [
      candidate({ id: 'wrong', language: 'zh-cn', release: 'Show.S01E03.1080p-GROUP', downloads: 1000 }),
      candidate({ id: 'right', language: 'zh-cn', release: 'Show.S01E02.1080p-GROUP', downloads: 0 }),
      candidate({ id: 'pack', language: 'zh-cn', release: 'Show.S01.1080p-GROUP', downloads: 500 })
    ]
    expect(rankSubtitles(list, { ...query, episode: 'S01E02' }).map((item) => item.id)).toEqual(['right', 'pack', 'wrong'])
  })

  it('集数匹配时，语言偏好仍然优先', () => {
    const list = [
      candidate({ id: 'en-match', language: 'en', release: 'Show.S01E02.1080p-GROUP' }),
      candidate({ id: 'cn-mismatch', language: 'zh-cn', release: 'Show.S01E03.1080p-GROUP' })
    ]
    // cn: 3 - 2 = 1，en: 1 + 2 = 3
    expect(rankSubtitles(list, { ...query, episode: 'S01E02' }).map((item) => item.id)).toEqual(['en-match', 'cn-mismatch'])
  })

  it('srt 比 ass 优先，下载量只做同分兜底', () => {
    const list = [
      candidate({ id: 'ass', language: 'zh-cn', format: 'ass', downloads: 500 }),
      candidate({ id: 'srt', language: 'zh-cn', format: 'srt', downloads: 1 })
    ]
    expect(rankSubtitles(list, { ...query }).map((item) => item.id)).toEqual(['srt', 'ass'])
  })

  it('同分按下载量降序', () => {
    const list = [
      candidate({ id: 'low', language: 'zh-cn', downloads: 1 }),
      candidate({ id: 'high', language: 'zh-cn', downloads: 100 })
    ]
    expect(rankSubtitles(list, { ...query }).map((item) => item.id)).toEqual(['high', 'low'])
  })

  it('release 没有扩展名时也能识别集数', () => {
    const list = [
      candidate({ id: 'no-ext', language: 'zh-cn', release: 'Show.S01E02' }),
      candidate({ id: 'other', language: 'zh-cn', release: 'Show.S01E03.1080p-GROUP', downloads: 100 })
    ]
    expect(rankSubtitles(list, { ...query, episode: 'S01E02' }).map((item) => item.id)).toEqual(['no-ext', 'other'])
  })

  it('空结果不抛错', () => {
    expect(rankSubtitles([], query)).toEqual([])
  })

  it('语言别名按同一偏好处理', () => {
    const list = [
      candidate({ id: 'hans', language: 'zh-hans' }),
      candidate({ id: 'hant', language: 'zh-hant' })
    ]
    expect(rankSubtitles(list, { ...query }).map((item) => item.id)).toEqual(['hans', 'hant'])
  })

  it('分数规则可单独校验', () => {
    expect(subtitleScore(candidate({ id: 'a', language: 'zh-cn', release: 'Show.S01E02.1080p-GROUP', downloads: 1 }), { ...query, episode: 'S01E02' })).toBe(7)
    expect(subtitleScore(candidate({ id: 'b', language: 'en', release: 'Show.S01E02.1080p-GROUP', downloads: 1 }), { ...query, episode: 'S01E02' })).toBe(5)
    expect(subtitleScore(candidate({ id: 'c', language: 'zh-cn', release: 'Show.S01E03.1080p-GROUP', format: 'ass' }), { ...query, episode: 'S01E02' })).toBe(1)
  })
})
