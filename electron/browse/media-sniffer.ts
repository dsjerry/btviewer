// 媒体嗅探的纯逻辑：给「请求 URL + 响应头 + 资源类型」返回「收不收、是什么种类、叫什么名字」。
// 只做判定，不碰 webRequest/主窗口——拆出来的目的：嗅探规则（分类、降噪、去重）必须能被穷举单测。

import { createHash } from 'crypto'
import { isHlsUrl } from '../ytdlp/ytdlp-engine'
// 类型单一来源：嗅探种类与 SniffedMedia 定义在 src/types，主进程/渲染层共用
import type { SniffKind } from '../../src/types'

export type { SniffKind }

// 值得嗅探的请求资源类型：media 是 <video>/<audio> 直连，xhr/fetch 是 MSE 播放器拉清单与分片的通道，
// object 覆盖内嵌插件式播放器，other 兜底部分实现把 fetch 归类为 other 的站点。
// mainFrame/subFrame 是页面本身，image/script/font/stylesheet/ping 是噪音。
const SNIFFABLE_RESOURCE_TYPES = new Set(['media', 'xhr', 'fetch', 'object', 'other'])
export function isSniffableResourceType(type: string): boolean { return SNIFFABLE_RESOURCE_TYPES.has(type) }

// 收录的媒体扩展名（视频 + 音频）。字幕/压缩包等交给下载管线，不属于「嗅探后直接播」的范围。
const MEDIA_EXTENSIONS = ['.mp4', '.mkv', '.avi', '.mov', '.webm', '.flv', '.wmv', '.m4v', '.ts', '.rmvb', '.mp3', '.flac', '.wav', '.aac', '.ogg', '.m4a', '.wma']

const MIME_BY_EXT: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.flv': 'video/x-flv',
  '.wmv': 'video/x-ms-wmv',
  '.ts': 'video/mp2t',
  '.rmvb': 'application/vnd.rn-realmedia-vbr',
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.wav': 'audio/wav',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.wma': 'audio/x-ms-wma'
}

// 嗅探种类判定：先看 URL 扩展名（清单/直链一眼可辨），URL 认不出时再用响应 content-type 兜底。
// 只收 http(s)：blob:/data: 无法经 /proxy 回源（data: 更无嗅探意义），一律 unknown（丢弃）。
export function classifySniffedUrl(url: string, contentType?: string): SniffKind {
  const value = url.trim()
  if (isHlsUrl(value)) return 'hls'
  let pathname = ''
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'unknown'
    pathname = parsed.pathname.toLowerCase()
  } catch { return 'unknown' }
  if (/\.mpd$/.test(pathname)) return 'dash'
  if (MEDIA_EXTENSIONS.some((ext) => pathname.endsWith(ext))) return 'direct'
  const type = (contentType || '').split(';')[0].trim().toLowerCase()
  if (type === 'application/vnd.apple.mpegurl' || type === 'application/x-mpegurl' || type === 'application/mpegurl') return 'hls'
  if (type === 'application/dash+xml') return 'dash'
  if (type.startsWith('video/') || type.startsWith('audio/')) return 'direct'
  return 'unknown'
}

// 播放器源 MIME：清单给 video.js (VHS) 识别的类型；直链按扩展名，认不出按 mp4 处理。
export function sniffMime(kind: SniffKind, url: string): string {
  if (kind === 'hls') return 'application/x-mpegURL'
  if (kind === 'dash') return 'application/dash+xml'
  let pathname = ''
  try { pathname = new URL(url.trim()).pathname.toLowerCase() } catch { /* 认不出扩展名，走默认值 */ }
  const ext = MEDIA_EXTENSIONS.find((candidate) => pathname.endsWith(candidate))
  return (ext && MIME_BY_EXT[ext]) || 'video/mp4'
}

// 去重键：同一页面会话内 URL 稳定（sha1 与任务侧 stableKey 同思路）
export function sniffKey(url: string): string { return createHash('sha1').update(url.trim()).digest('hex') }

// 展示名：直链取路径最后一段，清单再去掉扩展名；取不到退回主机名
export function sniffDisplayName(url: string, kind: SniffKind): string {
  try {
    const parsed = new URL(url.trim())
    const raw = parsed.pathname.split('/').filter(Boolean).pop() || ''
    let name = raw
    try { name = decodeURIComponent(raw) } catch { /* 非法转义保留原样 */ }
    if (kind === 'hls') return name.replace(/\.m3u8$/i, '').trim() || parsed.hostname
    if (kind === 'dash') return name.replace(/\.mpd$/i, '').trim() || parsed.hostname
    if (kind === 'direct') return name.trim() || parsed.hostname
    return parsed.hostname
  } catch { return url }
}

function pathDir(pathname: string): string {
  const index = pathname.lastIndexOf('/')
  return index < 0 ? '/' : pathname.slice(0, index + 1)
}

// 分片降噪：分片与已收录清单同源、且落在清单所在目录之内（含子目录）时忽略，
// 避免一个 HLS 页面把几十个 .ts 全报出来。变体清单降噪由调用方用 sameDirectory 实现。
export function isSegmentUnder(segmentUrl: string, manifestUrl: string): boolean {
  try {
    const segment = new URL(segmentUrl.trim())
    const manifest = new URL(manifestUrl.trim())
    return segment.origin === manifest.origin && pathDir(segment.pathname).startsWith(pathDir(manifest.pathname))
  } catch { return false }
}

// 变体清单降噪：同一目录下只留第一个清单（master 通常先加载），避免 master + N 个 variant 刷屏
export function sameDirectory(urlA: string, urlB: string): boolean {
  try {
    const a = new URL(urlA.trim())
    const b = new URL(urlB.trim())
    return a.origin === b.origin && pathDir(a.pathname) === pathDir(b.pathname)
  } catch { return false }
}

// YouTube/googlevideo 的直链有时效且验 UA/头，嗅探播放不可靠：只引导下载（走现有 yt-dlp 链路）
export function isYouTubeUrl(url: string): boolean {
  try {
    const host = new URL(url.trim()).hostname.toLowerCase()
    return host === 'youtu.be' || host.endsWith('.youtube.com') || host === 'youtube.com' || host.endsWith('.googlevideo.com') || host === 'googlevideo.com'
  } catch { return false }
}

// 媒体清单时长：#EXTINF 累加（秒）。主清单（master）没有 EXTINF，返回 null——
// 调用方需取其中变体引用再拉一次媒体清单；直链/DASH 不走这里
export function sumHlsDuration(text: string): number | null {
  const durations = [...text.matchAll(/#EXTINF:\s*([\d.]+)/g)]
    .map((match) => parseFloat(match[1]))
    .filter((value) => Number.isFinite(value) && value >= 0)
  if (!durations.length) return null
  return durations.reduce((sum, value) => sum + value, 0)
}

// 主清单里的变体引用行（非 # 行；按出现顺序，通常是清晰度列表）
export function hlsVariantUris(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'))
}
