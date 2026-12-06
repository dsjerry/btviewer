// 在线字幕错误码：主进程只回传稳定的代码，渲染层按当前界面语言翻译成具体文案。
// 这样 401/429 之类的原始状态码不会漏到界面上，也便于中英文两份文案保持一致。
export const SUBTITLE_ERROR = {
  noKey: 'SUBTITLE_NO_KEY',
  invalidKey: 'SUBTITLE_INVALID_KEY',
  forbidden: 'SUBTITLE_FORBIDDEN',
  quota: 'SUBTITLE_QUOTA',
  network: 'SUBTITLE_NETWORK',
  server: 'SUBTITLE_SERVER',
  badRequest: 'SUBTITLE_BAD_REQUEST',
  unsupported: 'SUBTITLE_UNSUPPORTED_FORMAT',
  notFound: 'SUBTITLE_NOT_FOUND',
  downloadFailed: 'SUBTITLE_DOWNLOAD_FAILED',
  unknown: 'SUBTITLE_UNKNOWN'
} as const

export type SubtitleErrorCode = typeof SUBTITLE_ERROR[keyof typeof SUBTITLE_ERROR]

const CODES = new Set<string>(Object.values(SUBTITLE_ERROR))

export function isSubtitleErrorCode(value: unknown): value is SubtitleErrorCode {
  return typeof value === 'string' && CODES.has(value)
}
