// HLS 清单重写的纯逻辑：把清单里的绝对/根相对子资源引用改写为本地代理地址，
// 让分片/密钥/初始化段也经流服务回源——直连 CDN 会被 CORS 拦截（表现正是「清单加载成功、
// 时长能显示，但画面不出来」），而本地回源还能回填嗅探到的 Referer/UA/Cookie。

// 纯相对引用（无 scheme、不以 / 开头）保持原样：播放器相对解析天然落在
// /p/<token>/<id>/ 前缀下，服务端按注册目录拼回上游，无需改写
const ABSOLUTE_RE = /^(?:https?:\/\/|\/\/|\/)/i

export function isRelativeReference(reference: string): boolean {
  return !ABSOLUTE_RE.test(reference.trim())
}

// 引用 → 绝对上游 URL：处理 https?://（原样）、//host（补 https）、/root 与 ../ 及纯相对（URL 规范解析）
export function resolveReference(reference: string, manifestUrl: string): string | null {
  try {
    const value = reference.trim()
    if (!value) return null
    if (/^https?:\/\//i.test(value)) return value
    if (/^\/\//i.test(value)) return new URL(`https:${value}`).toString()
    return new URL(value, manifestUrl).toString()
  } catch { return null }
}

// 完整上游 URL ↔ base64url（/pu 路由把完整地址内嵌进路径；base64url 无点号与斜杠，路径安全）
export function encodeUpstreamUrl(url: string): string {
  return Buffer.from(url, 'utf8').toString('base64url')
}

// 解码失败或非 http(s) 一律 null（调用方按 404 处理，不允许借代理路由回源任意 scheme）
export function decodeUpstreamUrl(encoded: string): string | null {
  try {
    const decoded = Buffer.from(encoded, 'base64url').toString('utf8')
    return /^https?:\/\//i.test(decoded) ? decoded : null
  } catch { return null }
}

// 逐行重写清单：
// - # 注释行只改 URI="..." 属性（EXT-X-MAP / EXT-X-KEY / EXT-X-MEDIA / I-FRAME-STREAM-INF / SESSION-KEY）；
// - 纯相对行保持原样；
// - 其余行（变体/分片引用）绝对化后交给 localize 决定本地地址。
export function rewriteHlsManifest(text: string, localize: (reference: string) => string): string {
  return text.split('\n').map((line) => {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) return line.replace(/URI="([^"]*)"/g, (_match, uri: string) => `URI="${localize(uri)}"`)
    if (isRelativeReference(trimmed)) return line
    return localize(trimmed)
  }).join('\n')
}
