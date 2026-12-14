// 本地媒体库列表的等价比较：主进程每次返回的都是 IPC 克隆出来的新数组，
// 直接 setState 会让身份变化 → 触发整树重渲染。数据没变时保持原数组身份，
// 避免「刷新 → 重渲染 → 再刷新」的自持循环。
import type { LocalMediaEntry } from '../types'

// 单条引用是否等价（影响展示的字段都在这里）
export function sameLocalEntry(a: LocalMediaEntry, b: LocalMediaEntry): boolean {
  return a.path === b.path
    && a.name === b.name
    && a.size === b.size
    && a.type === b.type
    && a.addedAt === b.addedAt
    && !!a.missing === !!b.missing
}

// 两个列表是否等价（顺序敏感：主进程已按 addedAt 倒序排好）
export function sameLocalList(a: LocalMediaEntry[], b: LocalMediaEntry[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (!sameLocalEntry(a[i], b[i])) return false
  return true
}
