import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const state = vi.hoisted(() => ({
  dir: '',
  search: vi.fn(),
  download: vi.fn()
}))
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }))
vi.mock('../electron/stores/settings', () => ({ loadSettings: () => ({ opensubtitlesApiKey: 'key', language: 'zh' }) }))
vi.mock('../electron/subtitles/opensubtitles', () => ({
  createOpenSubtitlesProvider: () => ({
    id: 'opensubtitles',
    label: 'OpenSubtitles',
    enabled: () => true,
    search: state.search,
    download: state.download
  })
}))

import { downloadSubtitle, searchSubtitles } from '../electron/subtitles/service'
import { saveCachedSubtitle, subtitleFileKey } from '../electron/subtitles/store'
import type { SubtitleCandidate } from '../src/types'

const candidate: SubtitleCandidate = {
  id: '3001',
  provider: 'opensubtitles',
  language: 'zh-cn',
  release: 'Interstellar.2014.1080p.BluRay.x264-GROUP',
  format: 'srt',
  downloads: 100
}

const filePath = '/media/Interstellar.2014.1080p.BluRay.x264-GROUP.mkv'

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'btv-subtitle-service-'))
  state.search.mockReset()
  state.download.mockReset()
})
afterEach(() => { rmSync(state.dir, { recursive: true, force: true }) })

describe('subtitle service', () => {
  it('搜索使用清洗后的片名，并对同一文件/搜索词复用 5 分钟结果', async () => {
    state.search.mockResolvedValue([candidate])
    const first = await searchSubtitles('hash', filePath)
    expect(first.query).toBe('Interstellar 2014')
    expect(first.candidates).toHaveLength(1)
    expect(state.search).toHaveBeenCalledTimes(1)
    expect(state.search.mock.calls[0][0]).toMatchObject({ title: 'Interstellar 2014', language: ['zh-cn', 'zh-tw', 'en'] })

    const second = await searchSubtitles('hash', filePath)
    expect(second.candidates).toHaveLength(1)
    expect(state.search).toHaveBeenCalledTimes(1)
  })

  it('下载命中缓存时完全不走网络', async () => {
    saveCachedSubtitle(subtitleFileKey('hash', filePath), candidate, 'cached srt', 'https://www.opensubtitles.com/subtitles/3001', 'srt')
    const result = await downloadSubtitle('hash', filePath, candidate)
    expect(result.text).toBe('cached srt')
    expect(result.candidate.downloaded).toBe(true)
    expect(state.download).not.toHaveBeenCalled()
  })

  it('缓存未命中时下载一次并落盘，第二次直接读缓存', async () => {
    state.download.mockResolvedValue({ text: 'fresh srt', ext: 'srt', sourceUrl: 'https://www.opensubtitles.com/subtitles/3001', remaining: 4 })
    const first = await downloadSubtitle('hash', filePath, candidate)
    expect(first.text).toBe('fresh srt')
    expect(first.remaining).toBe(4)
    expect(state.download).toHaveBeenCalledTimes(1)

    const second = await downloadSubtitle('hash', filePath, candidate)
    expect(second.text).toBe('fresh srt')
    expect(state.download).toHaveBeenCalledTimes(1)
  })

  it('ASS 候选在联网前就被拒绝', async () => {
    const ass = { ...candidate, id: '3002', format: 'ass' }
    await expect(downloadSubtitle('hash', filePath, ass)).rejects.toMatchObject({ code: 'SUBTITLE_UNSUPPORTED_FORMAT' })
    expect(state.download).not.toHaveBeenCalled()
  })

  it('无文件路径直接报 notFound', async () => {
    await expect(searchSubtitles('hash', '')).rejects.toMatchObject({ code: 'SUBTITLE_NOT_FOUND' })
    expect(state.search).not.toHaveBeenCalled()
  })
})
