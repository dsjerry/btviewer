import type { LegacyThemeAccent, ThemeAccent } from '../types'

// 主题强调色预设（纯数据，便于单测；实际色值在 global.css 的 [data-accent] 块里）
export const DEFAULT_THEME_ACCENT: ThemeAccent = 'lime'

export interface ThemeAccentPreset {
  id: ThemeAccent
  // 设置页色板圆点用的主色，与 CSS 中 --accent-raw 保持一致
  swatch: string
  labelKey: string
}

export const THEME_ACCENTS: readonly ThemeAccentPreset[] = [
  { id: 'lime', swatch: '#d8f36a', labelKey: 'settings.accentLime' },
  { id: 'glacier', swatch: '#7cc7ff', labelKey: 'settings.accentGlacier' },
  { id: 'violet', swatch: '#b79bff', labelKey: 'settings.accentViolet' },
  { id: 'sunset', swatch: '#ff9d62', labelKey: 'settings.accentSunset' },
  { id: 'sakura', swatch: '#ff9fbd', labelKey: 'settings.accentSakura' },
  { id: 'magenta', swatch: '#ff6bd6', labelKey: 'settings.accentMagenta' },
  { id: 'coral', swatch: '#ff747a', labelKey: 'settings.accentCoral' },
  { id: 'champagne', swatch: '#e8c785', labelKey: 'settings.accentChampagne' },
  { id: 'mint', swatch: '#56e0cd', labelKey: 'settings.accentMint' },
  { id: 'mocha', swatch: '#cba78d', labelKey: 'settings.accentMocha' },
  { id: 'titanium', swatch: '#d5d8e0', labelKey: 'settings.accentTitanium' }
]

// 旧五色 ID → 新预设：旧设置文件里的 themeColor 仍能平滑加载
const LEGACY_ACCENTS: Record<LegacyThemeAccent, ThemeAccent> = {
  sky: 'glacier',
  amber: 'sunset',
  rose: 'sakura'
}

export const LEGACY_ACCENT_MAP: Readonly<Record<string, ThemeAccent>> = {
  ...LEGACY_ACCENTS,
  // 旧默认值本身仍有效
  lime: 'lime',
  violet: 'violet'
}

export function isPresetAccent(value: unknown): value is ThemeAccent {
  return THEME_ACCENTS.some((item) => item.id === value)
}

export function accentSwatch(accent: ThemeAccent): string {
  return THEME_ACCENTS.find((item) => item.id === accent)?.swatch ?? THEME_ACCENTS[0].swatch
}

// 设置文件是纯 JSON，可能被手改成未知值：旧五色 ID 映射到新预设，其它未知值回落默认色
export function resolveAccent(value: unknown): ThemeAccent {
  if (isPresetAccent(value)) return value
  if (typeof value === 'string' && value in LEGACY_ACCENT_MAP) return LEGACY_ACCENT_MAP[value]
  return DEFAULT_THEME_ACCENT
}
