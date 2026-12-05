import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({}))

import { spriteKey } from '../electron/stores/sprite-store'

describe('spriteKey', () => {
  it('同一文件的 key 稳定，且为 16 位十六进制', () => {
    const a = spriteKey('/videos/a.mkv', 1024, 1700000000000)
    expect(a).toMatch(/^[a-f0-9]{16}$/)
    expect(spriteKey('/videos/a.mkv', 1024, 1700000000000)).toBe(a)
  })

  it('大小或 mtime 变化后 key 随之变化', () => {
    const base = spriteKey('/videos/a.mkv', 1024, 1700000000000)
    expect(spriteKey('/videos/a.mkv', 1025, 1700000000000)).not.toBe(base)
    expect(spriteKey('/videos/a.mkv', 1024, 1700000000001)).not.toBe(base)
  })

  it('不同路径即使大小与 mtime 相同也不冲突', () => {
    expect(spriteKey('/videos/a.mkv', 1024, 1)).not.toBe(spriteKey('/videos/b.mkv', 1024, 1))
  })
})
