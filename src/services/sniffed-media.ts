// 嗅探结果的渲染层辅助：播放源 MIME 推导、YouTube 识别、种类徽标。
// 纯函数且不 import electron/*（嗅探判定主体在 electron/media-sniffer，跨进程不可直接引用，
// 这里只保留渲染层展示与播放所需的最小判定，两边规则变更时需同步）。

import { t } from './i18n'
import type { SniffKind, SniffedMedia } from '../types'

// 播放器源 MIME：清单给 video.js (VHS) 识别的类型；直链无明确类型时交播放器按文件名扩展推导
export function sniffedMime(item: Pick<SniffedMedia, 'kind' | 'contentType'>): string | undefined {
  if (item.kind === 'hls') return 'application/x-mpegURL'
  if (item.kind === 'dash') return 'application/dash+xml'
  const type = (item.contentType || '').split(';')[0].trim().toLowerCase()
  return type.startsWith('video/') || type.startsWith('audio/') ? type : undefined
}

// YouTube/googlevideo 直链有时效且验 UA/头：只引导下载（走内置 yt-dlp 链路），不提供嗅探播放
export function isYouTubeSniff(item: Pick<SniffedMedia, 'url'>): boolean {
  try {
    const host = new URL(item.url.trim()).hostname.toLowerCase()
    return host === 'youtu.be' || host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'googlevideo.com' || host.endsWith('.googlevideo.com')
  } catch { return false }
}

// 种类徽标文案（i18n 键）
export function sniffKindLabel(kind: SniffKind): string {
  if (kind === 'hls') return t('browse.kindHls')
  if (kind === 'dash') return t('browse.kindDash')
  if (kind === 'direct') return t('browse.kindDirect')
  return t('browse.sniffTitle')
}

// 时长展示：m:ss / h:mm:ss；无有效时长返回空串（条目不显示该字段）
export function formatMediaDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return ''
  const total = Math.round(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

// 书签/标签的标题兜底：取主机名，非法 URL 原样返回
export function hostOfUrl(url: string): string {
  try { return new URL(url.trim()).hostname } catch { return url.trim() }
}
