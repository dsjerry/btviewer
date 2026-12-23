import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SPECTRUM_INTENSITY, addRecentColor, clampIntensity, defaultSpectrumTheme, legacyThemeColor,
  resolveAppearance, resolveSpectrumSettings, sanitizeRecentColors, setPerMode, withAppearance
} from '../src/services/spectrum-theme'
import { computeAmbianceVars } from '../src/services/theme'

describe('Spectrum 设置模型与旧设置迁移', () => {
  it('默认值：青柠、35% 氛围、共享设置、播放器动态取色关闭', () => {
    const defaults = defaultSpectrumTheme()
    expect(defaults.accent).toBe('lime')
    expect(defaults.intensity).toBe(DEFAULT_SPECTRUM_INTENSITY)
    expect(defaults.intensity).toBe(35)
    expect(defaults.perMode).toBe(false)
    expect(defaults.playerDynamicColor).toBe(false)
    expect(defaults.recentColors).toEqual([])
    expect(resolveAppearance(defaults, 'dark').hex).toBe('#d8f36a')
  })

  it('旧 themeColor 五色迁移到新预设（含 sky/amber/rose）', () => {
    expect(resolveSpectrumSettings(undefined, 'sky').accent).toBe('glacier')
    expect(resolveSpectrumSettings(undefined, 'amber').accent).toBe('sunset')
    expect(resolveSpectrumSettings(undefined, 'rose').accent).toBe('sakura')
    expect(resolveSpectrumSettings(undefined, 'violet').accent).toBe('violet')
    expect(resolveSpectrumSettings(undefined, 'lime').accent).toBe('lime')
    expect(resolveSpectrumSettings(undefined, undefined).accent).toBe('lime')
    expect(resolveSpectrumSettings(undefined, 'broken').accent).toBe('lime')
  })

  it('新设置能覆盖旧字段，并把非法 JSON 值归一化', () => {
    const resolved = resolveSpectrumSettings({
      accent: 'custom', customColor: 'ABC', intensity: 250, perMode: false,
      recentColors: ['#abcdef', 'abcdef', 'zzz', 12, '#123456', '#123456', '#111111', '#222222', '#333333', '#444444', '#555555', '#666666'],
      playerDynamicColor: true
    }, 'violet')
    expect(resolved.accent).toBe('custom')
    expect(resolved.customColor).toBe('#aabbcc')
    expect(resolved.intensity).toBe(100)
    expect(resolved.recentColors).toHaveLength(8)
    expect(resolved.recentColors[0]).toBe('#abcdef')
    expect(resolved.recentColors[1]).toBe('#123456')
    expect(resolved.playerDynamicColor).toBe(true)
    expect(clampIntensity(-20)).toBe(0)
    expect(clampIntensity('nope')).toBe(35)
  })

  it('明暗分别记忆颜色与强度，并可在共享/分模式间切换', () => {
    const shared = defaultSpectrumTheme()
    const perMode = setPerMode(shared, true, 'dark')
    expect(perMode.perMode).toBe(true)
    expect(perMode.light.intensity).toBe(35)
    expect(perMode.dark.intensity).toBe(35)
    const lightEdited = withAppearance(perMode, 'light', { accent: 'mint', intensity: 70 })
    const darkEdited = withAppearance(lightEdited, 'dark', { accent: 'coral', customColor: '#ff747a', intensity: 10 })
    expect(resolveAppearance(darkEdited, 'light')).toMatchObject({ accent: 'mint', hex: '#56e0cd', intensity: 70 })
    expect(resolveAppearance(darkEdited, 'dark')).toMatchObject({ accent: 'coral', hex: '#ff747a', intensity: 10 })
    // 共享模式下改一次两份同步
    const backToShared = setPerMode(darkEdited, false, 'light')
    expect(resolveAppearance(backToShared, 'dark')).toMatchObject({ accent: 'mint', intensity: 70 })
    expect(backToShared.light).toEqual(backToShared.dark)
  })

  it('自定义颜色在所有模式下保留 HEX，预设则使用预设主色', () => {
    let settings = defaultSpectrumTheme()
    settings = withAppearance(settings, 'dark', { accent: 'custom', customColor: '#224488', intensity: 55 })
    expect(resolveAppearance(settings, 'dark')).toMatchObject({ accent: 'custom', hex: '#224488', intensity: 55 })
    settings = withAppearance(settings, 'dark', { accent: 'mojito' as never })
    expect(settings.accent).toBe('lime')
    expect(legacyThemeColor(settings, 'dark')).toBe('lime')
  })

  it('最近 8 色最新在前且去重', () => {
    let recent: string[] = []
    for (const color of ['#111111', '#222222', '#333333', '#444444', '#555555', '#666666', '#777777', '#888888', '#999999']) recent = addRecentColor(recent, color)
    expect(recent).toHaveLength(8)
    expect(recent[0]).toBe('#999999')
    expect(recent).not.toContain('#111111')
    expect(addRecentColor(recent, '#999999')[0]).toBe('#999999')
    expect(sanitizeRecentColors(['zzz', null, '#abc'])).toEqual(['#aabbcc'])
  })
})

describe('氛围强度变量', () => {
  it('默认 35% 生成克制的小比例，0% 全为 0', () => {
    const vars = computeAmbianceVars(35)
    expect(vars['--ambiance-card-pct']).toBe('3.5%')
    expect(vars['--ambiance-sidebar-pct']).toBe('3.15%')
    expect(vars['--ambiance-glow-pct']).toBe('15.75%')
    expect(Object.values(computeAmbianceVars(0)).every((value) => value === '0%')).toBe(true)
  })
})

describe('首屏主题缓存解析', () => {
  it('清洗缓存并保留明暗两套首屏变量', async () => {
    const { parseBootCache } = await import('../src/services/spectrum-theme')
    const parsed = parseBootCache({
      v: 1, mode: 'system', resolved: 'dark', accent: 'custom',
      vars: { '--accent-raw': '#ff9d62', bad: 1 },
      varsByMode: { light: { '--accent-raw': '#ff9d62' }, dark: { '--ambiance-card-pct': '3.5%' } },
      spectrum: { accent: 'custom', customColor: '#ff9d62', intensity: 40, perMode: true, light: { accent: 'mint', customColor: '#56e0cd', intensity: 20 }, dark: { accent: 'custom', customColor: '#ff9d62', intensity: 40 } }
    })
    expect(parsed?.mode).toBe('system')
    expect(parsed?.accent).toBe('custom')
    expect(parsed?.vars).toEqual({ '--accent-raw': '#ff9d62' })
    expect(parsed?.varsByMode?.light['--accent-raw']).toBe('#ff9d62')
    expect(parsed?.varsByMode?.dark['--ambiance-card-pct']).toBe('3.5%')
    expect(parsed?.spectrum.light.accent).toBe('mint')
    expect(parsed?.spectrum.dark.intensity).toBe(40)
    expect(parseBootCache({ v: 2, mode: 'dark' })).toBeNull()
    expect(parseBootCache(null)).toBeNull()
  })
})
