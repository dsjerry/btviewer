import { describe, expect, it } from 'vitest'
import {
  contrastRatio, deriveAccentTokens, extractPaletteFromPixels, hexToOklchSliders, mixHex, normalizeHex,
  oklchSlidersToHex, oklchToHex, hexToOklch, parseHex, rgbToHex
} from '../src/services/spectrum-color'

describe('HEX 与 OKLCH 基础', () => {
  it('解析与规整大小写/短 HEX', () => {
    expect(normalizeHex('#ABC')).toBe('#aabbcc')
    expect(normalizeHex('d8f36a')).toBe('#d8f36a')
    expect(normalizeHex('#GGGGGG')).toBeNull()
    expect(normalizeHex('')).toBeNull()
    expect(normalizeHex(123)).toBeNull()
    expect(parseHex('#ff9d62')).toEqual([255, 157, 98])
    expect(rgbToHex([255, 157, 98])).toBe('#ff9d62')
  })

  it('sRGB → OKLCH → sRGB 往返误差极小', () => {
    for (const hex of ['#d8f36a', '#7cc7ff', '#ff747a', '#101010', '#fefefe', '#56e0cd']) {
      const oklch = hexToOklch(hex)
      expect(oklch.l).toBeGreaterThanOrEqual(0)
      expect(oklch.l).toBeLessThanOrEqual(1)
      expect(oklch.h).toBeGreaterThanOrEqual(0)
      expect(oklch.h).toBeLessThan(360)
      const round = parseHex(oklchToHex(oklch))!
      const original = parseHex(hex)!
      round.forEach((channel, index) => expect(Math.abs(channel - original[index])).toBeLessThanOrEqual(2))
    }
  })

  it('OKLCH 滑杆值与 HEX 可互转', () => {
    const sliders = hexToOklchSliders('#ff9d62')
    expect(sliders.h).toBeGreaterThan(30)
    expect(sliders.h).toBeLessThan(80)
    const hex = oklchSlidersToHex(sliders.l, sliders.c, sliders.h)
    expect(parseHex(hex)).not.toBeNull()
    expect(oklchSlidersToHex(50, 100, 360)).toMatch(/^#[0-9a-f]{6}$/)
  })
})

describe('OKLCH 衍生色与对比度保护', () => {
  it('任意输入色都生成可读的暗色原始色与亮色文字', () => {
    const samples = ['#d8f36a', '#7cc7ff', '#ff9d62', '#cba78d', '#224488', '#ff0000', '#ffffff', '#101010', '#808080']
    for (const sample of samples) {
      for (const mode of ['dark', 'light'] as const) {
        const tokens = deriveAccentTokens(sample, mode)
        expect(parseHex(tokens.raw), `${sample}/${mode} raw`).not.toBeNull()
        expect(contrastRatio(tokens.raw, tokens.on), `${sample}/${mode} on 填充对比`).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(tokens.lightText, '#fbfbf4'), `${sample}/${mode} 亮色卡片`).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(tokens.lightText, '#f2f2ea'), `${sample}/${mode} 亮色页面`).toBeGreaterThanOrEqual(4.5)
        const soft = mixHex(tokens.raw === normalizeHex(sample) ? tokens.raw : normalizeHex(sample)!, '#f2f2ea', 0.45)
        // 亮色强调查询使用亮色原始填充色
        const lightRaw = normalizeHex(sample)!
        const softLight = mixHex(lightRaw, '#f2f2ea', 0.45)
        expect(contrastRatio(tokens.lightText, softLight), `${sample}/${mode} 亮色强调底`).toBeGreaterThanOrEqual(4)
        expect(contrastRatio(tokens.playbackRaw, '#11110f'), `${sample}/${mode} 播放器暗底`).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(tokens.playbackRaw, tokens.playbackOn), `${sample}/${mode} 播放器填充`).toBeGreaterThanOrEqual(4.5)
        expect(soft).toBeTruthy()
      }
    }
  })

  it('非法输入回落到默认青柠而不是抛错', () => {
    const tokens = deriveAccentTokens('not-a-color', 'dark')
    expect(parseHex(tokens.raw)).not.toBeNull()
  })

  it('亮色原始色保留输入色作为填充', () => {
    expect(deriveAccentTokens('#ff9d62', 'light').raw).toBe('#ff9d62')
    expect(deriveAccentTokens('#7cc7ff', 'light').raw).toBe('#7cc7ff')
  })
})

describe('从图片生成主题的像素取色', () => {
  const makePixels = (colors: Array<[number, number, number, number]>) => {
    const pixels: number[] = []
    for (const [r, g, b, repeat] of colors) {
      for (let i = 0; i < repeat; i += 1) pixels.push(r, g, b, 255)
    }
    return new Uint8ClampedArray(pixels)
  }

  it('从多色像素中提取主体色并去重', () => {
    const pixels = makePixels([
      [255, 116, 122, 50], // 珊瑚红主体
      [86, 224, 205, 20], // 薄荷
      [124, 199, 255, 12], // 冰川蓝
      [20, 20, 20, 60], // 近黑背景应被过滤
      [250, 250, 250, 40] // 近白背景应被过滤
    ])
    const palette = extractPaletteFromPixels(pixels, pixels.length / 4, 1, 3)
    expect(palette.length).toBeGreaterThan(0)
    expect(palette.length).toBeLessThanOrEqual(3)
    expect(new Set(palette).size).toBe(palette.length)
    const top = parseHex(palette[0])!
    expect(top[0]).toBeGreaterThan(180)
    expect(top[1]).toBeLessThan(160)
  })

  it('灰度图回退到主体灰阶，空图返回空数组', () => {
    const gray = makePixels([[120, 120, 120, 30], [200, 200, 200, 5]])
    expect(extractPaletteFromPixels(gray, 35, 1, 3).length).toBeGreaterThan(0)
    expect(extractPaletteFromPixels(new Uint8ClampedArray([]), 0, 0)).toEqual([])
  })
})
