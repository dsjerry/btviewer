import { describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  fetchImpl: (async () => new Response('{}')) as typeof fetch
}))
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/btv-subtitle-test' },
  net: { fetch: (input: RequestInfo | URL, init?: RequestInit) => state.fetchImpl(input, init) }
}))

import { createOpenSubtitlesProvider } from '../electron/subtitles/opensubtitles'
import { SUBTITLE_ERROR } from '../src/services/subtitle-errors'
import { SubtitleError } from '../electron/subtitles/types'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

describe('OpenSubtitles provider', () => {
  it('没有 Key 时 enabled=false，搜索直接报 noKey', async () => {
    const provider = createOpenSubtitlesProvider('  ')
    expect(provider.enabled()).toBe(false)
    await expect(provider.search({ title: 'Inception', language: ['zh-cn'] })).rejects.toMatchObject({ code: SUBTITLE_ERROR.noKey })
  })

  it('解析搜索结果，取 file_id、语言、格式与下载量', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    state.fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init })
      return json({
        data: [
          { id: '1', attributes: { language: 'zh-cn', download_count: 42, release: 'Inception.2010.1080p-GROUP', format: 'srt', files: [{ file_id: 1001, cd_number: 1, file_name: 'Inception.srt' }] } },
          { id: '2', attributes: { language: 'en', download_count: 7, release: 'Inception.2010.720p-GROUP', format: '', files: [{ file_id: 1002, cd_number: 1, file_name: 'Inception.ass' }] } },
          { id: '1', attributes: { language: 'zh-cn', download_count: 42, release: 'dup', files: [{ file_id: 1001, cd_number: 1, file_name: 'dup.srt' }] } },
          { id: 'bad', attributes: { files: [] } }
        ]
      }) as unknown as typeof fetch
    }) as unknown as typeof fetch

    const provider = createOpenSubtitlesProvider('secret-key')
    const result = await provider.search({ title: 'Inception', episode: undefined, language: ['zh-cn', 'en'] })
    expect(result).toHaveLength(2)
    expect(result[0]).toMatchObject({ id: '1001', language: 'zh-cn', format: 'srt', downloads: 42 })
    expect(result[1]).toMatchObject({ id: '1002', format: 'ass' })
    expect(calls[0].url).toContain('/subtitles?')
    expect(calls[0].url).toContain('query=Inception')
    expect(calls[0].url).toContain('languages=zh-cn%2Cen')
    expect((calls[0].init?.headers as Record<string, string>)['Api-Key']).toBe('secret-key')
    expect((calls[0].init?.headers as Record<string, string>)['User-Agent']).toBe('BTViewer v1.6.0')
  })

  it('401 / 429 映射成稳定错误码', async () => {
    state.fetchImpl = (async () => json({}, 401)) as unknown as typeof fetch
    await expect(createOpenSubtitlesProvider('bad').search({ title: 'x', language: [] })).rejects.toMatchObject({ code: SUBTITLE_ERROR.invalidKey })
    state.fetchImpl = (async () => json({}, 429)) as unknown as typeof fetch
    await expect(createOpenSubtitlesProvider('bad').search({ title: 'x', language: [] })).rejects.toMatchObject({ code: SUBTITLE_ERROR.quota })
  })

  it('下载：POST 取临时链接，再 GET 文本；返回 srt 与剩余额度', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    state.fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init })
      if (String(input).endsWith('/download')) return json({ link: 'https://dl.example.com/sub.srt', file_name: 'sub.srt', remaining: 95 })
      return new Response('1\n00:00:01,000 --> 00:00:02,000\nhi\n', { status: 200 })
    }) as unknown as typeof fetch
    const file = await createOpenSubtitlesProvider('key').download('1001')
    expect(file.ext).toBe('srt')
    expect(file.remaining).toBe(95)
    expect(file.text).toContain('hi')
    expect(file.sourceUrl).toContain('/subtitles/1001')
    expect(calls[0].init?.method).toBe('POST')
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ file_id: 1001 })
  })

  it('ASS 与 HTML 错误页都拒绝，不落成字幕文本', async () => {
    state.fetchImpl = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/download')) return json({ link: 'https://dl.example.com/sub.ass', file_name: 'sub.ass' })
      return new Response('[Script Info]\nTitle: test', { status: 200 })
    }) as unknown as typeof fetch
    await expect(createOpenSubtitlesProvider('key').download('1002')).rejects.toMatchObject({ code: SUBTITLE_ERROR.unsupported })

    state.fetchImpl = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/download')) return json({ link: 'https://dl.example.com/sub.srt', file_name: 'sub.srt' })
      return new Response('<!doctype html><html>oops</html>', { status: 200 })
    }) as unknown as typeof fetch
    await expect(createOpenSubtitlesProvider('key').download('1003')).rejects.toMatchObject({ code: SUBTITLE_ERROR.downloadFailed })
  })

  it('非数字 candidateId 不请求网络', async () => {
    const fetchMock = vi.fn()
    state.fetchImpl = fetchMock as unknown as typeof fetch
    await expect(createOpenSubtitlesProvider('key').download('../x')).rejects.toBeInstanceOf(SubtitleError)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
