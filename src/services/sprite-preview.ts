// 进度条雪碧图的格子定位（纯函数，不碰 DOM）：把进度比例换算成第几格、第几列、第几行。
import type { SpriteMeta } from '../types'

export function spriteCell(meta: Pick<SpriteMeta, 'count' | 'columns'>, ratio: number): { index: number; col: number; row: number } {
  const clamped = Math.min(1, Math.max(0, Number.isFinite(ratio) ? ratio : 0))
  const index = Math.min(meta.count - 1, Math.max(0, Math.floor(clamped * meta.count)))
  return { index, col: index % meta.columns, row: Math.floor(index / meta.columns) }
}
