// aria2 状态/数值到应用模型的纯映射（D2）：抽出来便于单测覆盖分支，
// 这些规则直接决定界面显示什么（是否已完成、是否在下载、进度与剩余时间）。
import type { TorrentStatus } from '../../src/types'

export interface AriaStateInput {
  // aria2 tellStatus 的 status 字段
  status: string
  // aria2 的 seeder 字段（做种中的任务 status 仍是 active）
  seeder?: string
  // 是否是 metadata 下载中的父任务（文件列表还没拿到）
  isMetadata: boolean
}

// 优先级：错误 > 解析中 > 暂停 > 做种/完成 > 下载中 > 连接中
export function mapAriaState({ status, seeder, isMetadata }: AriaStateInput): TorrentStatus['status'] {
  if (status === 'error') return 'error'
  if (isMetadata) return 'parsing'
  if (status === 'paused') return 'paused'
  if (status === 'complete' || seeder === 'true') return 'seeding'
  if (status === 'active') return 'downloading'
  return 'connecting'
}

// 是否已下满：做种中同样算完成；总长度未知（磁力解析中）时不算
export function isFinished(downloaded: number, total: number): boolean {
  return total > 0 && downloaded >= total
}

export function computeProgress(downloaded: number, total: number): number {
  if (!total || total <= 0) return 0
  return Math.min(1, Math.max(0, downloaded / total))
}

// 剩余毫秒；速度为 0（未开始/已暂停）时返回 0，界面据此显示「计算中」
export function computeTimeRemaining(downloaded: number, total: number, speed: number): number {
  if (!speed || speed <= 0) return 0
  const remaining = total - downloaded
  if (remaining <= 0) return 0
  return Math.ceil((remaining / speed) * 1000)
}

// 失败自动重试的退避：5s 起指数增长，封顶 2 分钟；超过上限返回 null（不再重试）
export function retryDelayMs(attempt: number, maxRetries: number): number | null {
  if (!Number.isFinite(attempt) || attempt < 1) return null
  if (attempt > maxRetries) return null
  return Math.min(120000, 5000 * 2 ** (attempt - 1))
}

// 下一次自动重试的决策（纯函数）：在已有计数基础上自增并算退避；超过上限返回 null。
// 以前 retryTorrent 会顺手把 retryCounts 清掉，导致 attempt 永远从 1 开始（恒定 5s 无限重试），
// 把这段规则抽出来便于单测覆盖「计数保留 / 上限停止」。
export function nextRetryAttempt(current: number | undefined, maxRetries: number): { attempt: number; delay: number } | null {
  const attempt = (Number.isFinite(current) && (current as number) > 0 ? Math.floor(current as number) : 0) + 1
  const delay = retryDelayMs(attempt, maxRetries)
  if (delay === null) return null
  return { attempt, delay }
}

export interface AriaFileLike { index: string; path: string; length: string; completedLength: string; selected: string }
export interface AriaStatusLike {
  gid: string
  status: string
  bitfield?: string
  totalLength: string
  completedLength: string
  downloadSpeed: string
  uploadSpeed: string
  uploadLength?: string
  connections: string
  dir: string
  errorMessage?: string
  errorCode?: string
  seeder?: string
  bittorrent?: { infoHash?: string; info?: { name?: string } }
  info?: string
  followedBy?: string[]
  belongsTo?: string
  files?: AriaFileLike[]
}

// 轮询时只抓关键字段（去掉 files/bittorrent），合并到上一次的完整状态上：
// 新对象缺字段时沿用 prev 的对应值，避免列表页文件进度/任务名在快速轮询帧里被清空。
export function mergePolledStatus<T extends AriaStatusLike>(prev: T | undefined, next: T): T {
  if (!prev) return next
  const merged = { ...next } as unknown as Record<string, unknown>
  const source = prev as unknown as Record<string, unknown>
  // 只回填「整块结构化字段」；errorMessage/errorCode/seeder 等可选状态字段保留本次轮询结果，
  // 否则错误信息会粘在已经恢复正常的任务上
  for (const key of ['files', 'bittorrent', 'bitfield', 'followedBy', 'belongsTo', 'dir', 'uploadLength', 'info']) {
    if (merged[key] === undefined && source[key] !== undefined) merged[key] = source[key]
  }
  return merged as T
}

// 状态是否有界面可见变化（替代整体 JSON.stringify：避免每秒为所有任务的 files/bittorrent 分配大字符串）
export function sameAriaStatus(prev: AriaStatusLike | undefined, next: AriaStatusLike): boolean {
  if (!prev) return false
  const scalarKeys: Array<keyof AriaStatusLike> = ['gid', 'status', 'totalLength', 'completedLength', 'downloadSpeed', 'uploadSpeed', 'uploadLength', 'connections', 'dir', 'errorMessage', 'errorCode', 'seeder', 'bitfield', 'info']
  for (const key of scalarKeys) if (prev[key] !== next[key]) return false
  const prevHash = prev.bittorrent?.infoHash
  const nextHash = next.bittorrent?.infoHash
  if (prevHash !== nextHash) return false
  if (prev.bittorrent?.info?.name !== next.bittorrent?.info?.name) return false
  const prevFollowed = prev.followedBy || []
  const nextFollowed = next.followedBy || []
  if (prevFollowed.length !== nextFollowed.length) return false
  for (let i = 0; i < prevFollowed.length; i++) if (prevFollowed[i] !== nextFollowed[i]) return false
  if ((prev.belongsTo || '') !== (next.belongsTo || '')) return false
  if (!sameFiles(prev.files, next.files)) return false
  return true
}

function sameFiles(prev: AriaFileLike[] | undefined, next: AriaFileLike[] | undefined): boolean {
  if (prev === next) return true
  const a = prev || []
  const b = next || []
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const left = a[i]
    const right = b[i]
    if (left.index !== right.index || left.path !== right.path || left.length !== right.length || left.completedLength !== right.completedLength || left.selected !== right.selected) return false
  }
  return true
}

export interface SelectableFile {
  index: string
  path: string
}

// 「只下载选中文件」：按完整路径或文件名匹配 aria2 的文件序号；
// 没传 filePaths 表示全选，传了但一个都没匹配上返回空数组（调用方据此报错，避免误下全量）
export function selectFileIndexes(files: SelectableFile[], filePaths?: string[], baseName: (path: string) => string = (path) => path.split(/[\\/]/).pop() || path): string[] {
  if (!filePaths?.length) return files.map((file) => file.index)
  return files
    .filter((file) => filePaths.includes(file.path) || filePaths.includes(baseName(file.path)))
    .map((file) => file.index)
}
