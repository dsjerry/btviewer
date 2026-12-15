// 媒体信息解析（纯函数，可单测）：ffprobe -print_format json 的完整元信息。
// 与 media-transcode 的 parseProbeJson（只关心兼容播放所需的粗粒度字段）区分：
// 这里保留分辨率、帧率、码率、像素格式、profile、全部音轨与字幕轨数量等展示用信息。
import { isImageCodec } from './cover-art'
import { parseMediaInfo } from './media-transcode'
import type { MediaInfo, MediaInfoAudio, MediaInfoVideo } from '../../src/types'

interface ProbeStreamRaw {
  index?: number
  codec_type?: string
  codec_name?: string
  width?: number
  height?: number
  avg_frame_rate?: string
  r_frame_rate?: string
  bit_rate?: string | number
  pix_fmt?: string
  profile?: string
  channels?: number
  channel_layout?: string
  sample_rate?: string | number
  tags?: Record<string, unknown>
  disposition?: { attached_pic?: number }
}

interface ProbeFormatRaw {
  format_name?: string
  duration?: string | number
  bit_rate?: string | number
  size?: string | number
  tags?: Record<string, unknown>
}

interface ProbeJsonRaw {
  streams?: ProbeStreamRaw[]
  format?: ProbeFormatRaw
}

// format_name 是 ffprobe 的逗号分隔 demuxer 列表（如 "mov,mp4,m4a,3gp,3g2,mj2"），
// 按「优先级从高到低」映射到用户认得的容器名；命中顺序决定 MP4/MKV/WebM 这类复合值
const CONTAINER_TOKENS: Array<[string, string]> = [
  // ffprobe 对 mkv/webm 都报 matroska,webm；MKV 更常见，WebM 仅在单独 webm 标记时命中
  ['matroska', 'MKV'],
  ['webm', 'WebM'],
  ['mp4', 'MP4'],
  ['m4a', 'M4A'],
  ['mov', 'MOV'],
  ['3gp', '3GP'],
  ['3g2', '3G2'],
  ['mj2', 'MJ2'],
  ['avi', 'AVI'],
  ['flv', 'FLV'],
  ['mpegts', 'MPEG-TS'],
  ['mp3', 'MP3'],
  ['flac', 'FLAC'],
  ['wav', 'WAV'],
  ['ogg', 'OGG'],
  ['aac', 'AAC'],
  ['ac3', 'AC-3'],
  ['eac3', 'E-AC-3'],
  ['mpeg', 'MPEG'],
  ['asf', 'ASF'],
  ['rm', 'RM'],
]

export function containerLabel(formatName: string | undefined): string | undefined {
  const raw = (formatName || '').trim().toLowerCase()
  if (!raw) return undefined
  const tokens = raw.split(',').map((token) => token.trim()).filter(Boolean)
  for (const [token, label] of CONTAINER_TOKENS) {
    if (tokens.includes(token)) return label
  }
  return tokens[0] ? tokens[0].toUpperCase() : undefined
}

// 数字字段容错：ffprobe 常把未知值写成 "N/A"，不能变成 NaN
function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (!text || /^n\/a$/i.test(text)) return undefined
  const parsed = Number(text)
  return Number.isFinite(parsed) ? parsed : undefined
}

function toPositiveNumber(value: unknown): number | undefined {
  const parsed = toFiniteNumber(value)
  return parsed !== undefined && parsed > 0 ? parsed : undefined
}

// "30000/1001" → 29.97；"25/1" → 25；"0/0" / 非法 → undefined；保留 2 位小数
export function parseFrameRate(value: unknown): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined
  const text = String(value).trim()
  if (!text || /^n\/a$/i.test(text)) return undefined
  let fps: number | undefined
  if (text.includes('/')) {
    const [numText, denText] = text.split('/')
    const num = Number(numText)
    const den = Number(denText)
    if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return undefined
    fps = num / den
  } else {
    fps = Number(text)
  }
  if (fps === undefined || !Number.isFinite(fps) || fps <= 0) return undefined
  return Math.round(fps * 100) / 100
}

