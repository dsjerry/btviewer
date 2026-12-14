// 下载目录策略：默认放在用户「下载」目录下的 BTViewer 子目录。
//
// 为什么不再用 userData：旧版本（≤1.7.0）默认落在
// macOS 的 ~/Library/Application Support/btviewer/aria2-downloads —— 那儿在很多
// 「清理缓存 / 卸载残留」工具眼里就是应用缓存，扫掉后下载好的视频凭空消失，
// 任务却还留在 tasks.json 里（表现为「已完成但一直转圈」）。
// 放进 ~/Downloads/BTViewer 后，用户在访达里一眼能看到、也更容易自己备份。
import { app } from 'electron'
import { cpSync, existsSync, readdirSync, renameSync, rmSync } from 'fs'
import { join, resolve, sep } from 'path'

export const DOWNLOAD_DIR_NAME = 'BTViewer'

// 新默认目录：~/Downloads/BTViewer（各平台的「下载」目录由系统给出）
export function defaultDownloadDir(): string {
  return join(app.getPath('downloads'), DOWNLOAD_DIR_NAME)
}

// 旧默认目录：仅用于识别旧配置并迁移已下载的文件
export function legacyDownloadDir(): string {
  return join(app.getPath('userData'), 'aria2-downloads')
}

// 配置里的目录是不是「内置默认」：空串、新默认、旧默认都算没自定义过
export function isBuiltinDownloadDir(dir: string | undefined | null): boolean {
  if (!dir) return true
  const value = resolve(dir)
  return value === resolve(defaultDownloadDir()) || value === resolve(legacyDownloadDir())
}

export interface DownloadDirPlan {
  // 实际使用的目录
  dir: string
  // 需要把旧目录里的文件搬过来
  needsMigration: boolean
  // 配置里的值需要改写（空串或旧默认 → 新默认）
  changed: boolean
}

// 依据配置算出最终目录：用户自定义过就尊重用户，其余（空串 / 旧默认）升级到新默认
export function resolveDownloadDir(configured: string | undefined | null, target: string, legacy: string): DownloadDirPlan {
  const value = (configured || '').trim()
  if (!value) return { dir: target, needsMigration: true, changed: true }
  const resolved = resolve(value)
  if (resolved === resolve(target)) return { dir: value, needsMigration: false, changed: false }
  if (resolved === resolve(legacy)) return { dir: target, needsMigration: true, changed: true }
  return { dir: value, needsMigration: false, changed: false }
}

export interface DirMigrationResult {
  moved: number
  skipped: number
  failed: number
}

// 把旧目录里的内容整体搬到新目录：同名已存在就跳过（不覆盖用户文件），
// 跨设备（EXDEV）时退回复制 + 删除
export function moveDirContents(from: string, to: string): DirMigrationResult {
  const result: DirMigrationResult = { moved: 0, skipped: 0, failed: 0 }
  if (!existsSync(from) || resolve(from) === resolve(to)) return result
  let entries: string[]
  try { entries = readdirSync(from) } catch { return result }
  for (const name of entries) {
    const source = join(from, name)
    const target = join(to, name)
    if (existsSync(target)) { result.skipped++; continue }
    try {
      renameSync(source, target)
      result.moved++
    } catch {
      try {
        cpSync(source, target, { recursive: true })
        rmSync(source, { recursive: true, force: true })
        result.moved++
      } catch { result.failed++ }
    }
  }
  return result
}

// 迁移后修正持久化的文件路径：旧目录前缀换成新目录前缀，其余路径原样保留
export function rewriteFilePath(filePath: string, from: string, to: string): string {
  if (!filePath) return filePath
  const source = resolve(from)
  const value = resolve(filePath)
  if (value === source) return to
  if (!value.startsWith(source + sep)) return filePath
  return join(to, value.slice(source.length + 1))
}

// 批量修正任务记录里的文件路径（视频任务的 filePath）：返回是否有改动
export function rewriteTaskFilePaths(tasks: Array<{ filePath?: string }>, from: string, to: string): boolean {
  let changed = false
  for (const task of tasks) {
    if (!task.filePath) continue
    const next = rewriteFilePath(task.filePath, from, to)
    if (next !== task.filePath) { task.filePath = next; changed = true }
  }
  return changed
}
