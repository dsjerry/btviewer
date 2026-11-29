import { describe, expect, it } from 'vitest'
import { formatMediaDuration, hostOfUrl, isYouTubeSniff, sniffedMime, sniffKindLabel } from '../src/services/sniffed-media'

// 渲染层与主进程的嗅探判定需保持一致（YouTube 只下载不直播、清单 MIME 决定 video.js 走 VHS）
describe('sniffedMime', () => {
  it('清单给 video.js 识别的 MIME', () => {
    expect(sniffedMime({ kind: 'hls', contentType: '' })).toBe('application/x-mpegURL')
    expect(sniffedMime({ kind: 'dash', contentType: 'text/html' })).toBe('application/dash+xml')
  })
  it('直链用响应 content-type（截断参数），无媒体类型则交给播放器按扩展名推导', () => {
    expect(sniffedMime({ kind: 'direct', contentType: 'Video/MP4; charset=binary' })).toBe('video/mp4')
    expect(sniffedMime({ kind: 'direct', contentType: 'audio/mp4; codecs=mp4a' })).toBe('audio/mp4')
    expect(sniffedMime({ kind: 'direct', contentType: 'application/octet-stream' })).toBeUndefined()
    expect(sniffedMime({ kind: 'direct', contentType: '' })).toBeUndefined()
  })
})

describe('isYouTubeSniff', () => {
  it('YouTube 各域与 googlevideo 命中', () => {
    expect(isYouTubeSniff({ url: 'https://www.youtube.com/watch?v=1' })).toBe(true)
    expect(isYouTubeSniff({ url: 'https://m.youtube.com/watch?v=1' })).toBe(true)
    expect(isYouTubeSniff({ url: 'https://youtu.be/abc' })).toBe(true)
    expect(isYouTubeSniff({ url: 'https://r5---sn-xyz.googlevideo.com/videoplayback' })).toBe(true)
  })
  it('伪造后缀与其它站点不命中', () => {
    expect(isYouTubeSniff({ url: 'https://notyoutube.com/watch' })).toBe(false)
    expect(isYouTubeSniff({ url: 'https://example.com/video' })).toBe(false)
    expect(isYouTubeSniff({ url: '' })).toBe(false)
  })
})

describe('sniffKindLabel', () => {
  it('按种类返回 i18n 文案', () => {
    expect(sniffKindLabel('hls')).toBe('HLS 流')
    expect(sniffKindLabel('dash')).toBe('DASH 清单')
    expect(sniffKindLabel('direct')).toBe('直链')
    expect(sniffKindLabel('unknown')).toBe('嗅探结果')
  })
})

describe('formatMediaDuration', () => {
  it('分秒与时分秒两种格式，秒补零', () => {
    expect(formatMediaDuration(65)).toBe('1:05')
    expect(formatMediaDuration(3661)).toBe('1:01:01')
    expect(formatMediaDuration(600.4)).toBe('10:00')
  })
  it('无效/非正数返回空串（条目不显示时长）', () => {
    expect(formatMediaDuration(0)).toBe('')
    expect(formatMediaDuration(-3)).toBe('')
    expect(formatMediaDuration(Number.NaN)).toBe('')
  })
})

describe('hostOfUrl', () => {
  it('取主机名；非法 URL 原样返回', () => {
    expect(hostOfUrl('https://video-nss.xhcdn.com/a/b.m3u8')).toBe('video-nss.xhcdn.com')
    expect(hostOfUrl('not a url')).toBe('not a url')
    expect(hostOfUrl('')).toBe('')
  })
})
