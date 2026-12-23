// Spectrum 主题色彩核心：纯函数、零依赖，渲染层与单测共用。
// 以 OKLCH 做感知均匀的明暗/彩度衍生，并在生成强调色族时保证文字与填充对比度。

export type Rgb = [number, number, number]

export interface Oklch {
  l: number
  c: number
  h: number
}

export interface AccentTokens {
  // 当前主题下的原始强调色（亮色模式用作填充色；暗色模式已抬亮到可读对比度）
  raw: string
  bright: string
  hover: string
  notice: string
  muted: string
  lightText: string
  lightHover: string
  lightBorder: string
  on: string
  // 播放器固定暗底：始终使用暗色可读版本
  playbackRaw: string
  playbackBright: string
  playbackHover: string
  playbackNotice: string
  playbackMuted: string
  playbackOn: string
}

export const DEFAULT_ACCENT_HEX = '#d8f36a'
export const LIGHT_PAGE_BG = '#f2f2ea'
export const LIGHT_CARD_BG = '#fbfbf4'
export const DARK_PAGE_BG = '#11110f'
export const DARK_CARD_BG = '#1a1b16'

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

export function parseHex(value: unknown): Rgb | null {
  if (typeof value !== 'string') return null
  const text = value.trim().replace(/^#/, '')
  if (!/^[0-9a-fA-F]{3}$/.test(text) && !/^[0-9a-fA-F]{6}$/.test(text)) return null
  const full = text.length === 3 ? text.split('').map((char) => char + char).join('') : text
  return [parseInt(full.slice(0, 2), 16), parseInt(full.slice(2, 4), 16), parseInt(full.slice(4, 6), 16)]
}

export function rgbToHex(rgb: Rgb): string {
  const hex = rgb.map((channel) => clamp(Math.round(channel), 0, 255).toString(16).padStart(2, '0')).join('')
  return `#${hex}`
}

export function normalizeHex(value: unknown): string | null {
  const rgb = parseHex(value)
  return rgb ? rgbToHex(rgb) : null
}

const channelToLinear = (value: number) => {
  const c = clamp(value, 0, 255) / 255
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

const linearToChannel = (value: number) => {
  const c = clamp(value, 0, 1)
  return 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055)
}

export function rgbToOklch(rgb: Rgb): Oklch {
  const r = channelToLinear(rgb[0])
  const g = channelToLinear(rgb[1])
  const b = channelToLinear(rgb[2])
  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b
  const l_ = Math.cbrt(l)
  const m_ = Math.cbrt(m)
  const s_ = Math.cbrt(s)
  const L = 0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_
  const a = 1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_
  const bb = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_
  const c = Math.sqrt(a * a + bb * bb)
  const h = ((Math.atan2(bb, a) * 180) / Math.PI + 360) % 360
  return { l: L, c, h }
}

export function oklchToRgb(color: Oklch): Rgb {
  const rad = (color.h * Math.PI) / 180
  const a = color.c * Math.cos(rad)
  const b = color.c * Math.sin(rad)
  const l_ = color.l + 0.3963377774 * a + 0.2158037573 * b
  const m_ = color.l - 0.1055613458 * a - 0.0638541728 * b
  const s_ = color.l - 0.0894841775 * a - 1.2914855480 * b
  const l = l_ ** 3
  const m = m_ ** 3
  const s = s_ ** 3
  const r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s
  const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s
  const bb = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
  return [clamp(linearToChannel(r), 0, 255), clamp(linearToChannel(g), 0, 255), clamp(linearToChannel(bb), 0, 255)]
}

export function hexToOklch(hex: string): Oklch {
  return rgbToOklch(parseHex(hex) ?? parseHex(DEFAULT_ACCENT_HEX)!)
}

export function oklchToHex(color: Oklch): string {
  return rgbToHex(oklchToRgb(color))
}

export function mixRgb(a: Rgb, b: Rgb, weightA: number): Rgb {
  const t = clamp(weightA, 0, 1)
  return [a[0] * t + b[0] * (1 - t), a[1] * t + b[1] * (1 - t), a[2] * t + b[2] * (1 - t)]
}

export function mixHex(a: string, b: string, weightA: number): string {
  const rgbA = parseHex(a) ?? parseHex(DEFAULT_ACCENT_HEX)!
  const rgbB = parseHex(b) ?? parseHex(DEFAULT_ACCENT_HEX)!
  return rgbToHex(mixRgb(rgbA, rgbB, weightA))
}

export function relativeLuminance(input: string | Rgb): number {
  const rgb = typeof input === 'string' ? parseHex(input) ?? [0, 0, 0] : input
  const [r, g, b] = [channelToLinear(rgb[0]), channelToLinear(rgb[1]), channelToLinear(rgb[2])]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function contrastRatio(a: string | Rgb, b: string | Rgb): number {
  const first = relativeLuminance(a)
  const second = relativeLuminance(b)
  const hi = Math.max(first, second)
  const lo = Math.min(first, second)
  return (hi + 0.05) / (lo + 0.05)
}

// 在保持色相的前提下沿感知亮度寻找满足对比度、且离原色最近的版本
function accessibleOklch(base: Oklch, meets: (hex: string) => boolean): string {
  const initial = oklchToHex(base)
  if (meets(initial)) return initial
  let best: string | null = null
  let bestDistance = Infinity
  for (let step = 0; step <= 200; step += 1) {
    const offset = step * 0.005
    for (const l of [base.l - offset, base.l + offset]) {
      if (l < 0.02 || l > 0.99) continue
      const candidate = oklchToHex({ ...base, l })
      if (!meets(candidate)) continue
      if (offset < bestDistance) { bestDistance = offset; best = candidate }
    }
    if (best) break
  }
  if (best) return best
  // 极端情况：使用黑/白里对比度更高者
  const black = '#000000'
  const white = '#ffffff'
  const fallback = meets(black) ? black : white
  return fallback
}

// 为填充色选择可读的前景（优先深色品牌墨色，其次近白），保证 ≥ 4.5:1
function readableOn(fill: string): string {
  const dark = '#11110f'
  const light = '#ffffff'
  const darkRatio = contrastRatio(fill, dark)
  const lightRatio = contrastRatio(fill, light)
  return darkRatio >= lightRatio ? dark : light
}

function lightAccentText(base: Oklch, rawFill: string): string {
  const softTint = mixHex(rawFill, LIGHT_PAGE_BG, 0.45)
  const meets = (hex: string) => (
    contrastRatio(hex, LIGHT_CARD_BG) >= 4.5 &&
    contrastRatio(hex, LIGHT_PAGE_BG) >= 4.5 &&
    contrastRatio(hex, softTint) >= 4.0
  )
  return accessibleOklch({ l: Math.min(base.l, 0.62), c: Math.min(base.c, 0.19), h: base.h }, meets)
}

function darkAccent(base: Oklch): string {
  return accessibleOklch({ l: Math.max(base.l, 0.55), c: Math.min(base.c, 0.22), h: base.h }, (hex) => (
    contrastRatio(hex, DARK_CARD_BG) >= 4.5 && contrastRatio(hex, DARK_PAGE_BG) >= 4.5
  ))
}

function rampFrom(raw: string): AccentTokensRamp {
  const base = hexToOklch(raw)
  const bright = oklchToHex({ ...base, l: clamp(base.l + 0.11, 0.08, 0.98), c: Math.min(base.c * 0.9, 0.2) })
  const hover = oklchToHex({ ...base, l: clamp(base.l + 0.06, 0.08, 0.98), c: Math.min(base.c * 1.03, 0.22) })
  const notice = oklchToHex({ ...base, l: clamp(base.l + 0.04, 0.08, 0.98), h: (base.h + 12) % 360 })
  const muted = oklchToHex({ l: clamp(base.l + 0.12, 0.2, 0.94), c: Math.max(0.02, base.c * 0.62), h: base.h })
  return { bright, hover, notice, muted }
}

interface AccentTokensRamp { bright: string; hover: string; notice: string; muted: string }

export function deriveAccentTokens(hex: string, mode: 'light' | 'dark'): AccentTokens {
  const normalized = normalizeHex(hex) ?? DEFAULT_ACCENT_HEX
  const base = hexToOklch(normalized)
  // 暗色原始色抬亮到可读；亮色保留原色作为填充，保证填充上的前景字对比度
  const playbackRaw = darkAccent(base)
  const darkRamp = rampFrom(playbackRaw)
  const lightRaw = normalized
  const lightRamp = rampFrom(lightRaw)
  const lightText = lightAccentText(base, lightRaw)
  const lightOklch = hexToOklch(lightText)
  const lightHover = accessibleOklch({ ...lightOklch, l: lightOklch.l - 0.06 }, (candidate) => (
    contrastRatio(candidate, LIGHT_CARD_BG) >= 5.0 && contrastRatio(candidate, LIGHT_PAGE_BG) >= 5.0
  ))
  const lightBorder = accessibleOklch({ l: Math.min(base.l, 0.66), c: Math.min(base.c, 0.16), h: base.h }, (candidate) => (
    contrastRatio(candidate, LIGHT_PAGE_BG) >= 3.0 && contrastRatio(candidate, LIGHT_CARD_BG) >= 3.0
  ))
  const raw = mode === 'dark' ? playbackRaw : lightRaw
  const ramp = mode === 'dark' ? darkRamp : lightRamp
  const on = readableOn(raw)
  const playbackOn = readableOn(playbackRaw)
  return {
    raw,
    bright: ramp.bright,
    hover: ramp.hover,
    notice: ramp.notice,
    muted: ramp.muted,
    lightText,
    lightHover,
    lightBorder,
    on,
    playbackRaw,
    playbackBright: darkRamp.bright,
    playbackHover: darkRamp.hover,
    playbackNotice: darkRamp.notice,
    playbackMuted: darkRamp.muted,
    playbackOn
  }
}

// 把十六进制转成供取色浮层绑定的 OKLCH 滑杆值
export function hexToOklchSliders(hex: string): { l: number; c: number; h: number } {
  const value = hexToOklch(hex)
  return { l: Math.round(clamp(value.l, 0, 1) * 100), c: Math.round(clamp(value.c, 0, 0.37) * 1000) / 10, h: Math.round(value.h) }
}

export function oklchSlidersToHex(lPercent: number, cTenths: number, h: number): string {
  return oklchToHex({ l: clamp(lPercent / 100, 0.03, 0.98), c: clamp(cTenths / 10, 0, 0.37), h: ((h % 360) + 360) % 360 })
}

// 从像素数组提取代表色：按 OKLCH 聚类打分（偏好有彩度、非纯黑/纯白的主体色）
export function extractPaletteFromPixels(pixels: Uint8ClampedArray | number[], width: number, height: number, maxColors = 5): string[] {
  const total = Math.min(Math.floor(pixels.length / 4), width * height)
  if (total <= 0 || maxColors <= 0) return []
  const buckets = new Map<string, { count: number; r: number; g: number; b: number; chroma: number; l: number }>()
  const stride = Math.max(1, Math.floor(Math.sqrt(total / 4096)))
  let sampled = 0
  let greyCount = 0
  const greyBuckets = new Map<string, { count: number; r: number; g: number; b: number }>()
  for (let index = 0; index < total; index += stride) {
    const offset = index * 4
    const alpha = pixels[offset + 3] ?? 255
    if (alpha < 128) continue
    const r = pixels[offset]
    const g = pixels[offset + 1]
    const b = pixels[offset + 2]
    const color = rgbToOklch([r, g, b])
    sampled += 1
    if (color.l < 0.16 || color.l > 0.95) continue
    if (color.c < 0.035) {
      greyCount += 1
      const key = `${Math.round(color.l * 8)}`
      const bucket = greyBuckets.get(key)
      if (bucket) { bucket.count += 1; bucket.r += r; bucket.g += g; bucket.b += b }
      else greyBuckets.set(key, { count: 1, r, g, b })
      continue
    }
    const key = `${Math.floor(color.h / 20)}:${Math.floor(color.l * 5)}:${Math.floor(color.c * 10)}`
    const bucket = buckets.get(key)
    if (bucket) { bucket.count += 1; bucket.r += r; bucket.g += g; bucket.b += b; bucket.chroma += color.c; bucket.l += color.l }
    else buckets.set(key, { count: 1, r, g, b, chroma: color.c, l: color.l })
  }
  if (!sampled) return []
  const candidates = Array.from(buckets.values()).map((bucket) => {
    const rgb: Rgb = [bucket.r / bucket.count, bucket.g / bucket.count, bucket.b / bucket.count]
    const oklch = rgbToOklch(rgb)
    // 主体面积 + 彩度加权；纯暗/纯亮降低权重
    const lightnessWeight = 1 - Math.min(1, Math.abs(oklch.l - 0.62) * 1.4)
    const score = bucket.count * (0.35 + Math.min(oklch.c, 0.24) * 4.5) * (0.55 + lightnessWeight * 0.45)
    return { hex: rgbToHex(rgb), rgb, score, oklch }
  }).sort((a, b) => b.score - a.score)
  const result: string[] = []
  for (const candidate of candidates) {
    if (result.length >= maxColors) break
    const tooClose = result.some((hex) => {
      const other = hexToOklch(hex)
      const dh = Math.abs((((other.h - candidate.oklch.h) % 360) + 540) % 360 - 180)
      return Math.abs(other.l - candidate.oklch.l) < 0.1 && dh < 18
    })
    if (tooClose) continue
    result.push(candidate.hex)
  }
  if (result.length < maxColors && greyCount > sampled * 0.35) {
    const grey = Array.from(greyBuckets.values()).sort((a, b) => b.count - a.count)[0]
    if (grey) {
      const hex = rgbToHex([grey.r / grey.count, grey.g / grey.count, grey.b / grey.count])
      if (!result.includes(hex)) result.push(hex)
    }
  }
  return result.slice(0, maxColors)
}
