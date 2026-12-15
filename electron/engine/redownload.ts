// 「重新下载」的状态构造（纯函数，便于单测）：过渡态与失败回滚。
// 关键约束：重下期间任务必须留在 statuses 里（key 不变），否则渲染层轮询 getAllStatuses
// 找不到任务，详情页会卸载并跳回媒体库列表。
import type { TorrentStatusType } from '../../src/types'

export interface RedownloadTransitionStatus {
  gid: string
  status: string
  totalLength: string
  completedLength: string
  downloadSpeed: string
  uploadSpeed: string
  connections: string
  dir: string
  files: []
}

// 过渡态：原地替换任务状态（files 清空，done 由调用方置回 false）。
// status 写 'connecting'（不是 aria2 的 active/complete/paused 等），界面映射为「连接中」，
// 且不会被误判成「已完成」触发完成边沿。
export function redownloadTransitionStatus(gid: string, dir: string): RedownloadTransitionStatus {
  return { gid, status: 'connecting', totalLength: '0', completedLength: '0', downloadSpeed: '0', uploadSpeed: '0', connections: '0', dir, files: [] }
}

// 失败回滚：恢复重下前的状态与文件列表，只把错误信息挂上去。
// status 置为 error 供详情页/下载面板展示错误；进度与 files 保留重下前的值，
// 详情页据此仍能看到「文件已丢失」提示与「重新下载」按钮。
export function redownloadFailureStatus<T extends { status: string; errorMessage?: string; downloadSpeed: string; uploadSpeed: string }>(prev: T, errorMessage: string): T & { status: TorrentStatusType } {
  return { ...prev, status: 'error', errorMessage, downloadSpeed: '0', uploadSpeed: '0' }
}
