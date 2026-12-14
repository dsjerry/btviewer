import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// electron mock：getPath 按名字返回不同的临时目录
let root = ''
const paths: Record<string, string> = {}
vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      paths[name] ||= join(root, name)
      return paths[name]
    }
  }
}))

const load = () => import('../electron/infra/download-dir')

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'btviewer-download-dir-'))
  for (const key of Object.keys(paths)) delete paths[key]
  vi.resetModules()
})
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

describe('下载目录策略', () => {
  it('默认目录在系统「下载」目录下的 BTViewer 子目录', async () => {
    const { defaultDownloadDir, DOWNLOAD_DIR_NAME } = await load()
    expect(defaultDownloadDir()).toBe(join(root, 'downloads', DOWNLOAD_DIR_NAME))
  })

  it('旧默认目录仍在 userData 下（用于识别并迁移）', async () => {
    const { legacyDownloadDir } = await load()
    expect(legacyDownloadDir()).toBe(join(root, 'userData', 'aria2-downloads'))
  })

  it('空串、新默认、旧默认都算「没自定义」，其它目录算自定义', async () => {
    const { isBuiltinDownloadDir, defaultDownloadDir, legacyDownloadDir } = await load()
    expect(isBuiltinDownloadDir('')).toBe(true)
    expect(isBuiltinDownloadDir(undefined)).toBe(true)
    expect(isBuiltinDownloadDir(defaultDownloadDir())).toBe(true)
    expect(isBuiltinDownloadDir(legacyDownloadDir())).toBe(true)
    expect(isBuiltinDownloadDir('/tmp/custom-dir')).toBe(false)
  })

  it('目录规划：空串/旧默认升级到新默认，自定义目录保持不变', async () => {
    const { resolveDownloadDir } = await load()
    const target = join(root, 'downloads', 'BTViewer')
    const legacy = join(root, 'userData', 'aria2-downloads')
    expect(resolveDownloadDir('', target, legacy)).toEqual({ dir: target, needsMigration: true, changed: true })
    expect(resolveDownloadDir(undefined, target, legacy)).toEqual({ dir: target, needsMigration: true, changed: true })
    expect(resolveDownloadDir(legacy, target, legacy)).toEqual({ dir: target, needsMigration: true, changed: true })
    expect(resolveDownloadDir(target, target, legacy)).toEqual({ dir: target, needsMigration: false, changed: false })
    const custom = join(root, 'my-videos')
    expect(resolveDownloadDir(custom, target, legacy)).toEqual({ dir: custom, needsMigration: false, changed: false })
  })
})

describe('目录迁移', () => {
  it('把旧目录内容搬到新目录', async () => {
    const { moveDirContents } = await load()
    const from = join(root, 'old')
    const to = join(root, 'new')
    mkdirSync(from, { recursive: true })
    mkdirSync(to, { recursive: true })
    writeFileSync(join(from, 'a.mp4'), 'a')
    writeFileSync(join(from, 'b.txt'), 'b')
    const result = moveDirContents(from, to)
    expect(result).toEqual({ moved: 2, skipped: 0, failed: 0 })
    expect(existsSync(join(to, 'a.mp4'))).toBe(true)
    expect(existsSync(join(from, 'a.mp4'))).toBe(false)
  })

  it('目标已存在同名文件时跳过，不覆盖用户文件', async () => {
    const { moveDirContents } = await load()
    const from = join(root, 'old')
    const to = join(root, 'new')
    mkdirSync(from, { recursive: true })
    mkdirSync(to, { recursive: true })
    writeFileSync(join(from, 'a.mp4'), 'old')
    writeFileSync(join(to, 'a.mp4'), 'new')
    const result = moveDirContents(from, to)
    expect(result).toEqual({ moved: 0, skipped: 1, failed: 0 })
    expect(readFileSync(join(to, 'a.mp4'), 'utf8')).toBe('new')
  })

  it('旧目录不存在时什么都不做', async () => {
    const { moveDirContents } = await load()
    expect(moveDirContents(join(root, 'nope'), join(root, 'new'))).toEqual({ moved: 0, skipped: 0, failed: 0 })
  })
})

describe('持久化路径改写', () => {
  it('旧目录前缀换成新目录前缀', async () => {
    const { rewriteFilePath } = await load()
    const from = join(root, 'old')
    const to = join(root, 'new')
    expect(rewriteFilePath(join(from, 'movie.mp4'), from, to)).toBe(join(to, 'movie.mp4'))
    expect(rewriteFilePath(join(from, 'sub', 'a.mp4'), from, to)).toBe(join(to, 'sub', 'a.mp4'))
  })

  it('不在旧目录下的路径保持不变', async () => {
    const { rewriteFilePath } = await load()
    const from = join(root, 'old')
    const to = join(root, 'new')
    const other = join(root, 'elsewhere', 'x.mp4')
    expect(rewriteFilePath(other, from, to)).toBe(other)
    expect(rewriteFilePath('', from, to)).toBe('')
  })

  it('批量改写任务记录里的文件路径，并报告是否有改动', async () => {
    const { rewriteTaskFilePaths } = await load()
    const from = join(root, 'old')
    const to = join(root, 'new')
    const tasks = [
      { filePath: join(from, 'movie.mp4') },
      { filePath: join(from, 'sub', 'a.mp4') },
      { filePath: join(root, 'other', 'b.mp4') },
      {}
    ]
    expect(rewriteTaskFilePaths(tasks, from, to)).toBe(true)
    expect(tasks[0].filePath).toBe(join(to, 'movie.mp4'))
    expect(tasks[1].filePath).toBe(join(to, 'sub', 'a.mp4'))
    expect(tasks[2].filePath).toBe(join(root, 'other', 'b.mp4'))
    expect(tasks[3].filePath).toBeUndefined()
    // 再次改写：路径已在新目录，没有改动
    expect(rewriteTaskFilePaths(tasks, from, to)).toBe(false)
  })
})
