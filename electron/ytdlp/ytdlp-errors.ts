// yt-dlp 失败原因归类（纯函数）：把原始 stderr 转成面向用户的中文提示。
// 关键约束：verbose=false（生产/打包模式）时，输出绝不能带原始 stderr、`ERROR:` 片段或 issue 链接；
// 原始 stderr 由调用方写入应用日志（logger.error/warn('ytdlp', ...)）供开发排查。
// 该模块不依赖 electron 运行时，便于直接单测。

export type YtdlpFailureCategory =
  | 'login'
  | 'cookies'
  | 'ffmpeg'
  | 'outdated'
  | 'unavailable'
  | 'rate-limit'
  | 'forbidden'
  | 'network'
  | 'unknown'

export type YtdlpFailureContext = 'download' | 'probe'

export interface YtdlpFailureInput {
  code?: number | null
  // 进程 stderr 的尾部文本（yt-dlp 的错误行通常出现在末尾）
  stderrTail?: string
  // true（开发模式，调用方传 !app.isPackaged）时在友好文案后附加原始细节
  verbose?: boolean
  context?: YtdlpFailureContext
}

const MESSAGES: Record<YtdlpFailureCategory, string> = {
  login: 'YouTube 要求登录验证：请在设置页选择已登录 YouTube 的浏览器（Cookies）后重试',
  cookies: '读取浏览器 Cookies 失败：请在设置页重新选择已登录的浏览器（如 Firefox），或关闭 Cookies 后重试',
  ffmpeg: '缺少 ffmpeg 或音视频合并失败：请在「设置 → 视频站点解析（yt-dlp）」安装或重新检测 ffmpeg 后重试',
  outdated: '解析失败，可能是 yt-dlp 版本过旧：请在「设置 → 视频站点解析（yt-dlp）」点「检查更新（-U）」后重试',
  unavailable: '视频不可用（可能已被删除、设为私密或地区受限）',
  'rate-limit': '请求过于频繁（站点限流）：请稍后重试',
  forbidden: '站点拒绝访问（403）：可能是 yt-dlp 版本过旧或需要 Cookies，请先更新 yt-dlp 并在设置页配置 Cookies 后重试',
  network: '网络连接失败，请检查网络或代理设置后重试',
  unknown: '下载失败，请稍后重试'
}

// 启动 yt-dlp 进程本身失败（ENOENT/EACCES 等）：与下载过程中的退出码错误区分
export const YTDLP_SPAWN_FAILURE_MESSAGE = '无法启动 yt-dlp，请在设置页重新检测或重新安装 yt-dlp'

const LOGIN_RE = /sign in to confirm|confirm you(?:\u2019|')?re not a bot/i
// 严格匹配「Cookies 读取/解密失败」上下文（浏览器锁定、DPAPI 加密、找不到 cookies 库等）
const COOKIE_STRICT_RE = /could not (?:find|copy|open|load|read|decrypt|get).{0,40}cookies|cookies.{0,40}(?:not found|could not|failed|decrypt|error)|failed to decrypt|dpapi|keyring|cannot decrypt|cookie (?:db|database)|cookies-from-browser.{0,20}(?:unsupported|not supported|invalid)/i
const FFMPEG_RE = /ffmpeg|ffprobe|you have requested merging|merging of multiple formats/i
// 站点解析失败（多数是 yt-dlp 版本过旧，站点改版后旧版本提取器失效）
const OUTDATED_RE = /no video formats found|unsupported url|unable to extract|requested format is not available|no suitable extractor|not a valid url|failed to extract|no extractor|unsupported site/i
const UNAVAILABLE_RE = /video unavailable|private video|has been removed|was removed|has been deleted|been deleted|removed by|account.{0,20}(?:terminated|suspended)|terminated|copyright|not available in your (?:country|region)|blocked (?:it|this video)? ?in your country|geo.?restrict|http error 404|404:? not found|members.?only|available to this channel.{0,10}s members|premieres in|this live event will begin/i
const RATE_LIMIT_RE = /http error 429|too many requests|\b429\b/i
const FORBIDDEN_RE = /http error 403|403:? forbidden|\bforbidden\b/i
const NETWORK_RE = /unable to download (?:webpage|json metadata|api page|video data|manifest)|connection (?:refused|reset|aborted|closed|error)|econnreset|econnrefused|etimedout|enotfound|timed out|timeout|getaddrinfo|network is unreachable|name or service not known|temporary failure in name resolution|failed to resolve|no route to host|\bssl\b|\btls\b|handshake|proxy|remote end closed|http error 5\d\d|internal server error|bad gateway|service unavailable/i

export function classifyYtdlpFailure(stderrTail: string): YtdlpFailureCategory {
  const text = (stderrTail || '').toLowerCase()
  if (!text.trim()) return 'unknown'
  // 顺序敏感：登录风控的提示里也会出现 cookies / 站点名，必须先判登录
  if (LOGIN_RE.test(text)) return 'login'
  if (COOKIE_STRICT_RE.test(text)) return 'cookies'
  if (FFMPEG_RE.test(text)) return 'ffmpeg'
  if (OUTDATED_RE.test(text)) return 'outdated'
  if (UNAVAILABLE_RE.test(text)) return 'unavailable'
  if (RATE_LIMIT_RE.test(text)) return 'rate-limit'
  if (FORBIDDEN_RE.test(text)) return 'forbidden'
  if (NETWORK_RE.test(text)) return 'network'
  // 兜底：错误里泛泛提到 cookies（如 --cookies-from-browser 相关）时仍归到 Cookies 排查
  if (/cookies|dpapi/i.test(text)) return 'cookies'
  return 'unknown'
}

export function ytdlpFailureMessageFor(category: YtdlpFailureCategory, context: YtdlpFailureContext = 'download'): string {
  if (category === 'unknown' && context === 'probe') return '视频解析失败，请稍后重试'
  return MESSAGES[category]
}

export function describeYtdlpFailure(input: YtdlpFailureInput = {}): string {
  const context = input.context || 'download'
  const raw = input.stderrTail || ''
  const base = ytdlpFailureMessageFor(classifyYtdlpFailure(raw), context)
  if (!input.verbose) return base
  const detail = verboseDetail(input.code, raw)
  return detail ? `${base}（${detail}）` : base
}

export function describeYtdlpSpawnFailure(verbose?: boolean, detail?: string): string {
  if (!verbose) return YTDLP_SPAWN_FAILURE_MESSAGE
  const tail = detail ? lastLine(detail) : ''
  return tail ? `${YTDLP_SPAWN_FAILURE_MESSAGE}（${tail}）` : YTDLP_SPAWN_FAILURE_MESSAGE
}

// 开发模式附加的原始细节：退出码 + stderr 最后一行（截断，避免把完整堆栈糊到界面上）
function verboseDetail(code: number | null | undefined, raw: string): string {
  const tail = lastLine(raw)
  const codeLabel = typeof code === 'number' && Number.isFinite(code) ? `yt-dlp 退出码 ${code}` : ''
  if (tail && codeLabel) return `${codeLabel}：${tail}`
  if (tail) return `yt-dlp 原始输出：${tail}`
  return codeLabel
}

function lastLine(raw: string): string {
  const lines = raw
    .replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g'), '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const line = lines.pop() || ''
  return line.length > 240 ? `${line.slice(0, 240)}…` : line
}
