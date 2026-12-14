import { describe, expect, it } from 'vitest'
import { sameLocalEntry, sameLocalList } from '../src/services/local-diff'
import type { LocalMediaEntry } from '../src/types'

const entry = (path: string, patch: Partial<LocalMediaEntry> = {}): LocalMediaEntry => ({
  path,
  name: path.split('/').pop() || path,
  size: 100,
  type: 'video',
  addedAt: 1,
  ...patch
})

describe('本地媒体库列表比较', () => {
  it('内容相同的两份列表视为等价（保持数组身份，避免无谓重渲染）', () => {
    const a = [entry('/a.mp4'), entry('/b.mp4', { addedAt: 2 })]
    const b = [entry('/a.mp4'), entry('/b.mp4', { addedAt: 2 })]
    expect(sameLocalList(a, b)).toBe(true)
    expect(sameLocalList(a, a)).toBe(true)
  })

  it('路径 / 名称 / 大小 / 类型 / 时间 / missing 任一不同即视为变化', () => {
    const base = entry('/a.mp4')
    expect(sameLocalEntry(base, entry('/a.mp4'))).toBe(true)
    expect(sameLocalEntry(base, entry('/other.mp4'))).toBe(false)
    expect(sameLocalEntry(base, entry('/a.mp4', { name: 'x.mp4' }))).toBe(false)
    expect(sameLocalEntry(base, entry('/a.mp4', { size: 200 }))).toBe(false)
    expect(sameLocalEntry(base, entry('/a.mp4', { type: 'audio' }))).toBe(false)
    expect(sameLocalEntry(base, entry('/a.mp4', { addedAt: 9 }))).toBe(false)
    expect(sameLocalEntry(base, entry('/a.mp4', { missing: true }))).toBe(false)
    // missing 的 false 与 undefined 视为一致（主进程有时省略该字段）
    expect(sameLocalEntry(entry('/a.mp4', { missing: false }), entry('/a.mp4'))).toBe(true)
  })

  it('长度或顺序不同视为变化', () => {
    const a = [entry('/a.mp4'), entry('/b.mp4')]
    const b = [entry('/b.mp4'), entry('/a.mp4')]
    expect(sameLocalList(a, b)).toBe(false)
    expect(sameLocalList(a, [entry('/a.mp4')])).toBe(false)
    expect(sameLocalList([], [])).toBe(true)
  })
})
