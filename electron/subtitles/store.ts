// 在线字幕磁盘缓存：userData/subtitles/<sha1(sourceUrl)>.srt + subtitles.json 索引。
// 命中缓存不联网；索引按最近使用时间做 LRU（默认 200 条），损坏的索引回退为空表。
import { app } from 'electron'
import { createHash } from 'crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { readJson, writeJsonAtomic } from '../stores/storage'
import type { SubtitleCandidate } from '../../src/types'

const CACHE_FILE = /^[a-f0-9]{40}\.(srt|vtt)$/
const DEFAULT_LIMIT = 200

export interface SubtitleCacheEntry {
  candidate: SubtitleCandidate
  file: string
  sourceUrl: string
  cachedAt: number
  lastUsedAt: number
}

export type SubtitleCacheIndex = Record<string, SubtitleCacheEntry[]>

export interface CachedSubtitle {
  candidate: SubtitleCandidate
  text: string
  ext: 'srt' | 'vtt'
}

export function subtitleCacheDir(): string {
  const dir = join(app.getPath('userData'), 'subtitles')
  mkdirSync(dir, { recursive: true })
  return dir
}

export const subtitleIndexPath = () => join(subtitleCacheDir(), 'subtitles.json')

export function subtitleFileKey(infoHash: string, filePath: string): string {
  return `${String(infoHash || '')}:${String(filePath || '')}`
}

export function sourceHash(sourceUrl: string): string {
  return createHash('sha1').update(String(sourceUrl)).digest('hex')
}

function isCandidate(value: unknown): value is SubtitleCandidate {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<SubtitleCandidate>
  return typeof candidate.id === 'string' && candidate.id.length > 0
    && typeof candidate.language === 'string'
    && typeof candidate.release === 'string'
    && typeof candidate.format === 'string'
    && Number.isFinite(Number(candidate.downloads))
}

// 索引是普通 JSON，读取前逐项校验：损坏项丢弃，避免手工改坏文件导致整个字幕面板崩掉
export function normalizeIndex(raw: unknown): SubtitleCacheIndex {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const index: SubtitleCacheIndex = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || !Array.isArray(value)) continue
    const entries: SubtitleCacheEntry[] = []
    for (const item of value) {
      if (!item || typeof item !== 'object') continue
      const entry = item as Partial<SubtitleCacheEntry>
      if (!isCandidate(entry.candidate)) continue
      if (typeof entry.file !== 'string' || !CACHE_FILE.test(entry.file)) continue
      if (typeof entry.sourceUrl !== 'string') continue
      entries.push({
        candidate: {
          ...entry.candidate,
          provider: 'opensubtitles',
          downloads: Math.max(0, Number(entry.candidate.downloads) || 0)
        },
        file: entry.file,
        sourceUrl: entry.sourceUrl,
        cachedAt: Number.isFinite(Number(entry.cachedAt)) ? Number(entry.cachedAt) : 0,
        lastUsedAt: Number.isFinite(Number(entry.lastUsedAt)) ? Number(entry.lastUsedAt) : 0
      })
    }
    if (entries.length) index[key] = entries
  }
  return index
}

function readIndex(): SubtitleCacheIndex {
  return normalizeIndex(readJson<unknown>(subtitleIndexPath(), {}))
}

function writeIndex(index: SubtitleCacheIndex) {
  writeJsonAtomic(subtitleIndexPath(), index)
}

// 纯函数：保留最近使用的 limit 条，返回新索引与被淘汰的文件名（调用方负责删文件）
export function pruneIndex(index: SubtitleCacheIndex, limit = DEFAULT_LIMIT): { index: SubtitleCacheIndex; removedFiles: string[] } {
  const rows: Array<{ key: string; entry: SubtitleCacheEntry }> = []
  for (const [key, entries] of Object.entries(index)) {
    for (const entry of entries) rows.push({ key, entry })
  }
  rows.sort((a, b) => b.entry.lastUsedAt - a.entry.lastUsedAt)
  const keptRows = rows.slice(0, Math.max(0, Math.floor(limit)))
  const next: SubtitleCacheIndex = {}
  for (const row of keptRows) {
    if (!next[row.key]) next[row.key] = []
    next[row.key].push(row.entry)
  }
  // 同一文件可能被多个文件键引用；只有完全没人引用时才删除
  const keptFiles = new Set(keptRows.map((row) => row.entry.file))
  const removedFiles = [...new Set(rows.filter((row) => !keptFiles.has(row.entry.file)).map((row) => row.entry.file))]
  return { index: next, removedFiles }
}

export function pruneSubtitles(limit = DEFAULT_LIMIT): void {
  const index = readIndex()
  const pruned = pruneIndex(index, limit)
  writeIndex(pruned.index)
  const dir = subtitleCacheDir()
  for (const file of pruned.removedFiles) rmSync(join(dir, file), { force: true })
  // 索引里没登记的孤儿文件（例如上次写索引前进程被杀）也一并清掉
  for (const name of readdirSync(dir)) {
    if (CACHE_FILE.test(name) && !Object.values(pruned.index).some((entries) => entries.some((entry) => entry.file === name))) {
      rmSync(join(dir, name), { force: true })
    }
  }
}

export function saveCachedSubtitle(fileKey: string, candidate: SubtitleCandidate, text: string, sourceUrl: string, ext: 'srt' | 'vtt'): CachedSubtitle {
  if (!fileKey || !candidate?.id) throw new Error('字幕缓存键无效')
  const suffix = ext === 'vtt' ? 'vtt' : 'srt'
  const file = `${sourceHash(sourceUrl)}.${suffix}`
  writeFileSync(join(subtitleCacheDir(), file), text, 'utf8')
  const index = readIndex()
  const now = Date.now()
  const entries = index[fileKey] || []
  index[fileKey] = [
    ...entries.filter((entry) => entry.candidate.id !== candidate.id && entry.file !== file),
    { candidate: { ...candidate, downloaded: true }, file, sourceUrl, cachedAt: now, lastUsedAt: now }
  ]
  writeIndex(index)
  pruneSubtitles()
  return { candidate: { ...candidate, downloaded: true }, text, ext }
}

export function readCachedSubtitle(fileKey: string, candidateId: string): CachedSubtitle | null {
  const index = readIndex()
  const entries = index[fileKey] || []
  const entry = entries.find((item) => item.candidate.id === candidateId)
  if (!entry) return null
  const path = join(subtitleCacheDir(), entry.file)
  try {
    if (!existsSync(path)) throw new Error('缓存文件不存在')
    const text = readFileSync(path, 'utf8')
    entry.lastUsedAt = Date.now()
    writeIndex(index)
    return { candidate: { ...entry.candidate, downloaded: true }, text, ext: entry.file.endsWith('.vtt') ? 'vtt' : 'srt' }
  } catch {
    // 文件被外部删掉：从索引里摘除，下次重新下载
    index[fileKey] = entries.filter((item) => item !== entry)
    if (!index[fileKey].length) delete index[fileKey]
    writeIndex(index)
    return null
  }
}

export function listCachedSubtitles(fileKey: string): SubtitleCandidate[] {
  const entries = readIndex()[fileKey] || []
  return entries
    .filter((entry) => existsSync(join(subtitleCacheDir(), entry.file)))
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
    .map((entry) => ({ ...entry.candidate, downloaded: true }))
}
