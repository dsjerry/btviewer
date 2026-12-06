// OpenSubtitles REST provider（v1 唯一字幕源）。
// 网络请求走 Electron 的 net.fetch（Chromium 网络栈，自动使用系统代理）；
// 主进程只返回文本与稳定错误码，不把 401/429 之类的原始状态抛给界面。
import { net } from 'electron'
import { logger } from '../infra/logger'
import { SUBTITLE_ERROR } from '../../src/services/subtitle-errors'
import type { SubtitleCandidate, SubtitleQuery } from '../../src/types'
import { SubtitleError, type SubtitleDownloadFile, type SubtitleProvider } from './types'

const API_BASE = 'https://api.opensubtitles.com/api/v1'
const USER_AGENT = 'BTViewer v1.6.0'
const REQUEST_TIMEOUT_MS = 15_000

interface ApiFile {
  file_id?: number
  cd_number?: number
  file_name?: string
}

interface ApiAttributes {
  language?: string
  download_count?: number
  release?: string
  format?: string
  files?: ApiFile[]
  feature_details?: { title?: string; year?: number }
}

interface ApiSubtitleItem {
  id?: string
  attributes?: ApiAttributes
}

interface ApiSearchResponse {
  data?: ApiSubtitleItem[]
}

interface ApiDownloadResponse {
  link?: string
  file_name?: string
  remaining?: number
}

function mapStatus(status: number): SubtitleError {
  if (status === 401) return new SubtitleError(SUBTITLE_ERROR.invalidKey)
  if (status === 403) return new SubtitleError(SUBTITLE_ERROR.forbidden)
  if (status === 429) return new SubtitleError(SUBTITLE_ERROR.quota)
  if (status === 404) return new SubtitleError(SUBTITLE_ERROR.notFound)
  if (status >= 500) return new SubtitleError(SUBTITLE_ERROR.server)
  return new SubtitleError(SUBTITLE_ERROR.badRequest)
}

async function request(url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  try {
    const response = await net.fetch(url, { ...init, signal: controller.signal })
    if (!response.ok) throw mapStatus(response.status)
    return response
  } catch (error) {
    if (error instanceof SubtitleError) throw error
    throw new SubtitleError(SUBTITLE_ERROR.network)
  } finally {
    clearTimeout(timer)
  }
}

async function readJson<T>(response: Response): Promise<T> {
  try {
    return await response.json() as T
  } catch {
    throw new SubtitleError(SUBTITLE_ERROR.server)
  }
}

function fileExtension(name: string): string {
  const match = /\.([a-z0-9]{2,4})$/i.exec(name.trim())
  return match ? match[1].toLowerCase() : ''
}

function normalizeFormat(format: unknown, fileName: string): string {
  const fromFile = fileExtension(fileName)
  if (['srt', 'vtt', 'ass', 'ssa', 'sub'].includes(fromFile)) return fromFile
  if (typeof format === 'string' && format.trim()) return format.trim().toLowerCase()
  return 'unknown'
}

function toCandidate(item: ApiSubtitleItem): SubtitleCandidate | null {
  const attributes = item?.attributes
  if (!attributes) return null
  const files = Array.isArray(attributes.files) ? attributes.files : []
  // 多 CD 字幕只取第一张盘；v1 不做分卷合并
  const file = files.find((entry) => Number(entry.cd_number) === 1) || files[0]
  const id = Number(file?.file_id)
  if (!Number.isFinite(id) || id <= 0) return null
  const fileName = String(file?.file_name || '')
  const release = String(attributes.release || attributes.feature_details?.title || fileName || `subtitle-${id}`)
  return {
    id: String(id),
    provider: 'opensubtitles',
    language: String(attributes.language || '').trim() || 'unknown',
    release,
    format: normalizeFormat(attributes.format, fileName),
    downloads: Math.max(0, Number(attributes.download_count) || 0)
  }
}

export function createOpenSubtitlesProvider(apiKey: string): SubtitleProvider {
  const key = String(apiKey || '').trim()
  const headers: Record<string, string> = {
    'Api-Key': key,
    'User-Agent': USER_AGENT,
    Accept: 'application/json'
  }

  return {
    id: 'opensubtitles',
    label: 'OpenSubtitles',
    enabled: () => key.length > 0,

    async search(query: SubtitleQuery): Promise<SubtitleCandidate[]> {
      if (!key) throw new SubtitleError(SUBTITLE_ERROR.noKey)
      const params = new URLSearchParams()
      params.set('query', query.title)
      params.set('type', 'all')
      if (query.language.length) params.set('languages', query.language.join(','))
      const response = await request(`${API_BASE}/subtitles?${params.toString()}`, { headers })
      const payload = await readJson<ApiSearchResponse>(response)
      const rows = Array.isArray(payload.data) ? payload.data : []
      const seen = new Set<string>()
      const candidates: SubtitleCandidate[] = []
      for (const row of rows) {
        const candidate = toCandidate(row)
        if (!candidate || seen.has(candidate.id)) continue
        seen.add(candidate.id)
        candidates.push(candidate)
      }
      logger.info('subtitles', `OpenSubtitles 搜索「${query.title}」返回 ${candidates.length} 条`)
      return candidates
    },

    async download(candidateId: string): Promise<SubtitleDownloadFile> {
      if (!key) throw new SubtitleError(SUBTITLE_ERROR.noKey)
      if (!/^\d+$/.test(candidateId)) throw new SubtitleError(SUBTITLE_ERROR.notFound)
      // 下载接口文档要求 Api-Key + User-Agent；临时链接过期前只用于本次抓取
      const response = await request(`${API_BASE}/download`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ file_id: Number(candidateId) })
      })
      const payload = await readJson<ApiDownloadResponse>(response)
      const link = String(payload.link || '')
      if (!/^https?:\/\//i.test(link)) throw new SubtitleError(SUBTITLE_ERROR.downloadFailed)
      const fileResponse = await request(link, { headers: { 'User-Agent': USER_AGENT } })
      const text = await fileResponse.text()
      if (!text.trim()) throw new SubtitleError(SUBTITLE_ERROR.downloadFailed)
      // 部分 CDN 错误会以 200 + HTML 返回，不能当成字幕文本
      if (/^\s*(?:<!doctype\s+html|<html\b)/i.test(text)) throw new SubtitleError(SUBTITLE_ERROR.downloadFailed)
      const fileName = String(payload.file_name || '')
      const format = normalizeFormat(undefined, fileName)
      if (format === 'ass' || format === 'ssa' || format === 'sub') throw new SubtitleError(SUBTITLE_ERROR.unsupported)
      const ext: 'srt' | 'vtt' = format === 'vtt' || /^\s*WEBVTT\b/i.test(text) ? 'vtt' : 'srt'
      const remaining = Number(payload.remaining)
      return {
        text,
        ext,
        // 用稳定的合成分源地址做缓存 key；API 返回的临时 link 3 小时后失效，不能当缓存身份
        sourceUrl: `https://www.opensubtitles.com/subtitles/${candidateId}`,
        ...(Number.isFinite(remaining) ? { remaining } : {})
      }
    }
  }
}
