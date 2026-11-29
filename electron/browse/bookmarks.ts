// 浏览页书签：持久化到 userData/bookmarks.json，按 URL 去重（重复收藏更新标题并保留原时间）。
// 只存「标题 + URL」，打开时交给浏览视图导航，播放/嗅探由既有链路承接。
import { createHash } from 'crypto'
import { readFileSync } from 'fs'
import { join } from 'path'
import { app } from 'electron'
import type { Bookmark } from '../../src/types'
import { writeJsonAtomic } from '../stores/storage'

const bookmarksFile = () => join(app.getPath('userData'), 'bookmarks.json')
let cache: Bookmark[] | null = null

function loadAll(): Bookmark[] {
  if (cache) return cache
  try {
    const parsed = JSON.parse(readFileSync(bookmarksFile(), 'utf8')) as Bookmark[]
    cache = Array.isArray(parsed) ? parsed.filter((entry) => entry && typeof entry.url === 'string' && typeof entry.id === 'string') : []
  } catch { cache = [] }
  return cache
}

function persist(entries: Bookmark[]) {
  cache = entries
  writeJsonAtomic(bookmarksFile(), entries)
}

function normalizeUrl(url: string): string {
  const value = url.trim()
  return /^https?:\/\//i.test(value) ? value : ''
}

// 收藏：按 URL 去重，已存在时更新标题；标题为空时用主机名兜底
export function addBookmark(url: string, title: string): Bookmark[] {
  const value = normalizeUrl(url)
  if (!value) throw new Error('仅支持收藏 http(s) 页面')
  const all = loadAll()
  const id = createHash('sha1').update(value).digest('hex')
  const existing = all.find((entry) => entry.id === id)
  if (existing) {
    existing.title = title.trim() || existing.title
  } else {
    const safeTitle = title.trim() || new URL(value).hostname
    all.push({ id, url: value, title: safeTitle, addedAt: Date.now() })
  }
  persist(all)
  return listBookmarks()
}

export function removeBookmark(id: string): Bookmark[] {
  persist(loadAll().filter((entry) => entry.id !== id))
  return listBookmarks()
}

export function listBookmarks(): Bookmark[] {
  return loadAll().slice().sort((a, b) => b.addedAt - a.addedAt)
}
