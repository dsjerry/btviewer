// 在线字幕候选排序（纯函数）：语言偏好 > 集数匹配 > 下载量 > 格式。
// 分数规则与计划一致：语言首位 +3（之后按偏好递减）、集数匹配 +2、
// 集数明确不匹配 -2、有下载量 +1、srt +1；同分按下载量降序。
import type { SubtitleCandidate, SubtitleQuery } from '../../src/types'
import { episodeLabel, parseEpisode } from '../../src/services/episode'

const LANGUAGE_ALIASES: Record<string, string> = {
  zh: 'zh-cn',
  'zh-hans': 'zh-cn',
  'zh-hant': 'zh-tw',
  chi: 'zh-cn',
  zho: 'zh-cn',
  eng: 'en',
  jpn: 'ja',
  kor: 'ko'
}

function normalizeLanguage(code: string): string {
  const lower = String(code || '').trim().toLowerCase().replace('_', '-')
  return LANGUAGE_ALIASES[lower] || lower
}

export function subtitleScore(candidate: SubtitleCandidate, query: Pick<SubtitleQuery, 'episode' | 'language'>): number {
  let score = 0
  const language = normalizeLanguage(candidate.language)
  const preferred = query.language.map(normalizeLanguage)
  const languageIndex = preferred.indexOf(language)
  // 第一偏好 +3、第二 +2、第三 +1；不在偏好里不加分
  if (languageIndex >= 0) score += Math.max(0, 3 - languageIndex)

  if (query.episode) {
    // OpenSubtitles 的 release 有时没有扩展名（如 "Show.S01E02"）；补一个假扩展名再解析，
    // 否则 parseEpisode 会把 .S01E02 当成扩展名切掉
    const candidateTag = parseEpisode(candidate.release) || parseEpisode(`${candidate.release}.mkv`)
    const candidateEpisode = candidateTag ? episodeLabel(candidateTag) : ''
    if (candidateEpisode && candidateEpisode === query.episode.toUpperCase()) score += 2
    // 明确是别的集数：降权，避免把 S01E03 排到 S01E02 前面
    else if (candidateEpisode) score -= 2
  }

  if (Number(candidate.downloads) > 0) score += 1
  if (String(candidate.format || '').toLowerCase() === 'srt') score += 1
  return score
}

export function rankSubtitles(candidates: SubtitleCandidate[], query: Pick<SubtitleQuery, 'episode' | 'language'>): SubtitleCandidate[] {
  return candidates
    .map((candidate) => ({ candidate, score: subtitleScore(candidate, query) }))
    .sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score
      if (b.candidate.downloads !== a.candidate.downloads) return b.candidate.downloads - a.candidate.downloads
      return a.candidate.release.localeCompare(b.candidate.release, undefined, { sensitivity: 'base' })
    })
    .map((item) => item.candidate)
}
