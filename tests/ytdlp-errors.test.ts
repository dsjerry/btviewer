import { describe, expect, it } from 'vitest'
import { classifyYtdlpFailure, describeYtdlpFailure, describeYtdlpSpawnFailure, YTDLP_SPAWN_FAILURE_MESSAGE, ytdlpFailureMessageFor } from '../electron/ytdlp/ytdlp-errors'

// 用户实际遇到的原始报错：本机 yt-dlp 2026.10.21 太旧（xhamster 改版，2026.12.12 才修好）
const XHAMSTER_STDERR = 'ERROR: [XHamster] xhw03o5: No video formats found!; please report this issue on https://github.com/yt-dlp/yt-dlp/issues?q= , filling out the appropriate issue template. Confirm you are on the latest version using yt-dlp -U\n'

// 生产模式（verbose=false）绝不能出现的原始内容
const LEAK_PATTERNS = ['ERROR:', 'No video formats found', 'github.com', 'yt-dlp 退出码', '--', 'Traceback']

function expectNoRawLeak(message: string) {
  for (const pattern of LEAK_PATTERNS) expect(message).not.toContain(pattern)
}

describe('describeYtdlpFailure（生产模式：verbose=false）', () => {
  it('maps the xhamster “No video formats found” stderr to the outdated-yt-dlp hint', () => {
    const message = describeYtdlpFailure({ code: 1, stderrTail: XHAMSTER_STDERR, verbose: false, context: 'download' })
    expect(message).toContain('yt-dlp 版本过旧')
    expect(message).toContain('检查更新（-U）')
    expectNoRawLeak(message)
  })

  it('classifies real world error lines into user-facing categories without leaking stderr', () => {
    const cases: Array<{ stderr: string; expected: string; forbidden?: string[] }> = [
      // 版本过旧 / 站点解析失败
      { stderr: 'ERROR: [XHamster] xhw03o5: No video formats found!', expected: 'yt-dlp 版本过旧' },
      { stderr: 'ERROR: Unsupported URL: https://example.com/foo', expected: 'yt-dlp 版本过旧' },
      { stderr: 'ERROR: Unable to extract uploader id', expected: 'yt-dlp 版本过旧' },
      { stderr: 'ERROR: [youtube] abc: Requested format is not available. Use --list-formats', expected: 'yt-dlp 版本过旧' },
      // 视频不可用（不能把 “Requested format is not available” 误判进来）
      { stderr: 'ERROR: [youtube] abc: Video unavailable', expected: '视频不可用' },
      { stderr: 'ERROR: [youtube] abc: Private video. Sign in if you have been granted access', expected: '视频不可用' },
      { stderr: 'ERROR: [youtube] abc: This video has been removed by the uploader', expected: '视频不可用' },
      { stderr: 'ERROR: [youtube] abc: This account has been terminated', expected: '视频不可用' },
      { stderr: 'ERROR: [youtube] abc: This video is no longer available due to a copyright claim', expected: '视频不可用' },
      { stderr: 'ERROR: unable to download video data: HTTP Error 404: Not Found', expected: '视频不可用' },
      { stderr: 'ERROR: [youtube] abc: Video unavailable. This video is not available in your country', expected: '视频不可用' },
      // 登录/风控
      { stderr: 'ERROR: [youtube] abc: Sign in to confirm you’re not a bot. Use --cookies-from-browser or --cookies', expected: '要求登录验证' },
      // Cookies 读取失败
      { stderr: 'ERROR: could not find chrome cookies database in "/Users/x/Library/Application Support/Google/Chrome"', expected: 'Cookies 失败' },
      { stderr: 'ERROR: Failed to decrypt with DPAPI. See https://github.com/yt-dlp/yt-dlp/issues/10927', expected: 'Cookies 失败', forbidden: ['github.com'] },
      { stderr: 'ERROR: [Errno 13] Permission denied: cookies.sqlite', expected: 'Cookies 失败' },
      // 网络问题
      { stderr: 'ERROR: Unable to download webpage: <urlopen error [Errno -3] Temporary failure in name resolution>', expected: '网络连接失败', forbidden: ['<urlopen', 'Errno'] },
      { stderr: 'ERROR: Unable to download webpage: [Errno 8] nodename nor servname provided', expected: '网络连接失败' },
      { stderr: 'ERROR: The read operation timed out', expected: '网络连接失败' },
      { stderr: 'ERROR: [Errno 101] Network is unreachable', expected: '网络连接失败' },
      { stderr: 'ERROR: unable to download video data: HTTP Error 502: Bad Gateway', expected: '网络连接失败' },
      // ffmpeg 合并/流处理
      { stderr: 'ERROR: ffmpeg not found. Please install or provide the path using --ffmpeg-location', expected: 'ffmpeg', forbidden: ['--ffmpeg-location'] },
      { stderr: 'ERROR: You have requested merging of multiple formats but ffmpeg is not installed', expected: 'ffmpeg' },
      // 限流 / 拒绝访问
      { stderr: 'ERROR: unable to download video data: HTTP Error 429: Too Many Requests', expected: '限流' },
      { stderr: 'ERROR: unable to download video data: HTTP Error 403: Forbidden', expected: '403' }
    ]
    for (const item of cases) {
      const message = describeYtdlpFailure({ code: 1, stderrTail: item.stderr, verbose: false })
      expect(message, item.stderr).toContain(item.expected)
      expectNoRawLeak(message)
      for (const forbidden of item.forbidden || []) expect(message).not.toContain(forbidden)
    }
  })

  it('falls back to a friendly message for unknown stderr', () => {
    const stderr = 'ERROR: something weird happened at /Users/x/secret/path\nTraceback (most recent call last):'
    const download = describeYtdlpFailure({ code: 2, stderrTail: stderr, verbose: false, context: 'download' })
    expect(download).toBe('下载失败，请稍后重试')
    expectNoRawLeak(download)
    const probe = describeYtdlpFailure({ code: null, stderrTail: stderr, verbose: false, context: 'probe' })
    expect(probe).toBe('视频解析失败，请稍后重试')
    expectNoRawLeak(probe)
  })

  it('handles empty stderr and missing exit code without leaking or throwing', () => {
    for (const stderrTail of ['', '   \n  ', undefined]) {
      const message = describeYtdlpFailure({ code: null, stderrTail, verbose: false })
      expect(message).toBe('下载失败，请稍后重试')
      expectNoRawLeak(message)
    }
    const probe = describeYtdlpFailure({ code: null, stderrTail: '', verbose: false, context: 'probe' })
    expect(probe).toBe('视频解析失败，请稍后重试')
    const noDetail = describeYtdlpFailure()
    expect(noDetail).toBe('下载失败，请稍后重试')
  })
})

