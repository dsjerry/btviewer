// 进度条雪碧图的主进程侧：缓存键、userData/sprites 目录、按 mtime 的 LRU 清理
import { app } from 'electron'
import { createHash } from 'crypto'
import { mkdirSync, readdirSync, rmSync, statSync } from 'fs'
import { join } from 'path'

const SPRITE_FILE = /^([a-f0-9]{16})\.(jpg|json)$/

// 同一文件内容（路径 + 大小 + mtime）得到稳定 key；文件变化后 key 随之变化，旧图自然失效
export function spriteKey(realPath: string, size: number, mtimeMs: number): string {
  return createHash('sha1').update(`${realPath}\n${size}\n${mtimeMs}`).digest('hex').slice(0, 16)
}

export function spriteDir(): string {
  const dir = join(app.getPath('userData'), 'sprites')
  mkdirSync(dir, { recursive: true })
  return dir
}

export const spritePath = (key: string) => join(spriteDir(), `${key}.jpg`)
export const spriteMetaPath = (key: string) => join(spriteDir(), `${key}.json`)

// 按最近修改时间保留 limit 组（同一 key 的 jpg 与 json 视为一组，孤儿文件也按组清理）
export function pruneSprites(limit = 300): void {
  const dir = spriteDir()
  const newest = new Map<string, number>()
  for (const name of readdirSync(dir)) {
    const match = SPRITE_FILE.exec(name)
    if (!match) continue
    const mtime = statSync(join(dir, name)).mtimeMs
    newest.set(match[1], Math.max(newest.get(match[1]) ?? 0, mtime))
  }
  const stale = [...newest.entries()].sort((a, b) => b[1] - a[1]).slice(limit)
  for (const [key] of stale) {
    rmSync(join(dir, `${key}.jpg`), { force: true })
    rmSync(join(dir, `${key}.json`), { force: true })
  }
}
