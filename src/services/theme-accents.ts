import type { ThemeAccent } from '../types'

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
  { id: 'sky', swatch: '#7cc7ff', labelKey: 'settings.accentSky' },
  { id: 'violet', swatch: '#b79bff', labelKey: 'settings.accentViolet' },
  { id: 'amber', swatch: '#ffb454', labelKey: 'settings.accentAmber' },
  { id: 'rose', swatch: '#ff8fb1', labelKey: 'settings.accentRose' }
]

// 设置文件是纯 JSON，可能被手改成未知值：一律回落到默认色
export function resolveAccent(value: unknown): ThemeAccent {
  return THEME_ACCENTS.some((item) => item.id === value) ? (value as ThemeAccent) : DEFAULT_THEME_ACCENT
}