function tagValue(tags: Record<string, unknown> | undefined, key: string): string | undefined {
  if (!tags) return undefined
  const lowered = key.toLowerCase()
  for (const [name, value] of Object.entries(tags)) {
    if (name.toLowerCase() === lowered && typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function parseVideoStream(stream: ProbeStreamRaw): MediaInfoVideo {
  const video: MediaInfoVideo = {
    codec: (stream.codec_name || '').toLowerCase(),
    width: toPositiveNumber(stream.width) ?? 0,
    height: toPositiveNumber(stream.height) ?? 0
  }
  const fps = parseFrameRate(stream.avg_frame_rate) ?? parseFrameRate(stream.r_frame_rate)
  if (fps !== undefined) video.fps = fps
  const bitRate = toPositiveNumber(stream.bit_rate)
  if (bitRate !== undefined) video.bitRate = bitRate
  const pixFmt = nonEmpty(stream.pix_fmt)
  if (pixFmt) video.pixFmt = pixFmt
  const profile = nonEmpty(stream.profile)
  if (profile) video.profile = profile
  return video
}

function parseAudioStream(stream: ProbeStreamRaw, fallbackIndex: number): MediaInfoAudio {
  const audio: MediaInfoAudio = {
    index: typeof stream.index === 'number' ? stream.index : fallbackIndex,
    codec: (stream.codec_name || '').toLowerCase(),
    channels: toPositiveNumber(stream.channels) ?? 0
  }
  const channelLayout = nonEmpty(stream.channel_layout)
  if (channelLayout) audio.channelLayout = channelLayout
  const sampleRate = toPositiveNumber(stream.sample_rate)
  if (sampleRate !== undefined) audio.sampleRate = sampleRate
  const bitRate = toPositiveNumber(stream.bit_rate)
  if (bitRate !== undefined) audio.bitRate = bitRate
  const language = tagValue(stream.tags, 'language')
  if (language) audio.language = language
  const title = tagValue(stream.tags, 'title')
  if (title) audio.title = title
  return audio
}

// 解析 ffprobe JSON；非法 JSON / 非对象 / 既没有 streams 也没有 format 时返回 null
export function parseMediaInfoJson(json: string): MediaInfo | null {
  if (!json || !json.trim()) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const root = parsed as ProbeJsonRaw
  if (!Array.isArray(root.streams) && (!root.format || typeof root.format !== 'object')) return null
  const streams = Array.isArray(root.streams) ? root.streams : []
  const format = root.format && typeof root.format === 'object' ? root.format : undefined

  const formatName = nonEmpty(format?.format_name)
  const info: MediaInfo = {
    durationSeconds: toPositiveNumber(format?.duration) ?? 0,
    audioTracks: []
  }
  const container = containerLabel(formatName)
  if (container) info.container = container
  if (formatName) info.formatName = formatName
  const bitRate = toPositiveNumber(format?.bit_rate)
  if (bitRate !== undefined) info.bitRate = bitRate
  const sizeBytes = toPositiveNumber(format?.size)
  if (sizeBytes !== undefined) info.sizeBytes = sizeBytes
  const title = tagValue(format?.tags, 'title')
  if (title) info.title = title
  const artist = tagValue(format?.tags, 'artist')
  if (artist) info.artist = artist
  const album = tagValue(format?.tags, 'album')
  if (album) info.album = album

  let subtitleCount = 0
  let audioFallbackIndex = 0
  for (const stream of streams) {
    if (!stream || typeof stream !== 'object') continue
    const codec = (stream.codec_name || '').toLowerCase()
    if (stream.codec_type === 'video') {
      if (info.video) continue
      if (stream.disposition?.attached_pic === 1) continue
      if (isImageCodec(codec)) continue
      info.video = parseVideoStream(stream)
    } else if (stream.codec_type === 'audio') {
      if (!codec) continue
      info.audioTracks.push(parseAudioStream(stream, audioFallbackIndex++))
    } else if (stream.codec_type === 'subtitle') {
      subtitleCount++
    }
  }
  if (subtitleCount > 0) info.subtitleCount = subtitleCount
  return info
}

// ffmpeg -i 文本兜底（系统/安装目录只有 ffmpeg 没有 ffprobe 时）：
// 复用 parseMediaInfo 的流归类，再补分辨率/帧率/容器/码率等能拿到的字段
export function mediaInfoFromFfmpegText(text: string): MediaInfo | null {
  if (!text || !text.trim()) return null
  const streams = parseMediaInfo(text)
  const info: MediaInfo = { durationSeconds: streams.durationSeconds, audioTracks: [] }
  // 音轨从原始行重新解析：parseMediaInfo 的声道提取较粗（会误取 Hz 前的数字），这里补全布局/采样率/码率
  const audioRe = /Stream #\d+:(\d+)(?:\(([^)]*)\))?[^:]*:\s*Audio:\s*([A-Za-z0-9_]+)([^\n]*)/g
  let audioMatch: RegExpExecArray | null
  while ((audioMatch = audioRe.exec(text))) {
    const rest = audioMatch[4] || ''
    const codec = audioMatch[3].toLowerCase()
    const layoutMatch = /(\d\.\d(?:\([^)]*\))?)/.exec(rest)
    const layoutToken = /(stereo|mono)/i.exec(rest)?.[1]?.toLowerCase()
    const chMatch = /(\d+)\s*ch/i.exec(rest)
    let channelLayout: string | undefined
    let channels = 0
    if (layoutMatch) {
      channelLayout = layoutMatch[1]
      const major = Number(layoutMatch[1].split('.')[0])
      channels = major >= 5 ? major + 1 : major
    } else if (layoutToken) {
      channelLayout = layoutToken
      channels = layoutToken === 'mono' ? 1 : 2
    } else if (chMatch) {
      channels = Number(chMatch[1])
    }
    const sampleRate = /(\d+)\s*Hz/i.exec(rest)
    const bitRate = /(\d+)\s*kb\/s/i.exec(rest)
    const track: MediaInfoAudio = { index: Number(audioMatch[1]), codec, channels }
    if (channelLayout) track.channelLayout = channelLayout
    if (sampleRate) track.sampleRate = Number(sampleRate[1])
    if (bitRate) track.bitRate = Number(bitRate[1]) * 1000
    if (audioMatch[2]) track.language = audioMatch[2]
    info.audioTracks.push(track)
  }
  const input = /Input #0,\s*([^,]+(?:,[^,]+)*?),\s*from/i.exec(text)
  if (input) {
    const formatName = input[1].trim()
    info.formatName = formatName
    const container = containerLabel(formatName)
    if (container) info.container = container
  }
  const bitrate = /bitrate:\s*(\d+)\s*kb\/s/i.exec(text)
  if (bitrate) info.bitRate = Number(bitrate[1]) * 1000
  const videoLine = /Stream #\d+:\d+[^\n]*:\s*Video:\s*([^\n]+)/i.exec(text)
  if (streams.video && videoLine) {
    const video: MediaInfoVideo = { codec: streams.video, width: 0, height: 0 }
    const size = /(\d{2,5})x(\d{2,5})/.exec(videoLine[1])
    if (size) {
      video.width = Number(size[1])
      video.height = Number(size[2])
    }
    const fps = /(\d+(?:\.\d+)?)\s*fps/i.exec(videoLine[1])
    if (fps) video.fps = Math.round(Number(fps[1]) * 100) / 100
    const pixFmt = /^\s*[A-Za-z0-9_]+(?:\s*\([^)]*\))?,\s*([a-z0-9_]+)/i.exec(videoLine[1])
    if (pixFmt) video.pixFmt = pixFmt[1]
    info.video = video
  }
  const subtitleCount = (text.match(/Stream #\d+:\d+[^\n]*:\s*Subtitle:/gi) || []).length
  if (subtitleCount > 0) info.subtitleCount = subtitleCount
  return info.video || info.audioTracks.length || info.durationSeconds > 0 ? info : null
}
