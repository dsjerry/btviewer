import type { ModeAppearance, SpectrumThemeSettings, ThemeAccent } from '../types'
import { DEFAULT_THEME_ACCENT, accentSwatch, isPresetAccent, resolveAccent } from './theme-accents'
import { DEFAULT_ACCENT_HEX, normalizeHex } from './spectrum-color'

export const DEFAULT_SPECTRUM_INTENSITY = 35
export const MAX_RECENT_COLORS = 8
export const SPECTRUM_VERSION = 1 as const

export function clampIntensity(value: unknown): number {
  const number = Number(value)
  if (!Number.isFinite(number)) return DEFAULT_SPECTRUM_INTENSITY
  return Math.min(100, Math.max(0, Math.round(number)))
}

function sanitizeAppearance(raw: unknown, fallback: ModeAppearance): ModeAppearance {
  if (!raw || typeof raw !== 'object') return { ...fallback }
  const source = raw as Partial<ModeAppearance>
  const accent: ThemeAccent | 'custom' = source.accent === 'custom' ? 'custom' : resolveAccent(source.accent)
  const customColor = normalizeHex(source.customColor) ?? fallback.customColor ?? DEFAULT_ACCENT_HEX
  const intensity = source.intensity === undefined ? fallback.intensity : clampIntensity(source.intensity)
  return { accent, customColor, intensity }
}

export function defaultSpectrumTheme(): SpectrumThemeSettings {
  const base: ModeAppearance = { accent: DEFAULT_THEME_ACCENT, customColor: DEFAULT_ACCENT_HEX, intensity: DEFAULT_SPECTRUM_INTENSITY }
  return {
    version: SPECTRUM_VERSION,
    accent: base.accent,
    customColor: base.customColor,
    intensity: base.intensity,
    perMode: false,
    light: { ...base },
    dark: { ...base },
    recentColors: [],
    playerDynamicColor: false
  }
}

export function sanitizeRecentColors(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of value) {
    const hex = normalizeHex(item)
    if (!hex || seen.has(hex)) continue
    seen.add(hex)
    result.push(hex)
    if (result.length >= MAX_RECENT_COLORS) break
  }
  return result
}

export function addRecentColor(list: readonly string[], hex: string): string[] {
  const normalized = normalizeHex(hex)
  if (!normalized) return sanitizeRecentColors(list)
  return sanitizeRecentColors([normalized, ...list])
}

// 读取设置：优先 themeSpectrum；旧设置只有 themeColor 时迁移为默认强度与共享预设
export function resolveSpectrumSettings(raw: unknown, legacyThemeColor?: unknown): SpectrumThemeSettings {
  const defaults = defaultSpectrumTheme()
  if (!raw || typeof raw !== 'object') {
    const accent = legacyThemeColor === undefined ? DEFAULT_THEME_ACCENT : resolveAccent(legacyThemeColor)
    const migrated: ModeAppearance = { accent, customColor: accentSwatch(accent), intensity: DEFAULT_SPECTRUM_INTENSITY }
    return { ...defaults, accent, customColor: migrated.customColor, light: { ...migrated }, dark: { ...migrated } }
  }
  const source = raw as Partial<SpectrumThemeSettings>
  const sharedAccent: ThemeAccent | 'custom' = source.accent === 'custom' ? 'custom' : resolveAccent(source.accent)
  const customColor = normalizeHex(source.customColor) ?? (sharedAccent === 'custom' ? DEFAULT_ACCENT_HEX : accentSwatch(sharedAccent as ThemeAccent))
  const intensity = source.intensity === undefined ? DEFAULT_SPECTRUM_INTENSITY : clampIntensity(source.intensity)
  const shared: ModeAppearance = { accent: sharedAccent, customColor, intensity }
  const perMode = source.perMode === true
  const light = sanitizeAppearance(source.light, shared)
  const dark = sanitizeAppearance(source.dark, shared)
  const normalizedLight = perMode ? light : { ...shared }
  const normalizedDark = perMode ? dark : { ...shared }
  return {
    version: SPECTRUM_VERSION,
    accent: sharedAccent,
    customColor,
    intensity,
    perMode,
    light: normalizedLight,
    dark: normalizedDark,
    recentColors: sanitizeRecentColors(source.recentColors),
    playerDynamicColor: source.playerDynamicColor === true
  }
}

export interface EffectiveAppearance extends ModeAppearance {
  // 实际用于渲染的 HEX（预设取预设主色，自定义取 customColor）
  hex: string
}

