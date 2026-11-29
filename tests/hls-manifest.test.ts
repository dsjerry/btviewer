import { describe, expect, it } from 'vitest'
import { decodeUpstreamUrl, encodeUpstreamUrl, isRelativeReference, resolveReference, rewriteHlsManifest } from '../electron/stream/hls-manifest'

// 清单重写直接决定分片/密钥是否走本地回源：漏改写 → 播放器直连 CDN 被 CORS 拦（清单能载入但无画面），
// 误改写 → 纯相对引用被破坏。穷举 xhcdn 这类真实 CDN 的引用形式。
describe('isRelativeReference', () => {
  it('纯相对保持原样（本地相对解析天然成立）', () => {
    expect(isRelativeReference('seg-6-v1-a1.m4s')).toBe(true)
    expect(isRelativeReference('1080p.av1.mp4/seg-6-v1-a1.m4s')).toBe(true)
    expect(isRelativeReference('./index.m3u8')).toBe(true)
  })
  it('绝对 URL / 协议相对 / 根相对需要改写', () => {
    expect(isRelativeReference('https://video-nss.xhcdn.com/a/seg.m4s')).toBe(false)
    expect(isRelativeReference('//cdn.example.com/seg.m4s')).toBe(false)
    expect(isRelativeReference('/media=hls4/seg.m4s')).toBe(false)
  })
})

describe('resolveReference', () => {
  const manifest = 'https://video-nss.xhcdn.com/SIGN==,123/media=hls4/multi=1080p:/027/730/375/v.m3u8'
  it('绝对 URL 原样；//host 补 https', () => {
    expect(resolveReference('https://other.cdn/x.ts', manifest)).toBe('https://other.cdn/x.ts')
    expect(resolveReference('//cdn.example.com/x.ts', manifest)).toBe('https://cdn.example.com/x.ts')
  })
  it('根相对落在源根；../ 与纯相对按清单目录解析', () => {
    expect(resolveReference('/media=hls4/seg.m4s', manifest)).toBe('https://video-nss.xhcdn.com/media=hls4/seg.m4s')
    expect(resolveReference('1080p.av1.mp4/seg.m4s', manifest)).toBe('https://video-nss.xhcdn.com/SIGN==,123/media=hls4/multi=1080p:/027/730/375/1080p.av1.mp4/seg.m4s')
    expect(resolveReference('../a/init.mp4', manifest)).toBe('https://video-nss.xhcdn.com/SIGN==,123/media=hls4/multi=1080p:/027/730/a/init.mp4')
  })
  it('空引用与非法清单 URL 返回 null', () => {
    expect(resolveReference('', manifest)).toBeNull()
    expect(resolveReference('seg.m4s', 'not a url')).toBeNull()
  })
})

describe('encodeUpstreamUrl / decodeUpstreamUrl', () => {
  it('base64url 往返无损，且路径安全（无点号/斜杠）', () => {
    const url = 'https://video-nss.xhcdn.com/SIGN==,1795924800/media=hls4/seg-6-v1-a1.m4s?tok=1'
    const encoded = encodeUpstreamUrl(url)
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(decodeUpstreamUrl(encoded)).toBe(url)
  })
  it('非法编码与非 http(s) 内容一律 null（不允许借路由回源任意 scheme）', () => {
    expect(decodeUpstreamUrl('!!!not-base64url!!!')).toBeNull()
    expect(decodeUpstreamUrl(encodeUpstreamUrl('file:///etc/passwd'))).toBeNull()
    expect(decodeUpstreamUrl(encodeUpstreamUrl('blob:https://x/y'))).toBeNull()
  })
})

describe('rewriteHlsManifest', () => {
  const localize = (ref: string) => (isRelativeReference(ref) ? ref : `<${ref}>`)
  it('绝对/根相对变体与分片行被改写，纯相对行保持原样', () => {
    const text = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=1280000,RESOLUTION=1280x720',
      'https://cdn.example.com/live/720p.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=640000,RESOLUTION=854x480',
      '480p.m3u8',
      '#EXTINF:4.0,',
      'seg-1.m4s',
      '#EXTINF:4.0,',
      '/root/seg-2.m4s'
    ].join('\n')
    expect(rewriteHlsManifest(text, localize)).toBe([
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=1280000,RESOLUTION=1280x720',
      '<https://cdn.example.com/live/720p.m3u8>',
      '#EXT-X-STREAM-INF:BANDWIDTH=640000,RESOLUTION=854x480',
      '480p.m3u8',
      '#EXTINF:4.0,',
      'seg-1.m4s',
      '#EXTINF:4.0,',
      '</root/seg-2.m4s>'
    ].join('\n'))
  })
  it('EXT-X-MAP / EXT-X-KEY 的 URI 属性被改写，其它注释行不动', () => {
    const text = [
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      '#EXT-X-KEY:METHOD=AES-128,URI="keys/key1.key",IV=0x1',
      '#EXT-X-MAP:URI="https://cdn.example.com/init.mp4"',
      '#EXTINF:4.0,',
      'seg-1.m4s'
    ].join('\n')
    expect(rewriteHlsManifest(text, localize)).toBe([
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      '#EXT-X-KEY:METHOD=AES-128,URI="keys/key1.key",IV=0x1',
      '#EXT-X-MAP:URI="<https://cdn.example.com/init.mp4>"',
      '#EXTINF:4.0,',
      'seg-1.m4s'
    ].join('\n'))
  })
  it('CRLF 清单重写后仍逐行有效（尾部 \\r 不混入引用）', () => {
    const text = '#EXTM3U\r\n#EXTINF:4.0,\r\nhttps://cdn.example.com/seg.m4s\r\n'
    const rewritten = rewriteHlsManifest(text, localize)
    const lines = rewritten.split('\n')
    expect(lines[2]).toBe('<https://cdn.example.com/seg.m4s>')
  })
})
