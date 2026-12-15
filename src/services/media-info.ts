// 媒体信息的展示格式化纯函数（可单测）：时长、码率、帧率、声道、编码可读名与复制文本。
import type { MediaInfo, MediaInfoAudio, MediaInfoVideo } from '../types'

// 未知/缺失值统一显示为破折号；0 是合法时长（00:00）
export const MEDIA_INFO_UNKNOWN = '—'

export function formatDuration(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return ''
  const total = Math.floor(seconds)
  const h = Math.floor(total / 3600)
  const mm = String(Math.floor((total % 3600) / 60)).padStart(2, '0')
  const ss = String(total % 60).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}

// 总码率 / 视频码率：< 1000 kbps 按 kbps，否则按 Mbps（保留 2 位并去掉多余的 0）
export function formatBitrate(bps: number | undefined): string {
  if (bps === undefined || !Number.isFinite(bps) || bps <= 0) return ''
  if (bps >= 1_000_000) return `${trimZeros((bps / 1_000_000).toFixed(2))} Mbps`
  return `${Math.round(bps / 1000)} kbps`
}

export function formatFps(fps: number | undefined): string {
  if (fps === undefined || !Number.isFinite(fps) || fps <= 0) return ''
  return `${trimZeros(fps.toFixed(2))} fps`
}

export function formatSampleRate(hz: number | undefined): string {
  if (hz === undefined || !Number.isFinite(hz) || hz <= 0) return ''
  if (hz >= 1000) return `${trimZeros((hz / 1000).toFixed(1))} kHz`
  return `${Math.round(hz)} Hz`
}

// 声道：5.1(side) 这类布局优先显示 5.1/7.1，其次 mono/stereo 折算 1ch/2ch，最后退回 channels
export function formatChannels(channels: number | undefined, layout?: string): string {
  const name = (layout || '').trim().toLowerCase()
  if (name.startsWith('5.1')) return '5.1'
  if (name.startsWith('7.1')) return '7.1'
  if (name === 'mono') return '1ch'
  if (name === 'stereo') return '2ch'
  if (channels !== undefined && Number.isFinite(channels) && channels > 0) return `${Math.round(channels)}ch`
  return layout?.trim() || ''
}

const CODEC_LABELS: Record<string, string> = {
  h264: 'H.264', avc1: 'H.264', hevc: 'HEVC', h265: 'HEVC', av1: 'AV1', vp9: 'VP9', vp8: 'VP8',
  mpeg4: 'MPEG-4', mpeg2video: 'MPEG-2', mpeg1video: 'MPEG-1', prores: 'ProRes', wmv3: 'WMV3', vc1: 'VC-1',
  theora: 'Theora', mjpeg: 'MJPEG',
  aac: 'AAC', ac3: 'AC-3', eac3: 'E-AC-3', dts: 'DTS', truehd: 'TrueHD', flac: 'FLAC', mp3: 'MP3',
  opus: 'Opus', vorbis: 'Vorbis', alac: 'ALAC', pcm_s16le: 'PCM', pcm_s24le: 'PCM', pcm_f32le: 'PCM',
  wmav2: 'WMA', aac_latm: 'AAC'
}

export function formatCodec(codec: string | undefined): string {
  const key = (codec || '').trim().toLowerCase()
  if (!key) return ''
  return CODEC_LABELS[key] || key.toUpperCase()
}

export function formatResolution(width: number | undefined, height: number | undefined): string {
  if (!width || !height || !Number.isFinite(width) || !Number.isFinite(height)) return ''
  return `${Math.round(width)}×${Math.round(height)}`
}

export function formatChannelLayout(layout: string | undefined): string {
  return (layout || '').trim()
}

// 音轨标签：兼容播放器里的 trackLabel 风格，信息面板/复制文本共用
export function audioTrackSummary(track: MediaInfoAudio): string {
  const parts: string[] = []
  const codec = formatCodec(track.codec)
  if (codec) parts.push(codec)
  if (track.language) parts.push(track.language)
  if (track.title) parts.push(track.title)
  const channels = formatChannels(track.channels, track.channelLayout)
  if (channels) parts.push(channels)
  const sampleRate = formatSampleRate(track.sampleRate)
  if (sampleRate) parts.push(sampleRate)
  const bitRate = formatBitrate(track.bitRate)
  if (bitRate) parts.push(bitRate)
  return parts.join(' · ')
}

export function videoSummary(video: MediaInfoVideo): string {
  const parts: string[] = []
  const codec = formatCodec(video.codec)
  if (codec) parts.push(codec)
  const resolution = formatResolution(video.width, video.height)
  if (resolution) parts.push(resolution)
  const fps = formatFps(video.fps)
  if (fps) parts.push(fps)
  const bitRate = formatBitrate(video.bitRate)
  if (bitRate) parts.push(bitRate)
  if (video.pixFmt) parts.push(video.pixFmt)
  if (video.profile) parts.push(video.profile)
  return parts.join(' · ')
}

// 复制成纯文本（中文标签；所有缺失字段直接省略，不输出 undefined）
export function formatMediaInfoText(info: MediaInfo, fileName?: string): string {
  const lines: string[] = []
  const push = (label: string, value: string | undefined) => {
    if (value === undefined || value === '') return
    lines.push(`${label}: ${value}`)
  }
  push('文件名', fileName)
  if (info.sizeBytes !== undefined) push('大小', formatBytes(info.sizeBytes))
  push('容器', info.container || info.formatName)
  if (info.durationSeconds > 0) push('时长', formatDuration(info.durationSeconds))
  push('总码率', formatBitrate(info.bitRate))
  push('标题', info.title)
  push('艺术家', info.artist)
  push('专辑', info.album)
  if (info.video) push('视频', videoSummary(info.video))
  info.audioTracks.forEach((track, index) => push(`音轨 ${index + 1}`, audioTrackSummary(track)))
  if (info.subtitleCount) push('字幕轨', String(info.subtitleCount))
  return lines.join('\n')
}

export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${trimZeros(value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2))} ${units[unit]}`
}

function trimZeros(value: string): string {
  if (!value.includes('.')) return value
  return value.replace(/\.?0+$/, '')
}
