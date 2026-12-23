import type { SpectrumThemeSettings, ThemeAccent, ThemeMode } from '../types'
import { DEFAULT_THEME_ACCENT, resolveAccent } from './theme-accents'
import { resolveAppearance, resolveSpectrumSettings, type ThemeBootCache } from './spectrum-theme'
import { deriveAccentTokens, normalizeHex } from './spectrum-color'

const scheme = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  ? window.matchMedia('(prefers-color-scheme: dark)')
  : { matches: false, addEventListener: () => undefined, removeEventListener: () => undefined } as unknown as MediaQueryList
export const THEME_BOOT_KEY = 'btviewer-theme-boot'

const AMBIANCE_KEYS = ['--ambiance-card-pct', '--ambiance-sidebar-pct', '--ambiance-bg-pct', '--ambiance-glow-pct'] as const
const CUSTOM_TOKEN_KEYS = [
  '--accent-raw', '--accent-bright', '--accent-hover', '--accent-notice', '--accent-muted',
  '--accent-light-text', '--accent-light-hover', '--accent-light-border', '--accent-on',
  '--accent-raw-playback', '--accent-bright-playback', '--accent-hover-playback', '--accent-notice-playback', '--accent-on-playback'
] as const
const ALL_MANAGED_KEYS = [...AMBIANCE_KEYS, ...CUSTOM_TOKEN_KEYS]

// 'system' 依据操作系统当前亮暗偏好解析为具体主题
export function resolveTheme(mode: ThemeMode): 'light' | 'dark' {
  if (mode !== 'system') return mode
  return scheme.matches ? 'dark' : 'light'
}

// 把主题写到 <html data-theme> 上，global.css 里的 [data-theme='light'] 覆盖块据此生效
export function applyTheme(mode: ThemeMode) {
  document.documentElement.dataset.theme = resolveTheme(mode)
}

// 强调色写到 <html data-accent>：默认色不设属性，沿用 :root 里的原始色值（避免派生色改动默认外观）
export function applyAccent(accent: ThemeAccent) {
  const canonical = resolveAccent(accent)
  const root = document.documentElement
  if (canonical === DEFAULT_THEME_ACCENT) delete root.dataset.accent
  else root.dataset.accent = canonical
}

export function computeAmbianceVars(intensity: number): Record<string, string> {
  const value = Math.min(100, Math.max(0, Number(intensity) || 0))
  const pct = (factor: number) => `${Number((value * factor).toFixed(2))}%`
  return {
    '--ambiance-card-pct': pct(0.1),
    '--ambiance-sidebar-pct': pct(0.09),
    '--ambiance-bg-pct': pct(0.08),
    '--ambiance-glow-pct': pct(0.45)
  }
}

export interface ApplyThemeOptions {
  // 是否把当前外观写入首屏缓存（预览时不写入，避免下次启动停留在预览状态）
  persistBoot?: boolean
}

export interface ThemeApplication {
  mode: ThemeMode
  resolved: 'light' | 'dark'
  spectrum: SpectrumThemeSettings
}

function clearManagedVars(root: HTMLElement) {
  for (const key of ALL_MANAGED_KEYS) root.style.removeProperty(key)
}

export function buildThemeInlineVars(spectrum: SpectrumThemeSettings, resolved: 'light' | 'dark'): Record<string, string> {
  const appearance = resolveAppearance(spectrum, resolved)
  const vars: Record<string, string> = { ...computeAmbianceVars(appearance.intensity) }
  if (appearance.accent === 'custom') {
    const tokens = deriveAccentTokens(appearance.customColor, resolved)
    vars['--accent-raw'] = tokens.raw
    vars['--accent-bright'] = tokens.bright
    vars['--accent-hover'] = tokens.hover
    vars['--accent-notice'] = tokens.notice
    vars['--accent-muted'] = tokens.muted
    vars['--accent-light-text'] = tokens.lightText
    vars['--accent-light-hover'] = tokens.lightHover
    vars['--accent-light-border'] = tokens.lightBorder
    vars['--accent-on'] = tokens.on
    vars['--accent-raw-playback'] = tokens.playbackRaw
    vars['--accent-bright-playback'] = tokens.playbackBright
    vars['--accent-hover-playback'] = tokens.playbackHover
    vars['--accent-notice-playback'] = tokens.playbackNotice
    vars['--accent-on-playback'] = tokens.playbackOn
  }
  return vars
}

export function applySpectrumTheme(application: ThemeApplication, options: ApplyThemeOptions = {}): void {
  const { mode, resolved, spectrum } = application
  const root = document.documentElement
  const appearance = resolveAppearance(spectrum, resolved)
  root.dataset.theme = resolved
  if (appearance.accent === 'custom') root.dataset.accent = 'custom'
  else if (appearance.accent === DEFAULT_THEME_ACCENT) delete root.dataset.accent
  else root.dataset.accent = appearance.accent
  root.dataset.ambiance = String(appearance.intensity)

  clearManagedVars(root)
  const vars = buildThemeInlineVars(spectrum, resolved)
  for (const [key, value] of Object.entries(vars)) root.style.setProperty(key, value)

  if (options.persistBoot !== false) {
    writeBootCache({
      v: 1,
      mode,
      resolved,
      accent: root.dataset.accent ?? '',
      vars,
      spectrum
    })
  }
}

