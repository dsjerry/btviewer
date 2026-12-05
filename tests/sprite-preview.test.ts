import { describe, expect, it } from 'vitest'
import { spriteCell } from '../src/services/sprite-preview'

const meta = { count: 24, columns: 10 }

describe('spriteCell', () => {
  it('起点与终点落在首格与末格', () => {
    expect(spriteCell(meta, 0)).toEqual({ index: 0, col: 0, row: 0 })
    expect(spriteCell(meta, 1)).toEqual({ index: 23, col: 3, row: 2 })
  })

  it('按列优先换算行列', () => {
    expect(spriteCell(meta, 0.5)).toEqual({ index: 12, col: 2, row: 1 })
  })

  it('越界与非法比例被夹紧', () => {
    expect(spriteCell(meta, -0.3)).toEqual({ index: 0, col: 0, row: 0 })
    expect(spriteCell(meta, 1.7).index).toBe(23)
    expect(spriteCell(meta, Number.NaN).index).toBe(0)
  })
})
