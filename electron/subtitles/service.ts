// 在线字幕编排：设置 → provider 搜索 → 排序 → 磁盘缓存；下载命中缓存时完全不走网络。
// 全局搜索限流 1 次 / 2 秒；同一文件 + 搜索词 + 语言组合 5 分钟内复用上次结果。
import { basename } from 'path'
import { logger } from '../infra/logger'
import { loadSettings } from '../stores/settings'
import { SUBTITLE_ERROR, type SubtitleErrorCode } from '../../src/services/subtitle-errors'
import type { Language, SubtitleCandidate, SubtitleDownloadResult, SubtitleSearchResult } from '../../src/types'
import { createOpenSubtitlesProvider } from './opensubtitles'
import { cleanSubtitleQuery } from './query'
import { rankSubtitles } from './rank'
import { listCachedSubtitles, readCachedSubtitle, saveCachedSubtitle, subtitleFileKey } from './store'
import { SubtitleError } from './types'

const SEARCH_INTERVAL_MS = 2000
const SEARCH_REUSE_MS = 5 * 60_000
const SEARCH_CACHE_LIMIT = 50

const searchCache = new Map<string, { at: number; result: SubtitleSearchResult }>()
let lastSearchAt = 0
let searchChain: Promise<unknown> = Promise.resolve()

// 语言偏好：中文界面优先中文字幕；没有单独的「字幕语言」设置项，跟随界面语言
export function subtitleLanguagePreference(language?: Language): string[] {
  return language === 'en' ? ['en', 'zh-cn', 'zh-tw'] : ['zh-cn', 'zh-tw', 'en']
}

// 全局串行 + 最小间隔，避免用户连点搜索把 OpenSubtitles 的免费额度打爆
// 下载/命中缓存后让该文件的搜索结果缓存失效，避免 5 分钟内再次搜索还显示「未下载」
function invalidateSearchCache(fileKey: string): void {
  for (const cacheKey of searchCache.keys()) {
    if (cacheKey.startsWith(`${fileKey}\n`)) searchCache.delete(cacheKey)
  }
}

function throttleSearch<T>(task: () => Promise<T>): Promise<T> {
  const run = searchChain.then(async () => {
    const wait = SEARCH_INTERVAL_MS - (Date.now() - lastSearchAt)
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
    lastSearchAt = Date.now()
    return task()
  })
  searchChain = run.catch(() => undefined)
  return run
}

export async function searchSubtitles(infoHash: string, filePath: string, queryOverride?: string): Promise<SubtitleSearchResult> {
  const file = String(filePath || '')
  if (!file) throw new SubtitleError(SUBTITLE_ERROR.notFound)
  const key = subtitleFileKey(infoHash, file)
  const settings = loadSettings()
  const cleaned = cleanSubtitleQuery(basename(file))
  const title = String(queryOverride || '').trim() || cleaned.title
  if (!title) throw new SubtitleError(SUBTITLE_ERROR.notFound)
  const language = subtitleLanguagePreference(settings.language)
  const cacheKey = `${key}\n${title}\n${language.join(',')}`
  const hit = searchCache.get(cacheKey)
  if (hit && Date.now() - hit.at < SEARCH_REUSE_MS) return hit.result

  const provider = createOpenSubtitlesProvider(settings.opensubtitlesApiKey || '')
  if (!provider.enabled()) throw new SubtitleError(SUBTITLE_ERROR.noKey)

  return throttleSearch(async () => {
    const found = await provider.search({ title, episode: cleaned.episode, language })
    const ranked = rankSubtitles(found, { episode: cleaned.episode, language })
    const cached = listCachedSubtitles(key)
    const cachedIds = new Set(cached.map((candidate) => candidate.id))
    const result: SubtitleSearchResult = {
      query: title,
      candidates: ranked.filter((candidate) => !cachedIds.has(candidate.id)),
      cached
    }
    searchCache.set(cacheKey, { at: Date.now(), result })
    // Map 保持插入顺序：超出上限时淘汰最早的结果，避免常驻内存增长
    if (searchCache.size > SEARCH_CACHE_LIMIT) {
      const oldest = searchCache.keys().next().value
      if (oldest) searchCache.delete(oldest)
    }
    return result
  })
}

export async function downloadSubtitle(infoHash: string, filePath: string, candidate: SubtitleCandidate): Promise<SubtitleDownloadResult> {
  const file = String(filePath || '')
  if (!file || !candidate || !/^\d+$/.test(String(candidate.id || ''))) throw new SubtitleError(SUBTITLE_ERROR.notFound)
  if (/^(ass|ssa|sub)$/i.test(String(candidate.format || ''))) throw new SubtitleError(SUBTITLE_ERROR.unsupported)
  const key = subtitleFileKey(infoHash, file)

  // 命中缓存直接读盘：不联网、不再消耗 OpenSubtitles 下载额度
  const cached = readCachedSubtitle(key, candidate.id)
  if (cached) {
    invalidateSearchCache(key)
    return { candidate: cached.candidate, text: cached.text, ext: cached.ext }
  }

  const settings = loadSettings()
  const provider = createOpenSubtitlesProvider(settings.opensubtitlesApiKey || '')
  if (!provider.enabled()) throw new SubtitleError(SUBTITLE_ERROR.noKey)
  const downloaded = await provider.download(candidate.id)
  if (downloaded.ext !== 'srt' && downloaded.ext !== 'vtt') throw new SubtitleError(SUBTITLE_ERROR.unsupported)
  const saved = saveCachedSubtitle(key, { ...candidate, provider: 'opensubtitles' }, downloaded.text, downloaded.sourceUrl, downloaded.ext)
  invalidateSearchCache(key)
  return {
    candidate: saved.candidate,
    text: saved.text,
    ext: saved.ext,
    ...(downloaded.remaining !== undefined ? { remaining: downloaded.remaining } : {})
  }
}

export function cachedSubtitles(infoHash: string, filePath: string): SubtitleCandidate[] {
  return listCachedSubtitles(subtitleFileKey(infoHash, filePath))
}

// 主进程只回传稳定错误码；未知异常记日志并给通用文案
export function subtitleErrorCode(error: unknown): SubtitleErrorCode {
  if (error instanceof SubtitleError) return error.code
  logger.error('subtitles', error instanceof Error ? error.message : String(error))
  return SUBTITLE_ERROR.unknown
}