export function resolveAppearance(settings: SpectrumThemeSettings, mode: 'light' | 'dark'): EffectiveAppearance {
  const raw = settings.perMode
    ? settings[mode]
    : { accent: settings.accent, customColor: settings.customColor, intensity: settings.intensity }
  const accent = raw.accent === 'custom' ? 'custom' : resolveAccent(raw.accent)
  const customColor = normalizeHex(raw.customColor) ?? DEFAULT_ACCENT_HEX
  const hex = accent === 'custom' ? customColor : accentSwatch(accent)
  return { accent, customColor, intensity: clampIntensity(raw.intensity), hex }
}

export interface AppearancePatch {
  accent?: ThemeAccent | 'custom'
  customColor?: string
  intensity?: number
}

// 修改当前明暗的外观；关闭 perMode 时同步写入共享与明暗两份，开启时只改对应模式
export function withAppearance(settings: SpectrumThemeSettings, mode: 'light' | 'dark', patch: AppearancePatch): SpectrumThemeSettings {
  const apply = (base: ModeAppearance): ModeAppearance => {
    const accent = patch.accent === undefined
      ? base.accent
      : patch.accent === 'custom' ? 'custom' : resolveAccent(patch.accent)
    const customColor = patch.customColor === undefined
      ? base.customColor
      : normalizeHex(patch.customColor) ?? base.customColor
    const intensity = patch.intensity === undefined ? base.intensity : clampIntensity(patch.intensity)
    return { accent, customColor, intensity }
  }
  if (!settings.perMode) {
    const shared = apply({ accent: settings.accent, customColor: settings.customColor, intensity: settings.intensity })
    return { ...settings, accent: shared.accent, customColor: shared.customColor, intensity: shared.intensity, light: { ...shared }, dark: { ...shared } }
  }
  const nextMode = apply(settings[mode])
  return { ...settings, [mode]: nextMode }
}

export function setPerMode(settings: SpectrumThemeSettings, perMode: boolean, currentMode: 'light' | 'dark'): SpectrumThemeSettings {
  if (perMode === settings.perMode) return settings
  const current = resolveAppearance(settings, currentMode)
  const base: ModeAppearance = { accent: current.accent, customColor: current.customColor, intensity: current.intensity }
  if (perMode) {
    return { ...settings, perMode: true, light: { ...base }, dark: { ...base } }
  }
  return { ...settings, perMode: false, accent: base.accent, customColor: base.customColor, intensity: base.intensity, light: { ...base }, dark: { ...base } }
}

export function resetSpectrumTheme(): SpectrumThemeSettings {
  return defaultSpectrumTheme()
}

// 兼容旧字段：写入当前解析模式下可用的预设 ID（自定义色无预设时回落到 lime）
export function legacyThemeColor(settings: SpectrumThemeSettings, mode: 'light' | 'dark', fallback: ThemeAccent = DEFAULT_THEME_ACCENT): ThemeAccent {
  const appearance = resolveAppearance(settings, mode)
  if (isPresetAccent(appearance.accent)) return appearance.accent
  return fallback
}

// 启动首屏缓存（index.html 内联脚本也读取同一结构）
export interface ThemeBootCache {
  v: 1
  mode: 'light' | 'dark' | 'system'
  resolved: 'light' | 'dark'
  accent: string
  vars: Record<string, string>
  // 亮/暗各自的完整内联变量（分模式或自定义色时首屏按系统亮暗选择，避免一闪）
  varsByMode?: { light: Record<string, string>; dark: Record<string, string> }
  spectrum: SpectrumThemeSettings
}

const sanitizeVars = (value: unknown): Record<string, string> => {
  if (!value || typeof value !== 'object') return {}
  const result: Record<string, string> = {}
  for (const [key, item] of Object.entries(value)) {
    if (key.startsWith('--') && typeof item === 'string') result[key] = item
  }
  return result
}

export function parseBootCache(raw: unknown): ThemeBootCache | null {
  if (!raw || typeof raw !== 'object') return null
  const source = raw as Partial<ThemeBootCache>
  if (source.v !== 1) return null
  if (source.mode !== 'light' && source.mode !== 'dark' && source.mode !== 'system') return null
  const spectrum = resolveSpectrumSettings(source.spectrum, source.spectrum ? undefined : 'lime')
  const resolved = source.mode === 'system'
    ? (source.resolved === 'light' ? 'light' : 'dark')
    : source.mode
  const byMode = source.varsByMode
  const varsByMode = byMode && typeof byMode === 'object'
    ? { light: sanitizeVars(byMode.light), dark: sanitizeVars(byMode.dark) }
    : undefined
  return {
    v: 1,
    mode: source.mode,
    resolved,
    accent: typeof source.accent === 'string' ? source.accent : '',
    vars: sanitizeVars(source.vars),
    ...(varsByMode ? { varsByMode } : {}),
    spectrum
  }
}
