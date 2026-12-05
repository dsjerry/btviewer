import { describe, expect, it } from 'vitest'
import { planSprite, spriteArgs } from '../electron/stream/sprite'

describe('planSprite', () => {
  it('短于 60 秒不生成预览', () => {
    expect(planSprite(0, 1920, 1080)).toBeNull()
    expect(planSprite(59, 1920, 1080)).toBeNull()
  })

  it('60 秒起生成，间隔不小于 5 秒', () => {
    const plan = planSprite(60, 1920, 1080)
    expect(plan).toMatchObject({ interval: 5, count: 12, columns: 10, rows: 2, cellWidth: 160, cellHeight: 90 })
  })

  it('2 小时片源按 100 格均分', () => {
    const plan = planSprite(7200, 1920, 1080)
    expect(plan?.count).toBe(100)
    expect(plan?.interval).toBe(72)
    expect(plan?.rows).toBe(10)
  })

  it('4 小时片源仍封顶 100 格', () => {
    expect(planSprite(14400, 1920, 1080)?.count).toBe(100)
  })

  it('恰好 100 格的边界', () => {
    expect(planSprite(500, 1920, 1080)?.count).toBe(100)
  })

  it('竖屏按实际画幅计算格高，不强制 16:9', () => {
    expect(planSprite(120, 1080, 1920)?.cellHeight).toBe(284)
  })

  it('异常画幅返回 null', () => {
    expect(planSprite(120, 0, 1080)).toBeNull()
    expect(planSprite(120, 1920, -1)).toBeNull()
    expect(planSprite(120, Number.NaN, 1080)).toBeNull()
  })
})

describe('spriteArgs', () => {
  it('参数顺序固定，fps 为 count / duration', () => {
    const plan = planSprite(7200, 1920, 1080)!
    const args = spriteArgs('/in.mkv', '/out.jpg', plan)
    expect(args.slice(0, 2)).toEqual(['-nostdin', '-hide_banner'])
    expect(args[args.indexOf('-i') + 1]).toBe('/in.mkv')
    expect(args[args.indexOf('-vf') + 1]).toBe('fps=0.013888888888888888,scale=160:90,tile=10x10:padding=0:margin=0')
    const short = spriteArgs('/in.mkv', '/out.jpg', planSprite(120, 1920, 1080)!)
    expect(short[short.indexOf('-vf') + 1]).toContain('tile=10x3:')
    expect(args.slice(-4)).toEqual(['-f', 'image2', '-y', '/out.jpg'])
    expect(args).toContain('-an')
    expect(args).toContain('-sn')
  })
})
