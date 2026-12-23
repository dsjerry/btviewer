import { ipc } from './ipc'
import getThumbnail from './thumbnail'
import { deriveAccentTokens, normalizeHex } from './spectrum-color'
import { extractPaletteFromImageSrc } from './image-theme'

export const PLAYER_COLOR_CACHE_KEY = 'btviewer-player-colors'
const MAX_CACHE_ENTRIES = 120

export type PlayerColorCache = Record<string, string>

export function parsePlayerColorCache(raw: unknown): PlayerColorCache {
  if (!raw || typeof raw !== 'object') return {}
  const result: PlayerColorCache = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const hex = normalizeHex(value)
    if (!key || !hex) continue
    result[key] = hex
    if (Object.keys(result).length >= MAX_CACHE_ENTRIES) break
  }
  return result
}

export function rememberPlayerColor(cache: PlayerColorCache, key: string, hex: string): PlayerColorCache {
  const normalized = normalizeHex(hex)
  if (!key || !normalized) return { ...cache }
  const next: PlayerColorCache = { [key]: normalized }
  for (const [existingKey, value] of Object.entries(cache)) {
    if (existingKey === key) continue
    next[existingKey] = value
    if (Object.keys(next).length >= MAX_CACHE_ENTRIES) break
  }
  return next
}

function readStorageCache(): PlayerColorCache {
  try {
    const raw = localStorage.getItem(PLAYER_COLOR_CACHE_KEY)
    return raw ? parsePlayerColorCache(JSON.parse(raw)) : {}
  } catch { return {} }
}

function writeStorageCache(cache: PlayerColorCache): void {
  try { localStorage.setItem(PLAYER_COLOR_CACHE_KEY, JSON.stringify(cache)) } catch { /* 配额满时忽略 */ }
}

// 内存缓存：undefined 未查询，null 本次会话已尝试但无可用颜色（回退主题色）
const memory = new Map<string, string | null>()

export function clearPlayerColorCacheForTests(): void { memory.clear() }

export interface PlayerColorDeps {
  key: string
  loadCover: () => Promise<string | null>
  loadThumbnail: () => Promise<string | null>
  extract: (src: string) => Promise<string[]>
  storage?: { read: () => PlayerColorCache; write: (cache: PlayerColorCache) => void }
  // 外部注入内存缓存便于单测
  memo?: Map<string, string | null>
}

// 解析顺序：内存/本地缓存 → 内嵌封面 → 缩略图 → 失败回退 null（由播放器使用当前主题色）
export async function resolvePlayerColorWithDeps(deps: PlayerColorDeps): Promise<string | null> {
  const memo = deps.memo ?? memory
  if (memo.has(deps.key)) return memo.get(deps.key) ?? null
  const storage = deps.storage ?? { read: readStorageCache, write: writeStorageCache }
  const cached = storage.read()[deps.key]
  if (cached) {
    memo.set(deps.key, cached)
    return cached
  }
  let picked: string | null = null
  try {
    const cover = await deps.loadCover().catch(() => null)
    if (cover) {
      const palette = await deps.extract(cover).catch(() => [])
      picked = palette.map(normalizeHex).find(Boolean) ?? null
    }
  } catch { picked = null }
  if (!picked) {
    try {
      const thumbnail = await deps.loadThumbnail().catch(() => null)
      if (thumbnail) {
        const palette = await deps.extract(thumbnail).catch(() => [])
        picked = palette.map(normalizeHex).find(Boolean) ?? null
      }
    } catch { picked = null }
  }
  memo.set(deps.key, picked)
  if (picked) storage.write(rememberPlayerColor(storage.read(), deps.key, picked))
  return picked
}

export function playerColorKey(infoHash: string, filePath: string): string {
  return `${infoHash}:${filePath}`
}

export function resolvePlayerColor(infoHash: string, filePath: string): Promise<string | null> {
  const key = playerColorKey(infoHash, filePath)
  return resolvePlayerColorWithDeps({
    key,
    loadCover: async () => {
      const result = await ipc.getEmbeddedCover(infoHash, filePath)
      return result.success && result.data ? result.data : null
    },
    loadThumbnail: () => getThumbnail(infoHash, filePath),
    extract: (src) => extractPaletteFromImageSrc(src, 3)
  })
}

// 播放器固定暗底：把动态取色映射成一组安全对比度的局部 CSS 变量（只作用于控件/环境光，不改视频帧）
export function playerAccentVars(hex: string): Record<string, string> {
  const normalized = normalizeHex(hex) ?? '#d8f36a'
  const tokens = deriveAccentTokens(normalized, 'dark')
  return {
    '--accent': tokens.playbackRaw,
    '--accent-raw': tokens.playbackRaw,
    '--accent-bright': tokens.playbackBright,
    '--accent-hover': tokens.playbackHover,
    '--accent-notice': tokens.playbackNotice,
    '--accent-muted': tokens.playbackMuted,
    '--accent-on': tokens.playbackOn,
    '--accent-text': tokens.playbackRaw,
    '--accent-text-hover': tokens.playbackHover,
    '--nav-active-text': tokens.playbackRaw,
    '--notice-strong': tokens.playbackNotice,
    '--text-on-accent': tokens.playbackOn,
    '--border-focus': tokens.playbackRaw,
    '--border-accent-hover': tokens.playbackRaw,
    '--accent-raw-playback': tokens.playbackRaw,
    '--player-ambient': tokens.playbackRaw
  }
}
