import { describe, expect, it } from 'vitest'
import {
  classifySniffedUrl, hlsVariantUris, isSegmentUnder, isSniffableResourceType, isYouTubeUrl,
  sameDirectory, sniffDisplayName, sniffKey, sniffMime, sumHlsDuration
} from '../electron/browse/media-sniffer'

// 嗅探规则直接决定「网页里哪些请求会被收录」，漏判/误判都会变成播放坏源或列表噪音，需穷举覆盖
describe('classifySniffedUrl', () => {
  it('m3u8 → hls（带查询串、大写扩展名同判）', () => {
    expect(classifySniffedUrl('https://cdn.example.com/live/master.m3u8')).toBe('hls')
    expect(classifySniffedUrl('https://cdn.example.com/live/master.m3u8?token=abc')).toBe('hls')
    expect(classifySniffedUrl('https://cdn.example.com/live/MASTER.M3U8')).toBe('hls')
  })
  it('mpd → dash', () => {
    expect(classifySniffedUrl('https://cdn.example.com/video.mpd')).toBe('dash')
    expect(classifySniffedUrl('https://cdn.example.com/video.mpd?q=1')).toBe('dash')
  })
  it('视频/音频扩展名 → direct', () => {
    expect(classifySniffedUrl('https://cdn.example.com/movie.mp4')).toBe('direct')
    expect(classifySniffedUrl('https://cdn.example.com/movie.mkv?sig=x')).toBe('direct')
    expect(classifySniffedUrl('https://cdn.example.com/seg0.ts')).toBe('direct')
    expect(classifySniffedUrl('https://cdn.example.com/song.flac')).toBe('direct')
    expect(classifySniffedUrl('https://cdn.example.com/voice.M4A')).toBe('direct')
  })
  it('URL 认不出时按 content-type 兜底（HLS/DASH 别名穷举）', () => {
    expect(classifySniffedUrl('https://cdn.example.com/playlist', 'application/vnd.apple.mpegurl')).toBe('hls')
    expect(classifySniffedUrl('https://cdn.example.com/playlist', 'application/x-mpegurl; charset=utf-8')).toBe('hls')
    expect(classifySniffedUrl('https://cdn.example.com/playlist', 'application/mpegurl')).toBe('hls')
    expect(classifySniffedUrl('https://cdn.example.com/manifest', 'application/dash+xml')).toBe('dash')
    expect(classifySniffedUrl('https://cdn.example.com/file', 'Video/MP4')).toBe('direct')
    expect(classifySniffedUrl('https://cdn.example.com/file', 'audio/mp4; codecs=mp4a')).toBe('direct')
    expect(classifySniffedUrl('https://cdn.example.com/file', 'video/mp2t')).toBe('direct')
  })
  it('页面/字体/blob/垃圾输入 → unknown（丢弃）', () => {
    expect(classifySniffedUrl('https://example.com/watch/123')).toBe('unknown')
    expect(classifySniffedUrl('https://example.com/style.css', 'text/css')).toBe('unknown')
    expect(classifySniffedUrl('blob:https://example.com/0a1b2c3d')).toBe('unknown')
    expect(classifySniffedUrl('data:video/mp4;base64,AAAA', 'video/mp4')).toBe('unknown')
    expect(classifySniffedUrl('')).toBe('unknown')
    expect(classifySniffedUrl('not a url')).toBe('unknown')
    expect(classifySniffedUrl('https://example.com/file', '')).toBe('unknown')
    expect(classifySniffedUrl('https://example.com/file', 'text/html; charset=utf-8')).toBe('unknown')
  })
})

describe('sniffMime', () => {
  it('hls/dash 给播放器识别的清单 MIME', () => {
    expect(sniffMime('hls', 'https://x.com/a.m3u8')).toBe('application/x-mpegURL')
    expect(sniffMime('dash', 'https://x.com/a.mpd')).toBe('application/dash+xml')
  })
  it('direct 按扩展名，认不出按 mp4', () => {
    expect(sniffMime('direct', 'https://x.com/a.webm')).toBe('video/webm')
    expect(sniffMime('direct', 'https://x.com/a.ts')).toBe('video/mp2t')
    expect(sniffMime('direct', 'https://x.com/a.m4a')).toBe('audio/mp4')
    expect(sniffMime('direct', 'https://x.com/no-ext')).toBe('video/mp4')
    expect(sniffMime('direct', '::::')).toBe('video/mp4')
  })
})

describe('sniffKey', () => {
  it('同 URL 同键（trim 无关），不同 URL 不同键', () => {
    const key = sniffKey('https://x.com/a.m3u8')
    expect(sniffKey('https://x.com/a.m3u8 ')).toBe(key)
    expect(sniffKey(' https://x.com/a.m3u8')).toBe(key)
    expect(sniffKey('https://x.com/a.m3u8?tok=2')).not.toBe(key)
    expect(key).toMatch(/^[0-9a-f]{40}$/)
  })
})

describe('sniffDisplayName', () => {
  it('直链取最后一段并解码转义', () => {
    expect(sniffDisplayName('https://x.com/dir/movie%20name.mp4', 'direct')).toBe('movie name.mp4')
    expect(sniffDisplayName('https://x.com/movie.mp4?sig=1', 'direct')).toBe('movie.mp4')
  })
  it('清单去扩展名；空段退回主机名', () => {
    expect(sniffDisplayName('https://x.com/live/master.m3u8', 'hls')).toBe('master')
    expect(sniffDisplayName('https://x.com/video.mpd', 'dash')).toBe('video')
    expect(sniffDisplayName('https://x.com/.m3u8', 'hls')).toBe('x.com')
    expect(sniffDisplayName('https://x.com/', 'direct')).toBe('x.com')
  })
  it('非法转义保留原样；非法 URL 原样返回', () => {
    expect(sniffDisplayName('https://x.com/%E4%B8%AD%E6%96%87.mp4', 'direct')).toBe('中文.mp4')
    expect(sniffDisplayName('https://x.com/%ZZ.mp4', 'direct')).toBe('%ZZ.mp4')
    expect(sniffDisplayName('not a url', 'direct')).toBe('not a url')
  })
})

