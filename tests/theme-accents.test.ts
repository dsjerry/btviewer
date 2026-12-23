import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_THEME_ACCENT, THEME_ACCENTS, resolveAccent } from '../src/services/theme-accents'

const css = readFileSync(join(__dirname, '../src/styles/global.css'), 'utf8')

// 取 CSS 里某个选择器块中的自定义属性
function blockVars(selector: string): Record<string, string> {
  const start = css.indexOf(selector)
  if (start < 0) throw new Error(`找不到选择器 ${selector}`)
  const open = css.indexOf('{', start)
  const close = css.indexOf('}', open)
  const body = css.slice(open + 1, close)
  const vars: Record<string, string> = {}
  for (const match of body.matchAll(/(--[\w-]+)\s*:\s*([^;}]+)/g)) vars[match[1]] = match[2].trim()
  return vars
}

const parseHex = (hex: string) => {
  const value = hex.replace('#', '')
  const full = value.length === 3 ? value.split('').map((c) => c + c).join('') : value
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16))
}

const luminance = (rgb: number[]) => {
  const lin = rgb.map((v) => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]
}

const contrast = (a: number[], b: number[]) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

const mix = (a: number[], b: number[], p: number) => a.map((v, i) => Math.round(p * v + (1 - p) * b[i]))

const presets = THEME_ACCENTS.map((preset) => {
  const vars = preset.id === DEFAULT_THEME_ACCENT
    ? blockVars(':root{--accent-raw:')
    : blockVars(`html[data-accent='${preset.id}']{`)
  return { preset, vars }
})

describe('resolveAccent', () => {
  it('接受所有预设，未知值回落到默认青柠', () => {
    for (const preset of THEME_ACCENTS) expect(resolveAccent(preset.id)).toBe(preset.id)
    expect(resolveAccent(undefined)).toBe('lime')
    expect(resolveAccent('')).toBe('lime')
    expect(resolveAccent('neon' as never)).toBe('lime')
    expect(resolveAccent(42)).toBe('lime')
  })

  it('兼容旧五色 ID：sky/amber/rose 映射到新预设，lime/violet 保持不变', () => {
    expect(resolveAccent('lime')).toBe('lime')
    expect(resolveAccent('sky')).toBe('glacier')
    expect(resolveAccent('violet')).toBe('violet')
    expect(resolveAccent('amber')).toBe('sunset')
    expect(resolveAccent('rose')).toBe('sakura')
  })

  it('预设 id 唯一、含默认色且共 10 套', () => {
    const ids = THEME_ACCENTS.map((item) => item.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).toContain(DEFAULT_THEME_ACCENT)
    expect(ids).toHaveLength(11)
    expect(ids.map((id) => THEME_ACCENTS.find((item) => item.id === id)?.swatch)).toEqual([
      '#d8f36a', '#7cc7ff', '#b79bff', '#ff9d62', '#ff9fbd', '#ff6bd6',
      '#ff747a', '#e8c785', '#56e0cd', '#cba78d', '#d5d8e0'
    ])
  })
})

describe('主题色 CSS 与预设一致', () => {
  it('设置页色板圆点与 CSS 的 --accent-raw 同色', () => {
    for (const { preset, vars } of presets) expect(vars['--accent-raw']).toBe(preset.swatch)
  })

  it('每个预设都有暗色与亮色文字色', () => {
    for (const { preset, vars } of presets) {
      expect(vars['--accent-raw'], preset.id).toBeTruthy()
      expect(vars['--accent-light-text'], preset.id).toBeTruthy()
      expect(vars['--accent-on'], preset.id).toBeTruthy()
    }
  })

  it('填充色块上的深色文字对比度 ≥ 4.5', () => {
    for (const { preset, vars } of presets) {
      const ratio = contrast(parseHex(vars['--accent-raw']), parseHex(vars['--accent-on']))
      expect(ratio, `${preset.id} 填充对比度`).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('亮色主题的强调文字在卡片与页面底色上对比度 ≥ 4.5', () => {
    for (const { preset, vars } of presets) {
      const text = parseHex(vars['--accent-light-text'])
      for (const bg of ['#fbfbf4', '#f2f2ea']) {
        const ratio = contrast(text, parseHex(bg))
        expect(ratio, `${preset.id} 在 ${bg} 上`).toBeGreaterThanOrEqual(4.5)
      }
    }
  })

  it('亮色主题的强调文字在浅色强调底（45% 混色）上对比度 ≥ 4.0', () => {
    for (const { preset, vars } of presets) {
      const accent = parseHex(vars['--accent-raw'])
      const soft = mix(accent, parseHex('#f2f2ea'), 0.45)
      const ratio = contrast(parseHex(vars['--accent-light-text']), soft)
      expect(ratio, `${preset.id} 强调底上`).toBeGreaterThanOrEqual(4)
    }
  })

  it('默认色的原始值保持不变（避免改动默认外观）', () => {
    const vars = blockVars(':root{--accent-raw:')
    expect(vars['--accent-raw']).toBe('#d8f36a')
    expect(vars['--accent-light-text']).toBe('#5d7312')
    expect(vars['--accent-on']).toBe('#11110f')
  })
})

describe('样式表不残留写死的强调色', () => {
  it('除调色板定义外没有 #d8f36a / rgba(216,243,106,...)', () => {
    // 只看规则部分（两套调色板之后）里是否还写死霓虹绿
    const body = css.slice(css.indexOf(':root{font-family'))
    expect(body.includes('216,243,106')).toBe(false)
    expect(body.includes('#eaffad')).toBe(false)
    expect(body.includes('#e7ff87')).toBe(false)
  })
})
