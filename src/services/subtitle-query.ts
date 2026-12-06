// 在线字幕搜索词清洗（纯函数，主进程与渲染层共用）：
// 去扩展名/组名/季集/压制噪声，保留片名与年份；剧集另外给出 SxxExx 供候选排序。
import { episodeLabel, NOISE_TOKENS, parseEpisode, removeEpisodeMarker } from './episode'

const BRACKET_GROUP = /\[[^\]]*\]|\([^)]*\)/g
const YEAR_ONLY = /^[([](?:19|20)\d{2}[\])]$/
// 只有确认是带压制标记的命名，才把结尾的 -GROUP 当组名切掉，避免误伤片名里的连字符
const QUALITY_MARKER = /(2160p|1080[pi]|720p|480p|4k|uhd|hdr|bluray|blu-ray|bdrip|brrip|web-?dl|webrip|hdtv|hdrip|dvdrip|remux|x26[45]|h\.?26[45]|hevc|avc|av1|10bit|8bit)/i
const TRUNCATE = 60

export interface CleanedSubtitleQuery {
  title: string
  episode?: string
}

export function cleanSubtitleQuery(fileName: string): CleanedSubtitleQuery {
  const raw = String(fileName || '')
  const tag = parseEpisode(raw)
  let base = raw.replace(/\.[a-z0-9]{2,4}$/i, '')
  // 方括号/圆括号里通常是压制组、分辨率或音轨；只有纯年份保留（对检索有用）
  base = base.replace(BRACKET_GROUP, (group) => (YEAR_ONLY.test(group) ? ` ${group.slice(1, -1)} ` : ' '))
  // 季集标记及其后的版本尾巴（S01E02 / 1x02 / 第2季第3集 / EP03）；此时扩展名已经去掉
  base = removeEpisodeMarker(base, false)
  const hasQualityMarker = QUALITY_MARKER.test(base)
  // 复用剧集归集用的噪声正则，避免两套规则漂移
  base = base.replace(new RegExp(NOISE_TOKENS.source, NOISE_TOKENS.flags), ' ')
  // 先归一化分隔符，再切结尾的 -GROUP：否则会把片名里的 Spider-Man 一路吃到只剩 Spider
  base = base.replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (hasQualityMarker) base = base.replace(/\s-\s*[A-Za-z0-9][A-Za-z0-9._ -]{1,39}$/, ' ').trim()
  base = base.replace(/^[\s\-–—]+|[\s\-–—]+$/g, '').trim()
  // 极端命名（整串都是组名）清空时退回只去扩展名的原文，至少还能搜
  if (!base) base = raw.replace(/\.[a-z0-9]{2,4}$/i, '').replace(/[()[\]]/g, ' ').replace(/[._]+/g, ' ').trim()
  return {
    title: base.slice(0, TRUNCATE).trim(),
    ...(tag ? { episode: episodeLabel(tag) } : {})
  }
}