export function writeBootCache(cache: ThemeBootCache): void {
  try { localStorage.setItem(THEME_BOOT_KEY, JSON.stringify(cache)) } catch { /* 隐私模式或配额满时忽略 */ }
}

export function readBootCache(): ThemeBootCache | null {
  try {
    const raw = localStorage.getItem(THEME_BOOT_KEY)
    if (!raw) return null
    return parseStoredBoot(JSON.parse(raw))
  } catch { return null }
}

function parseStoredBoot(raw: unknown): ThemeBootCache | null {
  if (!raw || typeof raw !== 'object') return null
  const source = raw as Partial<ThemeBootCache>
  if (source.v !== 1) return null
  if (source.mode !== 'light' && source.mode !== 'dark' && source.mode !== 'system') return null
  const spectrum = resolveSpectrumSettings(source.spectrum, source.spectrum ? undefined : 'lime')
  const resolved = source.mode === 'system'
    ? (source.resolved === 'light' ? 'light' : 'dark')
    : source.mode
  const vars: Record<string, string> = {}
  if (source.vars && typeof source.vars === 'object') {
    for (const [key, value] of Object.entries(source.vars)) {
      if (ALL_MANAGED_KEYS.includes(key as typeof ALL_MANAGED_KEYS[number]) && typeof value === 'string') vars[key] = value
    }
  }
  return {
    v: 1,
    mode: source.mode,
    resolved,
    accent: typeof source.accent === 'string' ? source.accent : '',
    vars,
    spectrum
  }
}

// 启动时把缓存中的明暗/颜色/内联变量立刻写回 DOM（index.html 首屏脚本负责同样逻辑）
export function restoreBootCache(): ThemeBootCache | null {
  const cached = readBootCache()
  if (!cached) return null
  const root = document.documentElement
  // system 模式以当前系统亮暗为准
  const resolved = cached.mode === 'system' ? resolveTheme('system') : cached.mode
  root.dataset.theme = resolved
  if (cached.accent === 'custom' || cached.accent) root.dataset.accent = cached.accent
  else delete root.dataset.accent
  for (const [key, value] of Object.entries(cached.vars)) root.style.setProperty(key, value)
  return { ...cached, resolved }
}

// 跟随系统模式下监听系统亮暗切换并实时应用；返回取消监听函数
export function watchSystemTheme(mode: ThemeMode, onChange?: () => void): () => void {
  const handler = () => {
    if (mode === 'system') applyTheme(mode)
    onChange?.()
  }
  scheme.addEventListener('change', handler)
  return () => scheme.removeEventListener('change', handler)
}

export function prefersReducedMotion(): boolean {
  try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches } catch { return false }
}

// 有视频正在播放时不做全屏圆形转场，避免合成开销影响播放
export function isVideoPlaying(): boolean {
  try {
    return Array.from(document.querySelectorAll('video')).some((video) => !video.paused && !video.ended && video.readyState >= 2)
  } catch { return false }
}

export interface ViewTransitionLike { finished: Promise<void>; skipTransition?: () => void }
interface ViewTransitionDocument {
  startViewTransition?: (callback: () => void | Promise<void>) => ViewTransitionLike
}

let activeTransition: ViewTransitionLike | null = null

export interface ThemeTransitionOptions {
  origin?: { x: number; y: number }
  reducedMotion?: boolean
  playing?: boolean
}

// 点击位置圆形 View Transition：支持减少动效、视频播放降级与快速连续切换（进行中的转场直接跳过）
export function runThemeTransition(update: () => void, options: ThemeTransitionOptions = {}): ViewTransitionLike | null {
  const doc = document as unknown as ViewTransitionDocument
  const reduced = options.reducedMotion ?? prefersReducedMotion()
  const playing = options.playing ?? isVideoPlaying()
  if (!doc.startViewTransition || reduced || playing || activeTransition) {
    if (activeTransition) {
      try { activeTransition.skipTransition?.() } catch { /* 转场已结束 */ }
      activeTransition = null
    }
    update()
    return null
  }
  const root = document.documentElement
  const width = window.innerWidth || 1
  const height = window.innerHeight || 1
  const x = Math.min(width, Math.max(0, options.origin?.x ?? width / 2))
  const y = Math.min(height, Math.max(0, options.origin?.y ?? height / 2))
  const radius = Math.hypot(Math.max(x, width - x), Math.max(y, height - y)) * 1.08
  root.style.setProperty('--vt-x', `${Math.round(x)}px`)
  root.style.setProperty('--vt-y', `${Math.round(y)}px`)
  root.style.setProperty('--vt-r', `${Math.ceil(radius)}px`)
  try {
    const transition = doc.startViewTransition(() => { update() })
    activeTransition = transition
    void transition.finished.finally(() => { if (activeTransition === transition) activeTransition = null }).catch(() => undefined)
    return transition
  } catch {
    update()
    return null
  }
}

export { normalizeHex }