describe('isSegmentUnder', () => {
  const manifest = 'https://cdn.example.com/live/master.m3u8'
  it('同源同目录/子目录的分片命中（忽略）', () => {
    expect(isSegmentUnder('https://cdn.example.com/live/seg0.ts', manifest)).toBe(true)
    expect(isSegmentUnder('https://cdn.example.com/live/chunks/seg0.ts', manifest)).toBe(true)
  })
  it('签名在路径里的真实 CDN 形状（==、,、: 混排）同目录命中', () => {
    const signed = 'https://video-nss.xhcdn.com/SVNXaapJ2xIORoZ8ZNSB2Q==,1795924800/media=hls4/multi=256x144:144p:,426x240:240p:,854x480:480p:,1280x720:720p:,1920x1080:1080p:/027/730/375/1080p.av1.mp4/1080p.av1.mp4.m3u8'
    expect(isSegmentUnder('https://video-nss.xhcdn.com/SVNXaapJ2xIORoZ8ZNSB2Q==,1795924800/media=hls4/multi=256x144:144p:,426x240:240p:,854x480:480p:,1280x720:720p:,1920x1080:1080p:/027/730/375/1080p.av1.mp4/seg-6-v1-a1.m4s', signed)).toBe(true)
    expect(classifySniffedUrl(signed)).toBe('hls')
  })
  it('同级目录、其它源、非法输入不命中', () => {
    expect(isSegmentUnder('https://cdn.example.com/other/seg0.ts', manifest)).toBe(false)
    expect(isSegmentUnder('https://evil.example.com/live/seg0.ts', manifest)).toBe(false)
    expect(isSegmentUnder('::::', manifest)).toBe(false)
    expect(isSegmentUnder('https://cdn.example.com/live/seg0.ts', 'not a url')).toBe(false)
  })
})

describe('sameDirectory', () => {
  it('同源同目录判真（变体清单降噪用）', () => {
    expect(sameDirectory('https://x.com/live/master.m3u8', 'https://x.com/live/v-1080.m3u8')).toBe(true)
  })
  it('不同目录/不同源/非法输入判假', () => {
    expect(sameDirectory('https://x.com/live/master.m3u8', 'https://x.com/hls/v.m3u8')).toBe(false)
    expect(sameDirectory('https://x.com/live/master.m3u8', 'https://y.com/live/v.m3u8')).toBe(false)
    expect(sameDirectory('https://x.com/live/master.m3u8', 'bad')).toBe(false)
  })
})

describe('isSniffableResourceType', () => {
  it('media/xhr/fetch/object/other 收录', () => {
    for (const type of ['media', 'xhr', 'fetch', 'object', 'other']) expect(isSniffableResourceType(type)).toBe(true)
  })
  it('页面本身与静态资源不收录', () => {
    for (const type of ['mainFrame', 'subFrame', 'image', 'script', 'stylesheet', 'font', 'ping', 'prefetch', 'cspReport']) expect(isSniffableResourceType(type)).toBe(false)
  })
})

describe('isYouTubeUrl', () => {
  it('YouTube 各域与 googlevideo 命中', () => {
    expect(isYouTubeUrl('https://www.youtube.com/watch?v=1')).toBe(true)
    expect(isYouTubeUrl('https://m.youtube.com/watch?v=1')).toBe(true)
    expect(isYouTubeUrl('https://youtu.be/abc')).toBe(true)
    expect(isYouTubeUrl('https://r5---sn-xyz.googlevideo.com/videoplayback?x=1')).toBe(true)
  })
  it('伪造后缀与其它站点不命中', () => {
    expect(isYouTubeUrl('https://notyoutube.com/watch')).toBe(false)
    expect(isYouTubeUrl('https://example.com/video')).toBe(false)
    expect(isYouTubeUrl('bad')).toBe(false)
  })
})

describe('sumHlsDuration', () => {
  it('媒体清单：EXTINF 累加（CRLF 兼容）', () => {
    const media = '#EXTM3U\r\n#EXT-X-TARGETDURATION:4\r\n#EXTINF:4.0,\r\nseg-1.m4s\r\n#EXTINF:2.5,\r\nseg-2.m4s'
    expect(sumHlsDuration(media)).toBeCloseTo(6.5)
  })
  it('主清单没有 EXTINF → null（需取变体再算）', () => {
    const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n720p.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2\n1080p.m3u8'
    expect(sumHlsDuration(master)).toBeNull()
  })
  it('空文本与非数字 EXTINF → null', () => {
    expect(sumHlsDuration('')).toBeNull()
    expect(sumHlsDuration('#EXTINF:abc,\nseg.m4s')).toBeNull()
  })
})

describe('hlsVariantUris', () => {
  it('按顺序取非 # 行（变体引用）', () => {
    const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n720p.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2\n1080p.m3u8'
    expect(hlsVariantUris(master)).toEqual(['720p.m3u8', '1080p.m3u8'])
  })
  it('空行与注释全滤掉；空清单返回空数组', () => {
    expect(hlsVariantUris('#EXTM3U\n\n#comment\n')).toEqual([])
    expect(hlsVariantUris('')).toEqual([])
  })
})