describe('describeYtdlpFailure（开发模式：verbose=true）', () => {
  it('appends the exit code and raw tail line for debugging', () => {
    const message = describeYtdlpFailure({ code: 1, stderrTail: XHAMSTER_STDERR, verbose: true, context: 'download' })
    expect(message).toContain('yt-dlp 版本过旧')
    expect(message).toContain('（yt-dlp 退出码 1：')
    expect(message).toContain('No video formats found')
  })

  it('uses only the last non-empty stderr line and truncates long details', () => {
    const stderr = 'WARNING: something\nERROR: Unsupported URL: https://example.com/foo\n\n'
    const message = describeYtdlpFailure({ code: 1, stderrTail: stderr, verbose: true })
    expect(message).toContain('ERROR: Unsupported URL: https://example.com/foo')
    expect(message).not.toContain('WARNING')

    const long = `ERROR: ${'x'.repeat(400)}`
    const truncated = describeYtdlpFailure({ code: 1, stderrTail: long, verbose: true })
    expect(truncated.length).toBeLessThan(400)
    expect(truncated).toContain('…')
  })

  it('omits the raw detail when stderr is empty', () => {
    const withCode = describeYtdlpFailure({ code: 1, stderrTail: '', verbose: true })
    expect(withCode).toBe('下载失败，请稍后重试（yt-dlp 退出码 1）')
    const withoutCode = describeYtdlpFailure({ code: null, stderrTail: '', verbose: true })
    expect(withoutCode).toBe('下载失败，请稍后重试')
  })

  it('labels a raw tail without exit code explicitly', () => {
    const message = describeYtdlpFailure({ code: null, stderrTail: 'ERROR: Unable to extract uploader id', verbose: true, context: 'probe' })
    expect(message).toContain('yt-dlp 版本过旧')
    expect(message).toContain('（yt-dlp 原始输出：ERROR: Unable to extract uploader id）')
  })
})

describe('describeYtdlpSpawnFailure', () => {
  it('returns a friendly install hint in production and keeps the raw error in dev', () => {
    expect(describeYtdlpSpawnFailure(false, 'spawn /x/yt-dlp ENOENT')).toBe(YTDLP_SPAWN_FAILURE_MESSAGE)
    expect(describeYtdlpSpawnFailure()).toBe(YTDLP_SPAWN_FAILURE_MESSAGE)
    expect(describeYtdlpSpawnFailure(false)).not.toContain('ENOENT')

    const dev = describeYtdlpSpawnFailure(true, 'spawn /x/yt-dlp ENOENT')
    expect(dev).toContain(YTDLP_SPAWN_FAILURE_MESSAGE)
    expect(dev).toContain('ENOENT')
    expect(describeYtdlpSpawnFailure(true, '')).toBe(YTDLP_SPAWN_FAILURE_MESSAGE)
  })
})

describe('classifyYtdlpFailure', () => {
  it('keeps the classification order sensitive to login and format errors', () => {
    expect(classifyYtdlpFailure('ERROR: [youtube] x: Sign in to confirm you’re not a bot. Use --cookies-from-browser')).toBe('login')
    expect(classifyYtdlpFailure('ERROR: Requested format is not available')).toBe('outdated')
    expect(classifyYtdlpFailure('ERROR: [youtube] x: Video unavailable')).toBe('unavailable')
    expect(classifyYtdlpFailure('ERROR: could not find firefox cookies database')).toBe('cookies')
    expect(classifyYtdlpFailure('ERROR: something about cookies')).toBe('cookies')
    expect(classifyYtdlpFailure('')).toBe('unknown')
  })

  it('exposes per-category messages with probe-specific fallback', () => {
    expect(ytdlpFailureMessageFor('unknown', 'probe')).toBe('视频解析失败，请稍后重试')
    expect(ytdlpFailureMessageFor('unknown', 'download')).toBe('下载失败，请稍后重试')
    expect(ytdlpFailureMessageFor('cookies', 'probe')).toContain('Cookies')
  })
})
