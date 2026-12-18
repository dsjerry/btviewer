// 轻量更新检查（C7）：读 GitHub Releases API 的最新版本，与本地版本比较。
// 纯函数：网络请求在 main/updater，解析与比较在这里，便于单测。
export interface ReleaseAsset {
  name: string
  url: string
  size: number
  // GitHub API 新字段 digest（sha256:<hex>）；旧 Release 可能没有
  sha256?: string
}

export interface ReleaseInfo {
  version: string
  url: string
  publishedAt: string
  notes: string
  assets: ReleaseAsset[]
}

export interface UpdateCheckResult extends ReleaseInfo {
  current: string
  hasUpdate: boolean
}

export type UpdateDelivery = 'electron-updater' | 'mac-replace' | 'releases-page'

export const RELEASES_URL = 'https://github.com/dsjerry/btviewer/releases/latest'

export function releasePageUrl(version: string): string {
  const tag = String(version || '').trim().replace(/^v/i, '')
  return tag ? `https://github.com/dsjerry/btviewer/releases/tag/v${tag}` : RELEASES_URL
}

// 'v1.2.3' / '1.2.3-beta.1' → [1,2,3]；预发布后缀不参与比较（视为同版本，避免把 beta 当成更新）
export function normalizeVersion(value: string): number[] {
  const cleaned = String(value || '').trim().replace(/^v/i, '').split(/[-+]/)[0]
  const parts = cleaned.split('.').map((part) => {
    const num = Number(part.replace(/[^\d]/g, ''))
    return Number.isFinite(num) && num > 0 ? num : 0
  })
  while (parts.length < 3) parts.push(0)
  return parts.slice(0, 3)
}

export function isNewerVersion(latest: string, current: string): boolean {
  const a = normalizeVersion(latest)
  const b = normalizeVersion(current)
  for (let i = 0; i < 3; i++) {
    if (a[i] > b[i]) return true
    if (a[i] < b[i]) return false
  }
  return false
}

// 更新通道：打包版默认走 electron-updater；macOS 未使用 Developer ID 签名时
// Squirrel.Mac 会拒绝安装，改走自下载 zip 解压替换；开发态 / Linux deb 只提示去 Releases。
export function resolveUpdateMode(options: { isPackaged: boolean; platform: string; appImage?: string; macDeveloperIdSigned?: boolean }): UpdateDelivery {
  if (!options.isPackaged) return 'releases-page'
  if (options.platform === 'darwin') return options.macDeveloperIdSigned ? 'electron-updater' : 'mac-replace'
  if (options.platform === 'linux' && !options.appImage) return 'releases-page'
  return 'electron-updater'
}

// GitHub /releases/latest 的响应；缺 tag_name 视为不可用（例如仓库还没有 Release）
export function parseLatestRelease(json: string): ReleaseInfo | null {
  let parsed: { tag_name?: unknown; name?: unknown; html_url?: unknown; published_at?: unknown; body?: unknown; assets?: unknown }
  try { parsed = JSON.parse(json) as typeof parsed } catch { return null }
  const tag = typeof parsed.tag_name === 'string' ? parsed.tag_name.trim() : ''
  if (!tag) return null
  const assets: ReleaseAsset[] = []
  if (Array.isArray(parsed.assets)) {
    for (const item of parsed.assets) {
      if (!item || typeof item !== 'object') continue
      const record = item as Record<string, unknown>
      const name = typeof record.name === 'string' ? record.name.trim() : ''
      const url = typeof record.browser_download_url === 'string' ? record.browser_download_url : ''
      if (!name || !url) continue
      const size = typeof record.size === 'number' && Number.isFinite(record.size) && record.size > 0 ? record.size : 0
      const digest = typeof record.digest === 'string' && /^sha256:[a-f0-9]{64}$/i.test(record.digest.trim()) ? record.digest.trim().slice(7).toLowerCase() : undefined
      assets.push({ name, url, size, ...(digest ? { sha256: digest } : {}) })
    }
  }
  return {
    version: tag.replace(/^v/i, ''),
    url: typeof parsed.html_url === 'string' ? parsed.html_url : '',
    publishedAt: typeof parsed.published_at === 'string' ? parsed.published_at : '',
    notes: typeof parsed.body === 'string' ? parsed.body.trim().slice(0, 600) : '',
    assets
  }
}

// 从 Release 资源里找当前 macOS 架构的安装包；找不到精确架构时回退 universal
export function pickMacReleaseAsset(assets: ReleaseAsset[], arch: string, ext: 'zip' | 'dmg'): ReleaseAsset | null {
  const normalizedArch = arch === 'x64' ? 'x64' : arch === 'arm64' ? 'arm64' : arch
  const exact = `-mac-${normalizedArch}.${ext}`.toLowerCase()
  const universal = `-mac-universal.${ext}`.toLowerCase()
  return assets.find((asset) => asset.name.toLowerCase().endsWith(exact))
    || assets.find((asset) => asset.name.toLowerCase().endsWith(universal))
    || null
}

// electron-updater 的 releaseNotes 可能来自 Atom feed（HTML）或 [{ version, note }]；
// 设置页只需要一行可读摘要，去掉标签与实体并截断。parseLatestRelease 的 body 是纯文本，不需要它。
export function cleanReleaseNotes(value: unknown): string {
  let raw = ''
  if (typeof value === 'string') raw = value
  else if (Array.isArray(value)) {
    raw = value.map((entry) => {
      if (typeof entry === 'string') return entry
      if (entry && typeof entry === 'object' && typeof (entry as { note?: unknown }).note === 'string') return (entry as { note: string }).note
      return ''
    }).filter(Boolean).join('\n')
  }
  const text = raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n')
  return text.slice(0, 600)
}
