import { spawn, type ChildProcessWithoutNullStreams } from 'child_process'
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, rmSync, statSync } from 'fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import { app, net, shell } from 'electron'
import { join, basename, dirname, relative, resolve } from 'path'
import { createHash, randomBytes } from 'crypto'
import { XMLParser } from 'fast-xml-parser'
import { logger } from '../infra/logger'
import { resolveFfmpeg, runCapture } from '../infra/binaries'
import { defaultDownloadDir, rewriteTaskFilePaths } from '../infra/download-dir'
import { writeJsonAtomic } from '../stores/storage'
import { clearDetectCache, detectBinary, detectJsRuntime, isHlsUrl, jsRuntimeArg, parseProgressLine, probeVideoSite, spawnYtdlpDownload, videoFormat, type VideoProbe } from '../ytdlp/ytdlp-engine'
import { classifyYtdlpFailure, describeYtdlpFailure, describeYtdlpSpawnFailure, ytdlpFailureMessageFor } from '../ytdlp/ytdlp-errors'
import { DEFAULT_READ_WINDOW, PRIORITIZE_TAIL, ariaSize, prioritizePieceOption, tailPriorityBytes } from './stream-priority'
import { compatCommand, parseFfmpegProgress, parseMediaInfo, parseProbeJson, planCompatPlayback, probeCommand, type CompatMode, type MediaStreams } from '../stream/media-transcode'
import { parseStereoFromProbe, probeStereoFromContainer } from '../stream/stereo-detect'
import { mediaInfoFromFfmpegText, parseMediaInfoJson } from '../stream/media-info'
import type { StereoMode } from '../../src/services/stereo3d'
import { parseByteRange } from '../stream/http-range'
import { encodeUpstreamUrl, isRelativeReference, resolveReference, rewriteHlsManifest } from '../stream/hls-manifest'
import { buildBtTrackers, splitTrackers } from './tracker-merge'
import { decideMetadataPhase } from './metadata-wait'
import { redownloadFailureStatus, redownloadTransitionStatus } from './redownload'
import { countPieces, isRangeDownloaded, pieceLengthFromBitfield, probeRanges, readyRangeWindow, RANGE_CHECK_WINDOW_BYTES } from './piece-availability'
import { companionSubtitleIndexes, mergePlaybackSelection, mergeSelectFileIndexes } from './file-selection'
import { filterMetadataPlaceholders, isMetadataPlaceholder, resolveTaskName, displayNameFromMagnet } from './torrent-display'
import { buildRangeResponse, getMime, isAttachableSubtitle, isWithinRoot, parseStreamRoute, tokenMatches, type StreamRoute } from '../stream/stream-server'
import { computeProgress, computeTimeRemaining, isFinished as isFinishedBytes, mapAriaState, mergePolledStatus, nextRetryAttempt, sameAriaStatus, selectFileIndexes } from './aria-status'
import { extractEmbeddedCover } from '../stream/cover-art'
import { ensureSprite } from '../stream/sprite-service'
import type { ChildProcess } from 'child_process'
import type { CompatProgressEvent, GlobalStat, MediaInfo, PreparePlaybackResult, ProxyTarget, SpriteMeta, StreamReadyInfo, TaskProtocol, TorrentFileInfo, TorrentStatus } from '../../src/types'
import { LOCAL_MEDIA_HASH } from '../../src/types'

// 渲染层用 fetch 探测数据就绪（跨源），需要放行这些预检头；真正的内容访问仍由 token 把关
const CORS_PREFLIGHT = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS', 'access-control-allow-headers': 'range' }
const VIDEO_EXTENSIONS = ['.mp4', '.mkv', '.avi', '.mov', '.webm', '.flv', '.wmv', '.m4v', '.ts', '.rmvb']
const AUDIO_EXTENSIONS = ['.mp3', '.flac', '.wav', '.aac', '.ogg', '.m4a', '.wma']
const SUBTITLE_EXTENSIONS = ['.srt', '.ass', '.ssa', '.vtt', '.sub']
// Chromium 原生只渲染 VTT：vtt 直接可用，srt 可本地无损转换；ass/ssa/sub 需要特效渲染库，暂不支持
const RPC_VERSION = 'aria2'
// 内置公共 tracker 快照（来源 ngosang/trackerslist best，2026-09），裸磁力链只能靠 DHT 找节点，
// 部分网络会屏蔽 DHT 而 tracker 可用，注入后可大幅提高解析成功率；ARIA2_TRACKERS 可整体覆盖
const DEFAULT_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.demonii.com:1337/announce',
  'udp://tracker.openbittorrent.com:6969/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://tracker.qu.ax:6969/announce',
  'udp://tracker.dler.org:6969/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.tiny-vps.com:6969/announce',
  'udp://tracker.bittor.pw:1337/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://tracker.therarbg.to:6969/announce',
  'udp://tracker.publictracker.xyz:6969/announce',
  'http://tracker.opentrackr.org:1337/announce',
  'http://tracker2.dler.org:80/announce',
  'http://tracker.qu.ax:6969/announce',
  'https://tracker.bt4g.com:443/announce',
  'https://tracker.zhuqiy.com:443/announce'
]

type RpcResponse<T> = { result?: T; error?: { code: number; message: string } }
type AriaFile = { index: string; path: string; length: string; completedLength: string; selected: string }
type AriaStatus = { gid: string; status: string; bitfield?: string; totalLength: string; completedLength: string; downloadSpeed: string; uploadSpeed: string; uploadLength?: string; connections: string; dir: string; errorMessage?: string; errorCode?: string; seeder?: string; bittorrent?: { infoHash?: string; info?: { name?: string }; announceList?: string[][] }; info?: string; followedBy?: string[]; belongsTo?: string; files?: AriaFile[] }
type TaskSource = { source: string; done: boolean; type: TaskProtocol; name?: string; client?: string; noCookies?: boolean; filePath?: string; addedAt?: number; selectFile?: string }
// aria2 轮询 keys：快速轮询去掉体积大的 files/bittorrent，每 5 秒（以及新 gid）补一次完整字段
const ARIA_FULL_KEYS = ['gid', 'status', 'bitfield', 'totalLength', 'completedLength', 'downloadSpeed', 'uploadSpeed', 'uploadLength', 'connections', 'dir', 'errorMessage', 'errorCode', 'seeder', 'info', 'followedBy', 'belongsTo', 'bittorrent', 'files']
const ARIA_FAST_KEYS = ARIA_FULL_KEYS.filter((key) => key !== 'files' && key !== 'bittorrent')
type RedownloadSnapshot = { task: TaskSource; status: AriaStatus; name?: string }
type AriaPeer = { peerId: string; ip: string; port: string; bitfield: string; amChoking: string; peerChoking: string; downloadSpeed: string; uploadSpeed: string; seeder: string }

// 带 cookies 时使用的 YouTube 客户端：web_embedded 可给到 4K（vp9/av01），对部分视频不可用时
// yt-dlp 会自动回退到列表里的 web_safari（最高 1080p 的 HLS 单文件）。默认客户端在登录会话下只返回 360p
const DEFAULT_COOKIE_CLIENT = 'web_embedded,web_safari'

// URL 以这些扩展名结尾时按直链处理，不再交给 yt-dlp 探测（网页类 URL 才走视频站点解析）
const DIRECT_MEDIA_EXTENSIONS = [...VIDEO_EXTENSIONS, ...AUDIO_EXTENSIONS, '.zip', '.rar', '.7z', '.gz', '.iso', '.exe', '.apk', '.dmg', '.pdf', '.epub', '.txt', '.xml', '.json']

// 回源注册表条目：url 是注册时的完整清单/直链 URL（保留签名 query）；base 是清单所在目录
// （子请求按它拼接回上游）；filename 是清单在本地代理地址里的相对名（判断子请求是否清单本身）；
// host 用于 Cookie 回填的主机比对（只把 Cookie 带回签名域，不外泄给第三方 CDN）
interface ProxyTargetEntry { url: string; base: string; filename: string; host: string; referer?: string; userAgent?: string; cookie?: string }

export type InputKind = 'magnet' | 'torrent' | 'metalink' | 'hls' | 'http' | 'ftp' | 'web' | 'unknown'
// 输入分流：决定任务走 BT、直链、HLS 或视频站点解析（web = http(s) 但非明显直链，需 yt-dlp 探测）
export function classifyInput(input: string): InputKind {
  const value = input.trim()
  if (!value) return 'unknown'
  if (/^magnet:\?/i.test(value)) return 'magnet'
  const path = value.toLowerCase().split(/[?#]/)[0]
  if (path.endsWith('.torrent')) return 'torrent'
  if (path.endsWith('.metalink') || path.endsWith('.meta4')) return 'metalink'
  if (/^https?:\/\//i.test(value) && isHlsUrl(value)) return 'hls'
  if (/^https?:\/\//i.test(value)) return DIRECT_MEDIA_EXTENSIONS.some((ext) => path.endsWith(ext)) ? 'http' : 'web'
  if (/^ftp:\/\//i.test(value)) return 'ftp'
  return 'unknown'
}

// 非 BT 任务的稳定 key：sha1(source)。aria2 重启后 gid 会变，sha1 保证恢复后任务身份不变
function stableKey(source: string) { return createHash('sha1').update(source.trim()).digest('hex') }

// 直链任务展示名：URL 路径最后一段（解码后），取不到时用整个 URL
function directName(url: string) {
  try { const last = new URL(url).pathname.split('/').filter(Boolean).pop(); return last ? decodeURIComponent(last) : url } catch { return url }
}

// 与 yt-dlp 的 Windows 文件名清理近似：替换非法字符与首尾点空格；最终路径以 after_move:filepath 为准
function sanitizeFilename(name: string, ext?: string) {
  const clean = name.replace(/[\\/:*?"<>|\p{Cc}]/gu, '_').replace(/[. ]+$/, '').trim() || 'video'
  return ext ? `${clean}.${ext}` : clean
}

// Metalink XML → 文件条目（名称 + 镜像 URL 列表）；name 是 <file> 的属性，<url> 带属性时取 #text
function parseMetalink(xml: string): Array<{ name: string; urls: string[] }> {
  let parsed: { metalink?: { file?: unknown }; file?: unknown }
  try { parsed = new XMLParser({ ignoreAttributes: false }).parse(xml) } catch { throw new Error('无效的 metalink 文件') }
  const container = (parsed.metalink || parsed) as { file?: unknown }
  const rawFiles = Array.isArray(container.file) ? container.file : container.file ? [container.file] : []
  return rawFiles.map((file: { '@_name'?: unknown; name?: unknown; url?: unknown }) => ({
    name: typeof file['@_name'] === 'string' ? file['@_name'] : typeof file.name === 'string' ? file.name : '',
    urls: (Array.isArray(file.url) ? file.url : file.url ? [file.url] : []).map((url: unknown) => typeof url === 'string' ? url : typeof (url as { '#text'?: unknown })?.['#text'] === 'string' ? String((url as { '#text': unknown })['#text']) : '').filter(Boolean)
  }))
}

function getFileType(filename: string): TorrentFileInfo['type'] { const ext = filename.toLowerCase().slice(filename.lastIndexOf('.')); if (VIDEO_EXTENSIONS.includes(ext)) return 'video'; if (AUDIO_EXTENSIONS.includes(ext)) return 'audio'; if (SUBTITLE_EXTENSIONS.includes(ext)) return 'subtitle'; return 'other' }
function getErrorMessage(error: unknown) { return error instanceof Error ? error.message : String(error) }
// 兼容已有调用方（main.ts 的 shell:open-path）：判定逻辑集中在 stream-server
const isUnderRoot = isWithinRoot
function toNumber(value: string | undefined) { return Number(value || 0) || 0 }
// base32（BEP 9 允许的 32 位 btih）→ 40 位十六进制：先归一化，任务 key / 去重 / 磁力构造才能一致
function base32ToHex(value: string): string {
  const clean = (value || '').trim().replace(/=+$/, '').toUpperCase()
  if (!clean || !/^[A-Z2-7]+$/.test(clean)) return ''
  let buffer = 0
  let bits = 0
  let hex = ''
  for (const char of clean) {
    const index = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(char)
    if (index < 0) return ''
    buffer = (buffer << 5) | index
    bits += 5
    while (bits >= 8) {
      bits -= 8
      hex += ((buffer >> bits) & 0xff).toString(16).padStart(2, '0')
      buffer &= (1 << bits) - 1
    }
  }
  return hex.length === 40 ? hex : ''
}

function infoHashFromMagnet(value: string) {
  const match = value.match(/[?&]xt=urn:btih:([a-z2-7]{32}|[a-f\d]{40})(?:&|$)/i)
  if (!match) return ''
  const raw = match[1]
  return /^[a-f\d]{40}$/i.test(raw) ? raw.toLowerCase() : base32ToHex(raw)
}

function isV2OnlyMagnet(value: string) {
  return /[?&]xt=urn:btmh:/i.test(value) && !infoHashFromMagnet(value)
}
// SRT 转 WebVTT 逻辑在 src/services/subtitle.ts（渲染层本地字幕复用同一实现）
import { srtToVtt } from '../../src/services/subtitle'
// 由 infoHash 构造可分享的磁力链接（含名称与 tracker）；hash 尚未就绪（仍是 gid）时返回空串。
// v1：40 位 hex 或 32 位 base32 用 btih；v2：64 位 hex 用 btmh（带 sha2-256 multihash 前缀 1220）
function buildMagnetURI(hash: string, name: string, trackers: string[] = []) {
  const value = (hash || '').trim()
  let xt: string
  if (/^[a-f\d]{40}$/i.test(value)) xt = `xt=urn:btih:${value.toLowerCase()}`
  else if (/^[a-z2-7]{32}$/i.test(value)) xt = `xt=urn:btih:${value}`
  else if (/^[a-f\d]{64}$/i.test(value)) xt = `xt=urn:btmh:1220${value.toLowerCase()}`
  else return ''
  const params = [xt]
  if (name) params.push(`dn=${encodeURIComponent(name)}`)
  for (const tracker of trackers) params.push(`tr=${encodeURIComponent(tracker)}`)
  return `magnet:?${params.join('&')}`
}
// aria2 二进制按「平台/架构」分目录：resources/aria2/<platform>-<arch>/aria2c[.exe]
// 同一份包里可能有多个架构（universal 或未拆分），所以先按 process.arch 精确命中，再退回旧布局。
const ARIA2_PLATFORM = process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux'
const ARIA2_ARCH = process.arch === 'arm64' ? 'arm64' : 'x64'
function aria2ResourceRoot() {
  return app.isPackaged ? join(process.resourcesPath, 'aria2') : join(app.getAppPath(), 'resources', 'aria2')
}
// 打包/开发时若只放了一份与当前架构一致的二进制（如 CI 单架构构建），也能直接跑
export function resolveAria2Binary(root: string, platform = ARIA2_PLATFORM, arch = ARIA2_ARCH): string | null {
  const name = platform === 'win' ? 'aria2c' : 'aria2c'
  const candidates = [
    join(root, `${platform}-${arch}`, platform === 'win' ? `${name}.exe` : name),
    // 兼容本次改造前的布局（也是 Linux 版的兜底位置）
    join(root, platform === 'win' ? `${name}.exe` : name)
  ]
  return candidates.find((path) => existsSync(path)) || null
}
function executablePath() {
  const bundled = resolveAria2Binary(aria2ResourceRoot())
  return process.env.ARIA2C_PATH || bundled || 'aria2c'
}
function trackerList(override = '') {
  // 优先级：设置页自定义 > ARIA2_TRACKERS 环境变量 > 内置快照
  const custom = splitTrackers(override || process.env.ARIA2_TRACKERS || '')
  return (custom.length ? custom : DEFAULT_TRACKERS).join(',')
}
// 新任务的 bt-tracker：任务自带（磁力里的 &tr=、.torrent 的 announce）优先，再并入配置里的公共 tracker
function resolveBtTrackers(source: string, isTorrentFile: boolean, override = '') {
  const extra = splitTrackers(trackerList(override))
  const own = isTorrentFile ? [] : buildBtTrackers(source.startsWith('magnet:?') ? source : undefined, [])
  return [...own, ...extra.filter((item) => !own.some((mine) => mine.toLowerCase() === item.toLowerCase()))].join(',')
}

// aria2 的 RPC 不返回 infoHash，.torrent 文件在本地解析 info 字典并计算 sha1
function torrentInfoHash(filePath: string): string {
  let buf: Buffer
  try { buf = readFileSync(filePath) } catch { throw new Error('无法读取 torrent 文件') }
  const marker = Buffer.from('4:info')
  const idx = buf.indexOf(marker)
  if (idx < 0) throw new Error('无效的 torrent 文件')
  const start = idx + marker.length
  const end = bencodeEnd(buf, start)
  if (end <= start || end > buf.length) throw new Error('无效的 torrent 文件')
  return createHash('sha1').update(buf.subarray(start, end)).digest('hex')
}

// 返回 bencode 值从 start 开始的结束位置（不含）
function bencodeEnd(buf: Buffer, start: number): number {
  const c = buf[start]
  if (c === undefined) throw new Error('bad bencode')
  if (c === 0x69) { const e = buf.indexOf(0x65, start); if (e < 0) throw new Error('bad bencode'); return e + 1 }
  if (c === 0x6c || c === 0x64) {
    let pos = start + 1
    while (buf[pos] !== 0x65) {
      pos = bencodeEnd(buf, pos)
      if (c === 0x64) pos = bencodeEnd(buf, pos) // 字典：跳过键后还需跳过值
    }
    return pos + 1
  }
  const colon = buf.indexOf(0x3a, start)
  if (colon < 0) throw new Error('bad bencode')
  const len = Number(buf.subarray(start, colon).toString('ascii'))
  if (!Number.isFinite(len) || len < 0 || colon + 1 + len > buf.length) throw new Error('bad bencode')
  return colon + 1 + len
}

class TorrentEngine {
  private process: ChildProcessWithoutNullStreams | null = null
  private rpcUrl = ''
  private secret = randomBytes(16).toString('hex')
  private server: Server | null = null
  private serverPort = 0
  private statuses = new Map<string, AriaStatus>()
  private gidHashes = new Map<string, string>()
  private metadataGids = new Set<string>()
  private callbacks = new Map<string, (status: TorrentStatus) => void>()
  private timer: NodeJS.Timeout | null = null
  private dataDir = ''
  private startPromise: Promise<number> | null = null
  private streamToken = randomBytes(16).toString('hex')
  // 本地媒体注册表：/local/<id> → 绝对路径（仅收录通过文件对话框选中、经 getLocalMediaUrl 登记的文件）；
  // id 由路径 sha1 派生，重复注册幂等；仍走 token 鉴权与 Range，越权面与 /stream 一致
  private localMedia = new Map<string, string>()
  // 远端流回源注册表：/p/<token>/<id>/… → 嗅探到的远端媒体 URL + 捕获的 Referer/UA/Cookie；
  // 播放器经本地服务取流，回填嗅探头（CDN 校验 Referer/UA 的站直连会 403），同时保持同源（画布不污染）
  private proxyTargets = new Map<string, ProxyTargetEntry>()
  private destroying = false
  private spawning: Promise<void> | null = null
  private refreshing = false
  // 任务由“下载中”转为“已完成”时的回调（下载完成桌面通知用）
  private completeListener: ((infoHash: string, name: string) => void) | null = null
  // 全局状态广播：跨会话恢复的任务没有 per-task callback，靠它保证状态实时推送
  private globalListener: ((status: TorrentStatus) => void) | null = null
  // 全局统计广播（C2）：侧边栏速度与托盘提示
  private globalStatListener: ((stat: GlobalStat) => void) | null = null
  private downloadDirOverride = ''
  private trackerOverride = ''
  private maxConcurrent = 0
  private speedLimit = ''
  // aria2 RPC 无响应计数（refreshStatuses 每秒一次，连续 10 次触发强制重启）
  private rpcFailCount = 0
  // 直链下载每服务器连接数（设置页可调，上限 16）
  private httpSplit = 8
  // yt-dlp 可执行文件路径（设置页指定；空则从 PATH 查找）
  private ytdlpPath = ''
  // 代理地址（http/socks）：仅直链与视频站点使用，BT/DHT 不走代理
  private proxy = ''
  // yt-dlp 的 cookies 来源浏览器（用户登录 YouTube 的浏览器；空则不带 cookies）
  private cookiesBrowser = ''
  // 任务持久化：key -> 任务来源。BT 用 infoHash，直链/视频任务用 sha1(source)；type 缺省 bt
  private taskSources = new Map<string, TaskSource>()
  // 重新下载的失败回滚快照：重下失败时恢复 done / filePath / 原文件列表（见 redownload / failVideoDownload）
  private redownloadRollbacks = new Map<string, RedownloadSnapshot>()
  // 直链/视频任务的展示名（URL 文件名、视频标题）；BT 任务名来自 metadata
  private taskNames = new Map<string, string>()
  // yt-dlp 下载进程：任务 key -> 进程
  private videoProcs = new Map<string, ChildProcess>()
  private tasksFile = () => join(app.getPath('userData'), 'tasks.json')
  // ── 网络与做种（A3/A5）：除限速/并发数外，这些是 aria2 的命令行选项，改动需要重启引擎生效
  private listenPort = ''            // BT 监听端口（空 = aria2 默认 6881-6999）
  private enableDht = true
  private enablePex = true
  private enableLpd = true
  private btEncryption: 'auto' | 'require' = 'auto'
  private seedMode: 'off' | 'ratio' | 'time' = 'off'
  private seedRatio = 1
  private seedMinutes = 60
  private streamPriority = true      // 边下边播：为新 BT 任务预置 head/tail 分片优先
  private autoRetry = true           // 失败自动重试
  private maxRetries = 3
  // 网络类设置改动后，需重启 aria2 才能生效（设置页据此提示）
  private engineRestartRequired = false
  // 队列位置：aria2 只在 tellWaiting 的顺序里体现排队位次，这里每秒快照一次供 UI 展示/调整
  private queuePositions = new Map<string, number>()
  // 每个任务的自动重试次数（成功完成后清零）
  private retryCounts = new Map<string, number>()
  private retryTimers = new Map<string, NodeJS.Timeout>()
  // 状态轮询节拍：每 5 拍拉一次完整字段（files/bittorrent）与 stopped 列表
  private pollTick = 0
  // 启动/恢复时强制校验已下载数据（设置页开关，默认关闭）
  private verifyOnStart = false
  // 按需 check-integrity：重试/重下/恢复时无 control 文件才带上
  private pendingIntegrity = new Set<string>()
  // 重试/重下后待恢复的 BT 选择与自动继续（磁力需等元数据/文件列表到手再下发）
  private pendingBtRestore = new Map<string, { selectFile?: string; autoStart: boolean }>()
  private pendingRestoreRunning = new Set<string>()
  // 任务级串行队列：preparePlayback / downloadTorrent / resume 不再互相踩竞态
  private taskLocks = new Map<string, Promise<void>>()
  // magnetURI / tracker 缓存（每秒 toTorrentStatus 不再重复 split 与拼接）
  private trackerCsv = ''
  private magnetCache = new Map<string, string>()
  // 「全部暂停」时被本次暂停的任务，便于「恢复全部」只恢复这些，不误启动用户自己暂停的任务
  private pauseAllHashes = new Set<string>()
  // ── 兼容播放（B1）：ffmpeg 转封装/转码会话（内置播放器解不了的编码用它兜底）
  private compatProcs = new Map<string, ChildProcess>()
  private compatFiles = new Map<string, { path: string; complete: boolean; mode: CompatMode; infoHash: string }>()
  private compatListener: ((payload: CompatProgressEvent) => void) | null = null

  // 设置页写入的持久化配置：未启动时仅记录（spawn 时生效），已启动则热应用到 aria2
  configure(options: {
    downloadDir?: string; trackers?: string; maxConcurrentDownloads?: number; speedLimit?: string; httpSplit?: number
    ytdlpPath?: string; proxy?: string; ytdlpBrowser?: string
    listenPort?: string; enableDht?: boolean; enablePex?: boolean; enableLpd?: boolean; btEncryption?: 'auto' | 'require'
    seedMode?: 'off' | 'ratio' | 'time'; seedRatio?: number; seedMinutes?: number
    streamPriority?: boolean; verifyOnStart?: boolean; autoRetry?: boolean; maxRetries?: number
  }) {
    if (options.downloadDir !== undefined) {
      // 空串 = 恢复默认目录（系统「下载」目录下的 BTViewer）
      const dir = options.downloadDir.trim()
      const target = dir || defaultDownloadDir()
      this.downloadDirOverride = dir
      // 运行时目录跟着换：yt-dlp 视频任务走 this.dataDir，aria2 任务走全局 dir
      this.dataDir = target
      mkdirSync(target, { recursive: true })
      if (this.serverPort) void this.rpc('changeGlobalOption', [{ dir: target }]).catch((e) => logger.error('configure', 'dir failed: ' + getErrorMessage(e)))
    }
    if (options.trackers !== undefined) {
      this.trackerOverride = options.trackers
      // tracker 列表变了：清掉缓存，下一次 toTorrentStatus 重新拼接 magnetURI
      this.trackerCsv = ''
      this.magnetCache.clear()
    }
    if (options.maxConcurrentDownloads && options.maxConcurrentDownloads > 0) {
      this.maxConcurrent = options.maxConcurrentDownloads
      if (this.serverPort) void this.rpc('changeGlobalOption', [{ 'max-concurrent-downloads': String(this.maxConcurrent) }]).catch((e) => logger.error('configure', 'max-concurrent failed: ' + getErrorMessage(e)))
    }
    // 限速全局生效（含正在下载的任务）：'0' 表示不限速
    if (options.speedLimit !== undefined) {
      this.speedLimit = options.speedLimit
      if (this.serverPort) void this.rpc('changeGlobalOption', [{ 'max-overall-download-limit': options.speedLimit }]).catch((e) => logger.error('configure', 'speed-limit failed: ' + getErrorMessage(e)))
    }
    // 直链分片数（每服务器连接数上限 16）；热应用对后续任务生效
    if (options.httpSplit && options.httpSplit > 0) {
      this.httpSplit = Math.min(16, Math.floor(options.httpSplit))
      if (this.serverPort) void this.rpc('changeGlobalOption', [{ split: String(this.httpSplit), 'max-connection-per-server': String(this.httpSplit) }]).catch((e) => logger.error('configure', 'http-split failed: ' + getErrorMessage(e)))
    }
    if (options.ytdlpPath !== undefined && options.ytdlpPath !== this.ytdlpPath) {
      this.ytdlpPath = options.ytdlpPath
      clearDetectCache()
    }
    if (options.proxy !== undefined) this.proxy = options.proxy.trim()
    if (options.ytdlpBrowser !== undefined) this.cookiesBrowser = options.ytdlpBrowser.trim()
    // 以下都是 aria2 的命令行选项：运行中改不了，只能标记「需重启引擎生效」
    const networkBefore = this.networkSignature()
    if (options.listenPort !== undefined) this.listenPort = options.listenPort.trim()
    if (options.enableDht !== undefined) this.enableDht = options.enableDht
    if (options.enablePex !== undefined) this.enablePex = options.enablePex
    if (options.enableLpd !== undefined) this.enableLpd = options.enableLpd
    if (options.btEncryption !== undefined) this.btEncryption = options.btEncryption === 'require' ? 'require' : 'auto'
    if (networkBefore !== this.networkSignature()) this.engineRestartRequired = !!this.process
    // 做种策略是「下载选项」，只影响之后添加的任务（aria2 不允许改已存在的任务选项）
    if (options.seedMode !== undefined) this.seedMode = ['off', 'ratio', 'time'].includes(options.seedMode) ? options.seedMode : 'off'
    if (options.seedRatio !== undefined && Number.isFinite(options.seedRatio)) this.seedRatio = Math.min(100, Math.max(0, options.seedRatio))
    if (options.seedMinutes !== undefined && Number.isFinite(options.seedMinutes)) this.seedMinutes = Math.min(60 * 24 * 30, Math.max(1, Math.floor(options.seedMinutes)))
    if (options.streamPriority !== undefined) this.streamPriority = options.streamPriority
    if (options.verifyOnStart !== undefined) this.verifyOnStart = options.verifyOnStart
    if (options.autoRetry !== undefined) this.autoRetry = options.autoRetry
    if (options.maxRetries !== undefined && Number.isFinite(options.maxRetries)) this.maxRetries = Math.min(10, Math.max(0, Math.floor(options.maxRetries)))
  }

  private networkSignature() { return [this.listenPort, this.enableDht, this.enablePex, this.enableLpd, this.btEncryption].join('|') }

  // 网络类设置改动后（或用户手动触发）重启 aria2 进程；任务由 exit 处理器自动 respawn + 从 tasks.json 恢复
  async restartEngine() {
    if (!this.process) { await this.startServer(); return }
    this.engineRestartRequired = false
    const child = this.process
    child.kill()
    const deadline = Date.now() + 15000
    while (this.process === child && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 200))
    if (this.process === child) throw new Error('下载引擎重启超时')
  }

  // 设置页展示的网络状态：实际端口要问 aria2（默认端口是它自己选的）
  async networkStatus() {
    const base = { listenPort: this.listenPort, enableDht: this.enableDht, enablePex: this.enablePex, enableLpd: this.enableLpd, btEncryption: this.btEncryption, restartRequired: this.engineRestartRequired, running: !!this.process, version: '', actualPort: '' }
    if (!this.process) return base
    try {
      const version = await this.rpc<{ version: string; enabledFeatures: string[] }>('getVersion', [])
      const options = await this.rpc<Record<string, string>>('getGlobalOption', [])
      return { ...base, version: version.version, actualPort: options['listen-port'] || '' }
    } catch { return base }
  }


  // 默认下载目录：~/Downloads/BTViewer（见 infra/download-dir.ts 的说明）
  effectiveDownloadDir() { return this.downloadDirOverride || this.dataDir || defaultDownloadDir() }

  onTorrentComplete(listener: (infoHash: string, name: string) => void) { this.completeListener = listener }

  onStatusBroadcast(listener: (status: TorrentStatus) => void) { this.globalListener = listener }

  onGlobalStat(listener: (stat: GlobalStat) => void) { this.globalStatListener = listener }

  // aria2 的全局统计：整体上下行速率与活动/等待/已停止任务数（每秒随状态刷新一起取）
  async getGlobalStat(): Promise<GlobalStat> {
    const raw = await this.rpc<{ downloadSpeed: string; uploadSpeed: string; numActive: string; numWaiting: string; numStopped: string }>('getGlobalStat', [])
    return { downloadSpeed: toNumber(raw.downloadSpeed), uploadSpeed: toNumber(raw.uploadSpeed), numActive: toNumber(raw.numActive), numWaiting: toNumber(raw.numWaiting), numStopped: toNumber(raw.numStopped) }
  }

  private persistTasks() {
    try { writeJsonAtomic(this.tasksFile(), { tasks: [...this.taskSources].map(([hash, task]) => ({ hash, ...task })) }, 2) } catch (error) { logger.error('tasks', `persist failed: ${getErrorMessage(error)}`) }
  }

  // 任务级串行化：同一任务的任务变更操作（起播准备 / 选择下载 / 重试重下）按提交顺序执行，
  // 避免 preparePlayback 与 downloadTorrent/resume 并发交错把 changeOption 打到 ACTIVE 任务上。
  private serializeTask<T>(hash: string, task: () => Promise<T>): Promise<T> {
    const key = hash.toLowerCase()
    const previous = this.taskLocks.get(key) || Promise.resolve()
    const run = previous.catch(() => undefined).then(task)
    const tail = run.then(() => undefined, () => undefined)
    this.taskLocks.set(key, tail)
    void tail.then(() => { if (this.taskLocks.get(key) === tail) this.taskLocks.delete(key) })
    return run
  }

  // aria2 的 BT control 文件（默认 <dir>/<infohash>.aria2，大小写各家版本不一，一并探测）
  private controlFileExists(dir: string, hash: string): boolean {
    if (!hash) return true
    const root = dir || this.effectiveDownloadDir()
    return existsSync(join(root, `${hash}.aria2`)) || existsSync(join(root, `${hash.toUpperCase()}.aria2`))
  }

  // 按需下发 check-integrity：全局 verifyOnStart、重试/重下、恢复时无 control 文件才开；默认不再全量重哈希
  private shouldCheckIntegrity(hash: string, dir: string): boolean {
    const key = (hash || '').toLowerCase()
    if (key && this.pendingIntegrity.delete(key)) return true
    if (this.verifyOnStart) return true
    return !!this.taskSources.get(key)?.done && !this.controlFileExists(dir, key)
  }

  // 把显式选择（select-file）写进持久化的 TaskSource，供重试/重下/重启后恢复
  private persistSelectFile(hash: string, selection: string) {
    if (!selection) return
    const key = this.taskSources.has(hash) ? hash : this.taskSources.has(hash.toLowerCase()) ? hash.toLowerCase() : ''
    if (!key) return
    const task = this.taskSources.get(key)!
    if (task.selectFile === selection) return
    task.selectFile = selection
    this.persistTasks()
  }

  // 从 aria2 文件列表反推当前选择（全选返回 undefined，表示 aria2 默认全选）
  private selectedIndexesFromFiles(files?: AriaFile[]): string | undefined {
    if (!files?.length) return undefined
    const all = files.map((file) => file.index)
    const selected = files.filter((file) => file.selected !== 'false').map((file) => file.index)
    return selected.length === all.length ? undefined : selected.join(',')
  }

  private trackers(): string[] {
    if (!this.trackerCsv) this.trackerCsv = trackerList(this.trackerOverride)
    return this.trackerCsv.split(',').filter(Boolean)
  }

  // 旧下载目录 → 新目录迁移后，同步修正持久化的文件路径（视频任务的 filePath），
  // 否则恢复任务时 stat 旧路径必然失败，任务会被误判成「文件已丢失」
  migratePersistedPaths(from: string, to: string) {
    try {
      const raw = JSON.parse(readFileSync(this.tasksFile(), 'utf8')) as { tasks?: Array<{ filePath?: string }> }
      if (!rewriteTaskFilePaths(raw.tasks || [], from, to)) return false
      writeJsonAtomic(this.tasksFile(), raw, 2)
      return true
    } catch { return false }
  }

  private restoreTasks() {
    try {
      const raw = JSON.parse(readFileSync(this.tasksFile(), 'utf8')) as { tasks?: Array<{ hash: string; source: string; type?: TaskProtocol; name?: string; client?: string; noCookies?: boolean; filePath?: string; done?: boolean; addedAt?: number; selectFile?: string }> }
      for (const task of raw.tasks || []) {
        if (!task.source || this.taskSources.has(task.hash)) continue
        const type: TaskProtocol = task.type || 'bt'
        this.taskSources.set(task.hash, { source: task.source, done: !!task.done, type, name: task.name, client: task.client, noCookies: task.noCookies, filePath: task.filePath, addedAt: task.addedAt, selectFile: task.selectFile })
        if (task.name) this.taskNames.set(task.hash, task.name)
        logger.info('tasks', `restoring ${task.hash}${task.done ? ' (complete)' : ''}`)
        if (type === 'video') {
          // 视频任务重启后登记为暂停态（避免启动即访问第三方站点）；已完成的任务从磁盘重建文件列表
          let files: Array<{ index: string; path: string; length: string; completedLength: string; selected: string }> = []
          let total = '0'
          let state = 'paused'
          if (task.done && task.filePath) {
            try {
              const size = statSync(task.filePath).size
              files = [{ index: '1', path: task.filePath, length: String(size), completedLength: String(size), selected: 'true' }]
              total = String(size)
              state = 'complete'
            } catch { /* 文件已被移走：保持暂停态，用户可重新下载 */ }
          }
          this.applyStatus(task.hash, { gid: task.hash, status: state, totalLength: total, completedLength: total, downloadSpeed: '0', uploadSpeed: '0', connections: '0', dir: this.dataDir, files })
          continue
        }
        // 恢复前准备：BT 若有持久化选择，等元数据/文件列表到手后按原选择恢复（保持暂停态，不自动继续）；
        // 恢复时缺 control 文件或开启「启动时校验」则按需带上 check-integrity
        if (type === 'bt') {
          const normalized = task.hash.toLowerCase()
          if (task.selectFile) this.pendingBtRestore.set(normalized, { selectFile: task.selectFile, autoStart: false })
          const dir = this.downloadDirOverride || this.dataDir || defaultDownloadDir()
          if (this.verifyOnStart || !this.controlFileExists(dir, normalized)) this.pendingIntegrity.add(normalized)
        }
        // 按持久化的类型直连恢复：web 类直链不再重复走 yt-dlp 探测
        const restore = type === 'bt' ? this.addTask(task.source, undefined, { wait: false }) : this.addDirect([task.source], undefined, { name: task.name })
        void restore.then(() => { if (type === 'bt') void this.applyPendingBtRestore(task.hash) }).catch((error) => {
          logger.error('tasks', `restore failed for ${task.hash}: ${getErrorMessage(error)}`)
          this.taskSources.delete(task.hash)
          this.persistTasks()
        })
      }
    } catch { /* 尚无历史任务文件 */ }
  }

  async startServer() {
    if (this.serverPort) {
      if (!this.process) await this.spawnAria2()
      return this.serverPort
    }
    if (this.startPromise) return this.startPromise
    this.startPromise = this.start()
    try { return await this.startPromise } finally { this.startPromise = null }
  }

  private async start(): Promise<number> {
    this.dataDir = this.downloadDirOverride || defaultDownloadDir()
    mkdirSync(this.dataDir, { recursive: true })
    this.cleanCompatDir()
    this.server = createServer((request, response) => this.handleStream(request, response))
    await new Promise<void>((resolve, reject) => { this.server?.once('error', reject); this.server?.listen(0, '127.0.0.1', () => resolve()) })
    const address = this.server.address()
    if (!address || typeof address === 'string') throw new Error('无法启动本地媒体流服务')
    this.serverPort = address.port
    this.timer = setInterval(() => void this.refreshStatuses(), 1000)
    logger.cleanup()
    await this.spawnAria2()
    void this.restoreTasks()
    return this.serverPort
  }

  // aria2 进程与 HTTP 流服务解耦：进程崩溃后可单独重启，任务状态随旧会话清空
  private spawnAria2(): Promise<void> {
    if (this.process) return Promise.resolve()
    if (this.spawning) return this.spawning
    this.spawning = this.doSpawnAria2().finally(() => { this.spawning = null })
    return this.spawning
  }

  private async doSpawnAria2(): Promise<void> {
    const rpcPort = 20000 + Math.floor(Math.random() * 20000)
    const binary = executablePath()
    const env = { ...process.env }
    delete env.all_proxy
    delete env.ALL_PROXY
    if (process.platform === 'linux' && binary !== 'aria2c') env.LD_LIBRARY_PATH = `${dirname(binary)}${process.env.LD_LIBRARY_PATH ? `:${process.env.LD_LIBRARY_PATH}` : ''}`
    // check-integrity 不再全局常开（每次启动/重启全量重哈希几十 GB 数据）；改为任务级按需下发（见 shouldCheckIntegrity）。
    // bt-load-saved-metadata：磁力解析成功后会把 <infohash>.torrent 存到磁盘，重试/重下/重复添加直接读本地 metadata，
    // 不再重新走 DHT/tracker 抓一次（aria2 默认值为 false）。
    const args = ['--enable-rpc=true', '--rpc-listen-all=false', `--rpc-listen-port=${rpcPort}`, `--rpc-secret=${this.secret}`, `--dir=${this.dataDir}`, '--continue=true', '--allow-overwrite=true', '--bt-enable-hook-after-hash-check=true', '--bt-load-saved-metadata=true', '--file-allocation=none']
    // ── 网络发现与连通性（A3）：固定监听端口便于路由器端口映射；DHT/PEX/LPD 可按网络环境关闭
    if (this.listenPort) args.push(`--listen-port=${this.listenPort}`)
    args.push(`--enable-dht=${this.enableDht}`, `--enable-peer-exchange=${this.enablePex}`, `--bt-enable-lpd=${this.enableLpd}`)
    if (this.btEncryption === 'require') args.push('--bt-require-crypto=true', '--bt-min-crypto-level=arc4')
    // ── 做种策略（A5）：默认下完即停；按分享率或时长做种交给 aria2 自己判定
    args.push(...this.seedArgs())
    // ── 失败重试（A8）：直链/视频站点的 HTTP 重试交给 aria2；BT 侧由引擎看门狗重试
    args.push('--max-tries=' + String(this.autoRetry ? Math.max(1, this.maxRetries) : 1), '--retry-wait=' + String(this.autoRetry ? 5 : 0))
    // 部分网络屏蔽默认 DHT 引导节点，允许通过环境变量指定可达的引导入口
    if (process.env.ARIA2_DHT_ENTRY_POINT) args.push(`--dht-entry-point=${process.env.ARIA2_DHT_ENTRY_POINT}`)
    if (process.env.ARIA2_DHT_ENTRY_POINT6) args.push(`--dht-entry-point6=${process.env.ARIA2_DHT_ENTRY_POINT6}`)
    if (this.maxConcurrent) args.push(`--max-concurrent-downloads=${this.maxConcurrent}`)
    if (this.speedLimit) args.push(`--max-overall-download-limit=${this.speedLimit}`)
    const child = spawn(binary, args, { windowsHide: true, env })
    this.process = child
    let startupError = ''
    let spawnErrorCode: string | undefined
    child.stderr.on('data', (chunk) => { startupError += chunk.toString(); logger.error('aria2', chunk.toString().trim()) })
    child.on('error', (error: NodeJS.ErrnoException) => { spawnErrorCode = error.code; logger.error('aria2', 'process error: ' + getErrorMessage(error)) })
    child.on('exit', () => {
      this.process = null
      this.statuses.clear(); this.gidHashes.clear(); this.metadataGids.clear()
      if (this.destroying) return
      logger.error('aria2', '进程意外退出，正在重启…')
      void this.respawnAria2().then(() => this.restoreTasks())
    })
    this.rpcUrl = `http://127.0.0.1:${rpcPort}/jsonrpc`
    const deadline = Date.now() + 10000
    while (Date.now() < deadline) {
      try { await this.rpc('aria2.getVersion', []); return } catch (error) { if (this.process !== child) throw error; await new Promise((resolve) => setTimeout(resolve, 150)) }
    }
    this.process = null
    try { await this.rpc('aria2.getVersion', []) } catch { throw new Error(spawnErrorCode === 'ENOENT'
      ? `未找到 aria2c（${binary}），请安装 aria2 或配置 ARIA2C_PATH；分平台发布时应放在 resources/aria2/${ARIA2_PLATFORM}-${ARIA2_ARCH}/`
      : `aria2 启动失败：${startupError || 'RPC 服务未响应'}`) }
  }

  private async respawnAria2(attempts = 3) {
    for (let i = 0; i < attempts && !this.destroying; i++) {
      try { await this.spawnAria2(); return } catch (error) { logger.error('aria2', '重启失败：' + getErrorMessage(error)); await new Promise((resolve) => setTimeout(resolve, 5000)) }
    }
  }

  private async rpc<T>(method: string, params: unknown[]): Promise<T> {
    let response: Response
    try {
      response = await fetch(this.rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(5000), body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: method.startsWith(`${RPC_VERSION}.`) ? method : `${RPC_VERSION}.${method}`, params: [`token:${this.secret}`, ...params] }) })
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') throw new Error('aria2 RPC 请求超时', { cause: error })
      throw error
    }
    const body = await response.json() as RpcResponse<T>
    if (body.error) throw new Error(body.error.message)
    if (body.result === undefined) throw new Error('aria2 返回了空响应')
    return body.result
  }

  // 统一任务入口：按输入类型分流到 BT / 直链 / Metalink / HLS / 视频站点
  async addTask(input: string, onStatus?: (status: TorrentStatus) => void, opts: { wait?: boolean; dir?: string; replace?: boolean } = {}): Promise<TorrentStatus> {
    const kind = classifyInput(input)
    if (kind === 'magnet' || kind === 'torrent') return this.addTorrent(input, onStatus, opts)
    if (kind === 'metalink') return this.addMetalinkFile(input, onStatus, opts)
    if (kind === 'http' || kind === 'ftp') return this.addDirect([input.trim()], onStatus, opts)
    if (kind === 'hls') {
      const url = input.trim()
      const probe = await this.probeHls(url)
      const key = stableKey(url)
      const existing = this.taskSources.get(key)
      if (existing && existing.type !== 'video') {
        await this.removeTorrent(key, true).catch(() => undefined)
      }
      return this.addVideo(url, probe, onStatus, opts)
    }
    if (kind === 'web') {
      // 网页类 URL：yt-dlp 可用时先探测视频站点，探测失败（普通网页/网络错误）回退直链下载
      const url = input.trim()
      const probe = await this.probeVideo(url)
      if (probe) {
        // 同一 URL 之前被误回退为直链任务时：移除旧记录（含误下的 HTML 页面），重建为视频任务
        const key = stableKey(url)
        const existing = this.taskSources.get(key)
        if (existing && existing.type !== 'video') {
          logger.info('tasks', `rebuilding ${key.slice(0, 8)} as video task (was ${existing.type})`)
          await this.removeTorrent(key, true).catch(() => undefined)
        }
        return this.addVideo(url, probe, onStatus, opts)
      }
      return this.addDirect([url], onStatus, opts)
    }
    throw new Error('请输入磁力链接、.torrent/.metalink 文件或 http(s)/ftp 下载链接')
  }

  // yt-dlp 查找顺序：设置路径 > 应用内自动安装目录（userData/bin）> 系统 PATH
  private resolveYtdlp(): Promise<string | null> {
    return detectBinary(this.ytdlpPath || undefined, 'yt-dlp', join(app.getPath('userData'), 'bin'))
  }

  // JS 运行时（deno/node/bun）：yt-dlp 解 YouTube n 签名挑战所需，缺失时带 cookies 的会话会失败
  private async resolveJsRuntime(): Promise<string | undefined> {
    return jsRuntimeArg(await detectJsRuntime(join(app.getPath('userData'), 'bin')))
  }

  // 视频站点探测：按降级序列尝试——用户 cookies（web_safari 客户端）→ 无 cookies → 间隔重试 → android 保底
  // 关键：登录会话下必须显式指定 web_safari 客户端，默认客户端会降级到 360p；n 签名挑战需要 JS 运行时
  private async probeVideo(url: string): Promise<VideoProbe | null> {
    const binary = await this.resolveYtdlp()
    if (!binary) return null
    const cookies = this.cookiesBrowser || undefined
    const jsRuntime = await this.resolveJsRuntime()
    const base = { proxy: this.proxy || undefined, jsRuntime }
    // 已知视频站点域名：probe 失败时不回退直链（只会下载到 HTML 页面）
    const isVideoSite = /(?:youtube\.com|youtu\.be|bilibili\.com|b23\.tv)/i.test(url)
    const attempts: Array<{ cookiesBrowser?: string; client?: string; delay: number }> = [
      // 带 cookies 用 web_embedded,web_safari：可拿 4K，web_embedded 不可用时自动回退 web_safari(1080p)
      ...(cookies ? [{ cookiesBrowser: cookies, client: DEFAULT_COOKIE_CLIENT, delay: 0 }] : []),
      // 无 cookies（cookies 会话异常可能是失败源）；匿名默认客户端可拿到完整 DASH（含 1080p）
      { cookiesBrowser: undefined, delay: 5000 },
      // 默认客户端间隔重试：YouTube 的风控/格式受限状态会持续数十秒到几分钟，拉长窗口覆盖它
      // （android 客户端只有 360p，留作最后保底）
      { cookiesBrowser: undefined, delay: 10000 },
      { cookiesBrowser: undefined, delay: 20000 },
      { cookiesBrowser: undefined, delay: 30000 },
      { cookiesBrowser: undefined, client: 'android', delay: 5000 },
      { cookiesBrowser: undefined, client: 'android', delay: 10000 }
    ]
    let lastError = ''
    let lastStderr = ''
    let sawBotCheck = false
    let sawCookieFail = false
    for (let i = 0; i < attempts.length; i++) {
      const { delay, ...attemptOpts } = attempts[i]
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
      const result = await probeVideoSite(binary, url, { ...base, ...attemptOpts })
      if (result.cookieFail) { sawCookieFail = true; continue }
      if (result.probe && !result.restricted) {
        if (sawCookieFail) logger.warn('ytdlp', 'cookies unavailable (browser locked?), proceeding without cookies')
        if (!attempts[i].cookiesBrowser) result.probe.noCookies = true
        return result.probe
      }
      sawBotCheck = sawBotCheck || result.botCheck
      lastError = result.errorLine || lastError
      if (result.stderrTail.trim()) lastStderr = result.stderrTail
    }
    if (sawCookieFail) logger.warn('ytdlp', 'cookies unavailable (browser locked?), proceeding without cookies')
    if (sawBotCheck) throw new Error('YouTube 要求登录验证：请在设置页选择已登录 YouTube 的浏览器（Cookies）后重试')
    // 原始 stderr 只进日志，界面给归类后的友好文案；已知视频站点不再回退直链（只会下到 HTML）
    const detail = lastStderr || lastError
    if (isVideoSite || (detail && classifyYtdlpFailure(detail) === 'unavailable')) {
      logger.error('ytdlp', `probe failed for ${url}: ${(detail || '(no stderr)').slice(-1000)}`)
      const message = !detail && sawCookieFail
        ? ytdlpFailureMessageFor('cookies', 'probe')
        : describeYtdlpFailure({ stderrTail: detail, verbose: !app.isPackaged, context: 'probe' })
      throw new Error(message)
    }
    return null
  }

  private async probeHls(url: string): Promise<VideoProbe> {
    const binary = await this.resolveYtdlp()
    if (!binary) throw new Error('未找到 yt-dlp，可在设置中自动安装或配置路径')
    const jsRuntime = await this.resolveJsRuntime()
    const cookies = this.cookiesBrowser || undefined
    const attempts = cookies ? [cookies, undefined] : [undefined]
    let lastError = ''
    let lastStderr = ''
    for (const cookiesBrowser of attempts) {
      const result = await probeVideoSite(binary, url, { proxy: this.proxy || undefined, jsRuntime, cookiesBrowser })
      if (result.probe && !result.restricted) {
        if (!cookiesBrowser && cookies) result.probe.noCookies = true
        return result.probe
      }
      lastError = result.errorLine.replace(/^ERROR:\s*/, '')
      if (result.stderrTail.trim()) lastStderr = result.stderrTail
    }
    const detail = lastStderr || lastError
    if (!detail) throw new Error('未发现可下载的视频流')
    logger.error('ytdlp', `hls probe failed for ${url}: ${detail.slice(-1000)}`)
    throw new Error(describeYtdlpFailure({ stderrTail: detail, verbose: !app.isPackaged, context: 'probe' }))
  }

  // 直链下载（HTTP/HTTPS/FTP）：uris 为同一资源的多个镜像，aria2 会自动切换
  private async addDirect(uris: string[], onStatus?: (status: TorrentStatus) => void, opts: { dir?: string; name?: string; replace?: boolean } = {}) {
    await this.startServer()
    const url = uris[0]
    const key = stableKey(url)
    const existing = this.statuses.get(key)
    // replace=true 用于「重新下载」：原任务状态保留在 statuses 里（避免从列表消失），但必须重新入队
    if (existing && !opts.replace) {
      if (onStatus) this.callbacks.set(key, onStatus)
      return this.toTorrentStatus(key, existing)
    }
    const type: TaskProtocol = /^ftp:\/\//i.test(url) ? 'ftp' : 'http'
    // 直链任务走代理（设置页配置）；BT/DHT 不走代理，故不设全局
    // 媒体文件按顺序分片下载（stream-piece-selector 仅对 HTTP/FTP 分片下载有效），播放时不必等后半段
    const isMedia = DIRECT_MEDIA_EXTENSIONS.some((ext) => url.toLowerCase().split(/[?#]/)[0].endsWith(ext)) && !/\.(zip|rar|7z|gz|iso|exe|apk|dmg|pdf|epub|txt|xml|json)$/i.test(url.toLowerCase().split(/[?#]/)[0])
    const options = { split: String(this.httpSplit), 'max-connection-per-server': String(this.httpSplit), 'min-split-size': '1M', ...(isMedia && this.streamPriority ? { 'stream-piece-selector': 'inorder' } : {}), ...(this.proxy ? { 'all-proxy': this.proxy } : {}), ...(opts.dir ? { dir: opts.dir } : {}) }
    const gid = await this.rpc<string>('addUri', [uris, options])
    // 保留已有条目的 done/name（aria2 重启恢复已完成任务时不丢标记）
    const prevTask = this.taskSources.get(key)
    this.taskSources.set(key, { source: url, done: prevTask?.done || false, type, name: opts.name || prevTask?.name, addedAt: prevTask?.addedAt || Date.now() })
    this.taskNames.set(key, opts.name || prevTask?.name || directName(url))
    this.persistTasks()
    const status = await this.refreshGid(gid, key, onStatus)
    return this.toTorrentStatus(key, status)
  }

  // Metalink：本地解析 XML，每个 <file> 展开为一个直链任务（多 <url> 作为镜像交给 aria2 切换）
  private async addMetalinkFile(input: string, onStatus?: (status: TorrentStatus) => void, opts: { dir?: string; replace?: boolean } = {}) {
    let xml: string
    try { xml = readFileSync(input.trim(), 'utf8') } catch { throw new Error('无法读取 metalink 文件') }
    const entries = parseMetalink(xml)
    if (!entries.length) throw new Error('metalink 文件中没有可下载的条目')
    const first: TorrentStatus[] = []
    for (const entry of entries) {
      const urls = entry.urls.filter((url) => /^(https?|ftp):\/\//i.test(url))
      if (!urls.length) continue
      first.push(await this.addDirect(urls, onStatus, { ...opts, name: entry.name || undefined }))
    }
    if (!first.length) throw new Error('metalink 条目中没有有效的 http(s)/ftp 链接')
    return first[0]
  }

  // 视频站点任务：yt-dlp 解析标题与大小，下载进程的 stdout 映射为任务进度
  private async addVideo(url: string, probe: VideoProbe, onStatus?: (status: TorrentStatus) => void, opts: { dir?: string; replace?: boolean } = {}) {
    await this.startServer()
    const key = stableKey(url)
    const existing = this.statuses.get(key)
    if (existing && !opts.replace) {
      if (onStatus) this.callbacks.set(key, onStatus)
      return this.toTorrentStatus(key, existing)
    }
    const dir = opts.dir || this.dataDir
    this.taskSources.set(key, { source: url, done: false, type: 'video', name: probe.title, client: probe.client, noCookies: probe.noCookies, addedAt: Date.now() })
    this.taskNames.set(key, probe.title)
    this.persistTasks()
    // 合成与 aria2 一致的状态结构，复用推送、展示与持久化链路
    this.applyStatus(key, { gid: key, status: 'active', totalLength: String(probe.size || 0), completedLength: '0', downloadSpeed: '0', uploadSpeed: '0', connections: '1', dir, files: [{ index: '1', path: join(dir, sanitizeFilename(probe.title, probe.ext)), length: String(probe.size || 0), completedLength: '0', selected: 'true' }] })
    if (onStatus) this.callbacks.set(key, onStatus)
    this.startVideoDownload(key, url, dir)
    return this.toTorrentStatus(key, this.statuses.get(key)!)
  }

  // attempt 记录降级进度：useCookies（本次是否带 cookies）→ client（android 兜底）→ retries（间隔重试）
  private startVideoDownload(key: string, url: string, dir: string, attempt: { useCookies?: boolean; client?: string; retries?: number } = {}) {
    void (async () => {
      const binary = await this.resolveYtdlp()
      const status = this.statuses.get(key)
      if (!status) return
      // applyStatus 以内容比较去重：必须传新对象，原地 mutate 会被判定为无变化而不推送
      if (!binary) { this.failVideoDownload(key, status, '未找到 yt-dlp，可在设置中自动安装或配置路径'); return }
      // ffmpeg 检测含应用内安装目录（userData/bin）；无 ffmpeg 时只能选预合并的单文件格式
      const ffmpegBinary = await this.resolveFfmpeg()
      const format = videoFormat(!!ffmpegBinary)
      // ffmpeg 不在 PATH 时（应用内安装），显式告知 yt-dlp 合并工具位置
      const ffmpegLocation = ffmpegBinary ? dirname(ffmpegBinary) : undefined
      const jsRuntime = await this.resolveJsRuntime()
      const task = this.taskSources.get(key)
      // probe 阶段确定的配置（client / 是否带 cookies）；重试可覆盖
      const useCookies = attempt.useCookies ?? (!task?.noCookies && !!this.cookiesBrowser)
      const cookiesBrowser = useCookies ? this.cookiesBrowser || undefined : undefined
      // 带 cookies 时用 web_embedded,web_safari：web_embedded 能给到 4K（vp9/av01），
      // 但它对部分视频不可用，此时自动回退到 web_safari（最高 1080p 的 HLS 单文件）。
      // 去 cookies 后必须同时去掉该客户端（匿名会话用默认客户端才能拿到完整 DASH）
      const client = attempt.client ?? (useCookies ? task?.client || DEFAULT_COOKIE_CLIENT : undefined)
      // 音视频分流下载时进度会回跳，按当前流的最大值展示保证单调
      let maxPercent = 0
      const child = spawnYtdlpDownload(binary, url, dir, format, {
        onLine: (line) => {
          const current = this.statuses.get(key)
          if (!current) return
          const progress = parseProgressLine(line)
          if (progress) {
            maxPercent = Math.max(maxPercent, progress.percent)
            const total = progress.totalSize || toNumber(current.totalLength)
            const completed = Math.round(total * maxPercent / 100)
            // 文件级进度同步更新：列表页按 files[].completed/size 渲染，不更新会一直显示 0%
            const files = current.files?.length ? [{ ...current.files[0], length: String(total), completedLength: String(completed) }] : current.files
            this.applyStatus(key, { ...current, status: 'active', totalLength: String(total), completedLength: String(completed), files, errorMessage: undefined, ...(progress.speed ? { downloadSpeed: String(Math.round(progress.speed)) } : {}) })
          } else if (/^\[download\]\s+Destination:/i.test(line)) {
            // 新的流（视频→音频）开始：进度重置；恢复的任务此时补齐文件占位
            maxPercent = 0
            const dest = line.replace(/^\[download\]\s+Destination:\s*/i, '').trim()
            if (dest) {
              const files = current.files?.length ? [{ ...current.files[0], path: dest }] : [{ index: '1', path: dest, length: current.totalLength, completedLength: '0', selected: 'true' }]
              this.applyStatus(key, { ...current, files })
            }
          } else if (/^(?:[A-Za-z]:[\\/]|\/)/.test(line)) {
            // --print after_move:filepath 的最终路径：修正预期文件名（yt-dlp 会清理非法字符）
            // 恢复的任务 files 为空（秒完成时没有 Destination 行），这里必须创建条目
            const finalPath = line.trim()
            const files = current.files?.length ? [{ ...current.files[0], path: finalPath }] : [{ index: '1', path: finalPath, length: current.totalLength, completedLength: current.completedLength, selected: 'true' }]
            this.taskNames.set(key, basename(finalPath))
            const task = this.taskSources.get(key)
            if (task && task.filePath !== finalPath) { task.filePath = finalPath; this.persistTasks() }
            this.applyStatus(key, { ...current, files })
          }
        },
        onExit: (code, tail) => {
          this.videoProcs.delete(key)
          const current = this.statuses.get(key)
          if (!current) return
          if (code === 0) {
            this.redownloadRollbacks.delete(key)
            // 成功后以磁盘上的真实文件为准：DASH 分流下载时进度里的 totalLength 只是单条流的大小，
            // 合并后的成品大小需重新 stat；同时补齐文件级 length/completedLength，列表页才会显示 100%
            const filePath = current.files?.[0]?.path
            let size = toNumber(current.totalLength) || toNumber(current.completedLength)
            if (filePath) { try { size = statSync(filePath).size } catch { /* 文件已被移走时沿用进度值 */ } }
            const files = current.files?.length
              ? [{ ...current.files[0], length: String(size), completedLength: String(size) }]
              : filePath ? [{ index: '1', path: filePath, length: String(size), completedLength: String(size), selected: 'true' }] : current.files
            this.applyStatus(key, { ...current, status: 'complete', totalLength: String(size), completedLength: String(size), downloadSpeed: '0', files })
            return
          }
          if (current.status === 'paused') return
          const tailAll = tail || ''
          const tailLine = tailAll.trim().split('\n').pop() || ''
          // 原始 stderr 一律写入应用日志：界面只展示归类后的友好文案，排查靠日志
          logger.warn('ytdlp', `${key.slice(0, 8)} exit ${code}: ${tailAll.trim().slice(-800) || '(no stderr)'}`)
          const step = (patch: { useCookies?: boolean; client?: string; retries?: number }) => this.startVideoDownload(key, url, dir, { ...attempt, ...patch })
          // 降级序列与 probe 一致：cookies 失效/读取失败 → 去 cookies → android 客户端 → 间隔重试
          if (/cookie|dpapi/i.test(tailAll) && useCookies) {
            logger.info('ytdlp', `cookies unavailable on ${key.slice(0, 8)}, retrying without cookies`)
            step({ useCookies: false })
            return
          }
          // 站点错误（视频不可用等）：带 cookies 时的失败可能是 cookies 会话异常导致，去 cookies 重试一次
          if (/video unavailable|private video|removed|not available|terminated|copyright/i.test(tailLine) && useCookies) {
            logger.info('ytdlp', `site error on ${key.slice(0, 8)}, retrying without cookies`)
            step({ useCookies: false })
            return
          }
          // 风控/格式受限统一降级：默认客户端间隔重试优先（随机触发，重试常能过），android 只有 360p 留作保底
          if (/sign in to confirm/i.test(tailAll) || tailLine.includes('Requested format is not available')) {
            const isBotCheck = /sign in to confirm/i.test(tailAll)
            const label = isBotCheck ? 'bot check' : 'format restricted'
            if (useCookies) {
              logger.info('ytdlp', `${label} on ${key.slice(0, 8)}, retrying without cookies`)
              step({ useCookies: false })
              return
            }
            if (!attempt.client) {
              const retries = attempt.retries || 0
              if (retries < 4) {
                const delay = [10000, 20000, 30000, 60000][retries]
                logger.info('ytdlp', `${label} on ${key.slice(0, 8)}, retry ${retries + 1}/4 in ${delay / 1000}s`)
                // 重试等待期显示"连接中"，避免任务看起来假死在"下载中 0%"
                this.applyStatus(key, { ...current, status: 'connecting' })
                setTimeout(() => step({ retries: retries + 1 }), delay)
                return
              }
              logger.info('ytdlp', `${label} persists on ${key.slice(0, 8)}, falling back to android client (360p)`)
              step({ client: 'android', retries: 0 })
              return
            }
            const retries = attempt.retries || 0
            if (retries < 1) {
              logger.info('ytdlp', `${label} persists on android ${key.slice(0, 8)}, retry 1/1 in 15s`)
              this.applyStatus(key, { ...current, status: 'connecting' })
              setTimeout(() => step({ retries: retries + 1 }), 15000)
              return
            }
            if (isBotCheck) this.failVideoDownload(key, current, 'YouTube 要求登录验证：请在设置页选择已登录 YouTube 的浏览器（Cookies）后重试')
            else {
              void (async () => {
                const hasFfmpeg = !!(await this.resolveFfmpeg())
                const hasJsRuntime = !!(await detectJsRuntime(join(app.getPath('userData'), 'bin')))
                const current = this.statuses.get(key)
                if (!current) return
                this.failVideoDownload(key, current, !hasJsRuntime
                  ? '视频格式受限：缺少 JS 运行时（deno/node），无法解 YouTube 签名挑战，请在设置页一键安装 deno'
                  : hasFfmpeg
                    ? '视频格式暂时受限：多次重试后仍无可下载格式，请稍后点“恢复”重试'
                    : '视频格式受限：该资源没有音视频合一的格式，需要安装 ffmpeg 合并分离流（设置页可一键安装）')
              })()
            }
            return
          }
          this.failVideoDownload(key, current, describeYtdlpFailure({ code, stderrTail: tailAll, verbose: !app.isPackaged, context: 'download' }))
        },
        onError: (error) => {
          this.videoProcs.delete(key)
          const current = this.statuses.get(key)
          if (!current) return
          logger.error('ytdlp', `spawn failed for ${key.slice(0, 8)}: ${getErrorMessage(error)}`)
          this.failVideoDownload(key, current, describeYtdlpSpawnFailure(!app.isPackaged, getErrorMessage(error)))
        }
      }, { proxy: this.proxy || undefined, ffmpegLocation, cookiesBrowser, client, jsRuntime })
      this.videoProcs.set(key, child)
    })()
  }

  private pauseVideo(key: string) {
    const status = this.statuses.get(key)
    if (status) this.applyStatus(key, { ...status, status: 'paused', downloadSpeed: '0' })
    const child = this.videoProcs.get(key)
    if (child) { child.kill(); this.videoProcs.delete(key) }
  }

  private resumeVideo(key: string) {
    const task = this.taskSources.get(key)
    const status = this.statuses.get(key)
    if (!task || !status) throw new Error('下载任务不存在')
    if (status.status === 'complete') return
    this.applyStatus(key, { ...status, status: 'active', errorMessage: undefined })
    this.startVideoDownload(key, task.source, status.dir || this.dataDir)
  }

  // ffmpeg 等依赖就绪后调用：自动重试所有出错的视频任务
  retryErroredVideos() {
    for (const [key, task] of this.taskSources) {
      if (task.type !== 'video') continue
      const status = this.statuses.get(key)
      if (status?.status === 'error') {
        logger.info('ytdlp', `auto-retrying errored video task ${key.slice(0, 8)}`)
        this.resumeVideo(key)
      }
    }
  }

  private async removeVideo(key: string, destroy: boolean) {
    const child = this.videoProcs.get(key)
    if (child) { child.kill(); this.videoProcs.delete(key) }
    const status = this.statuses.get(key)
    this.statuses.delete(key)
    this.callbacks.delete(key)
    this.taskSources.delete(key)
    this.taskNames.delete(key)
    this.redownloadRollbacks.delete(key)
    this.persistTasks()
    if (destroy && status) {
      await this.removeTaskFiles(status)
      // yt-dlp 的 .part 续传文件一并清理
      for (const file of status.files || []) await this.trashFile(`${file.path}.part`)
    }
  }

  async addTorrent(torrentId: string, onStatus?: (status: TorrentStatus) => void, opts: { wait?: boolean; dir?: string; replace?: boolean } = {}) {
    await this.startServer()
    const id = torrentId.trim()
    const isTorrentFile = id.toLowerCase().endsWith('.torrent')
    if (!id.startsWith('magnet:?') && !isTorrentFile) throw new Error('请输入有效的磁力链接或 torrent 文件路径')
    // v2-only 磁力（urn:btmh）暂不支持：不能静默变成一个 gid-keyed 任务（复制磁力/去重/恢复都会失效）
    if (!isTorrentFile && isV2OnlyMagnet(id)) throw new Error('暂不支持纯 v2（urn:btmh）磁力链接，请改用含 btih 的磁力链接或 .torrent 文件')
    // .torrent 自带 metadata：本地算出真实 infoHash，并用 pause 入库，等用户选择后再下载
    const hash = isTorrentFile ? torrentInfoHash(id) : infoHashFromMagnet(id)
    // 磁力里的 dn= 是拿不到 metadata 时唯一可读的名称
    const metadataName = isTorrentFile ? '' : displayNameFromMagnet(id)
    // replace=true 用于「重新下载」：原任务状态保留在 statuses 里（避免从列表消失），但必须重新入队
    if (hash && this.statuses.has(hash) && !opts.replace) {
      if (onStatus) this.callbacks.set(hash, onStatus)
      const existing = this.statuses.get(hash)!
      if (opts.wait !== false && !existing.files?.length) await this.waitForMetadata(hash)
      return this.toTorrentStatus(hash, this.statuses.get(hash) || existing)
    }
    // dir：任务级保存目录，覆盖全局下载目录
    const targetDir = opts.dir || this.dataDir || this.effectiveDownloadDir()
    // 按需 check-integrity（见 shouldCheckIntegrity）：默认不再全量重哈希已下载数据
    const checkIntegrity = this.shouldCheckIntegrity(hash || '', targetDir)
    // seedOptions：做种策略是下载选项，只能建任务时给定
    // bt-prioritize-piece：边下边播优化，head/tail 优先保证起播（MP4 的 moov 可能在尾部）
    const options = { ...this.seedOptions(), 'bt-tracker': resolveBtTrackers(id, isTorrentFile, this.trackerOverride), ...(this.streamPriority ? { 'bt-prioritize-piece': prioritizePieceOption() } : {}), ...(checkIntegrity ? { 'check-integrity': 'true' } : {}), ...(opts.dir ? { dir: opts.dir } : {}), ...(isTorrentFile ? { pause: 'true' } : { 'pause-metadata': 'true', 'bt-save-metadata': 'true' }) }
    const gid = await this.rpc<string>('addUri', [[id], options])
    if (!isTorrentFile) {
      this.metadataGids.add(gid)
      // metadata 本身就是一次下载：排在其它任务后面时可能长时间分不到连接，表现为一直「解析中」。
      // 只对「排队中」的任务有意义：addUri 后立刻处于 active 时改位置会报 not found in the waiting queue
      await this.rpc('changePosition', [gid, 0, 'POS_SET']).catch(() => undefined)
    }
    const first = await this.refreshGid(gid, hash || gid, onStatus)
    const key = first.bittorrent?.infoHash?.toLowerCase() || hash || gid
    if (key !== gid) {
      this.gidHashes.set(gid, key)
      if (onStatus) this.callbacks.set(key, onStatus)
    }
    // 保留旧条目的 done/selectFile/addedAt（重新下载与恢复任务时不能丢）
    const previous = this.taskSources.get(key) || this.taskSources.get(key.toLowerCase())
    this.taskSources.set(key, { source: id, done: previous?.done ?? false, type: 'bt', addedAt: previous?.addedAt || Date.now(), name: metadataName || previous?.name, selectFile: previous?.selectFile })
    if (metadataName) this.taskNames.set(key, metadataName)
    else if (previous?.name) this.taskNames.set(key, previous.name)
    this.persistTasks()
    if (isTorrentFile) return this.toTorrentStatus(key, first)
    if (opts.wait !== false) await this.waitForMetadata(key)
    const status = this.statuses.get(key.toLowerCase()) || this.statuses.get(key)
    // 超时不再是错误：任务已登记，界面会显示「仍在获取文件列表」，用户可以继续等或删除
    if (!status) return this.toTorrentStatus(key, first)
    return this.toTorrentStatus(key, status)
  }

  // 等待磁力元数据：不再 30 秒硬超时直接报错。超时后任务仍留在列表里继续尝试，
  // 只是把「还在等」变成「可能较慢」的提示；真正拿到文件列表就返回。
  private async waitForMetadata(hash: string, options: { giveUpAfterMs?: number } = {}) {
    const started = Date.now()
    let metadataAt = 0
    let lastPhase = ''
    while (true) {
      const status = this.statuses.get(hash.toLowerCase()) || this.statuses.get(hash)
      const elapsed = Date.now() - started
      const snapshot = {
        isPlaceholder: !!status && this.metadataGids.has(status.gid),
        hasFiles: !!status?.files?.length,
        hasName: !!status?.bittorrent?.info?.name,
        followedBy: !!status?.followedBy?.length,
        error: status?.status === 'error' ? status.errorMessage || 'error' : undefined,
        connections: toNumber(status?.connections)
      }
      const decision = decideMetadataPhase(snapshot, elapsed, options)
      if (decision.phase !== lastPhase) {
        lastPhase = decision.phase
        logger.info('tasks', `metadata ${hash.slice(0, 8)}: ${decision.phase} (${Math.round(elapsed / 1000)}s, peers=${snapshot.connections})`)
      }
      // settling 与 waiting 都继续轮询；ready/error/stalled(giveUp) 结束等待
      if (decision.done) return
      // 元数据到手后等多拍，让后续任务接管并把 [METADATA] 占位替换成真实文件列表
      if (decision.phase === 'settling') {
        if (!metadataAt) metadataAt = Date.now()
        if (Date.now() - metadataAt > 2500) return
      }
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
  }

  // 显式「下载选中文件」：select-file 整体替换为选中集合（+ 单文件时的同名字幕）。
  // 起播路径不再走这里，而是走 preparePlayback 的并集语义（不收缩已有勾选）。
  async downloadTorrent(infoHash: string, filePaths?: string[]) {
    const hash = infoHash.toLowerCase()
    return this.serializeTask(hash, async () => {
      let status = await this.findStatus(infoHash)
      const task = this.taskSources.get(hash) || this.taskSources.get(infoHash)
      // 视频任务由 yt-dlp 全程管理：未在下载中时重新拉起（续传 .part），无需选择文件
      if (task?.type === 'video') {
        if (!this.videoProcs.has(status.gid) && status.status !== 'complete' && status.status !== 'error') this.startVideoDownload(status.gid, task.source, status.dir || this.dataDir)
        return
      }
      // 可能是 metadata 父任务（complete、由后续任务接管展示）：先拿到真实文件列表再判断
      if (status.followedBy?.length) status = await this.refreshGid(status.followedBy[0], hash)
      await this.startSelectedFiles(hash, status.gid, filePaths)
    })
  }

  // 按选中文件开始下载。aria2 的 select-file 控制「哪些文件参与下载」，未选中的文件不会写盘；
  // 但列表里仍会显示全部文件（这是 aria2 的 tellsStatus 行为，不是把全部内容都拖下来了）。
  private async startSelectedFiles(infoHash: string, gid: string, filePaths?: string[]) {
    const status = await this.refreshGid(gid, infoHash)
    const files = status.files || []
    if (!files.length) throw new Error('种子文件信息尚未准备完成')
    const indexes = selectFileIndexes(files, filePaths, basename)
    if (filePaths?.length && !indexes.length) throw new Error('未找到指定的媒体文件')
    // 已完成的任务无需也无法再改选项，文件本身已在磁盘上
    if (status.status === 'complete') { await this.refreshGid(gid, infoHash); return }
    // 播放单个文件时，把同目录同名的字幕一起选中，边下边播能立刻用上字幕
    const extras = filePaths?.length === 1
      ? companionSubtitleIndexes(files.map((file) => ({ index: file.index, path: file.path, type: getFileType(file.path) })), filePaths[0])
      : []
    const selection = mergeSelectFileIndexes(indexes, extras)
    const allSelected = files.every((file) => file.selected !== 'false')
    const alreadyMatches = allSelected && selection === files.map((file) => file.index).join(',')
    if (status.status === 'active' && alreadyMatches) return
    const maxFile = files.reduce((max, file) => Math.max(max, toNumber(file.length)), 0)
    const largest = files.find((file) => toNumber(file.length) === maxFile)
    const payload: Record<string, string> = { 'select-file': selection }
    if (this.streamPriority) payload['bt-prioritize-piece'] = prioritizePieceOption(0, DEFAULT_READ_WINDOW, tailPriorityBytes(maxFile, largest?.path))
    // ACTIVE 任务上直接 changeOption(select-file) 会被 aria2 pause+restart（叠加 check-integrity 即全量重哈希）。
    // 显式改选是用户操作：需要时先 pause 再合并下发，最后 unpause（只重启这一次）
    if (status.status === 'active') await this.rpc('pause', [gid]).catch(() => undefined)
    await this.rpc('changeOption', [gid, payload])
    this.persistSelectFile(infoHash, selection)
    // changeOption 的 pause 选项不会解除暂停，必须显式 unpause
    await this.rpc('unpause', [gid]).catch(() => undefined)
    await this.refreshGid(gid, infoHash)
  }

  // 原子起播准备（B1+B5+C1）：把「播放文件并入选择集 + 分片优先 + unpause」收敛为一次主进程调用。
  // 关键约束：任务 ACTIVE 时绝不下发 reserved-only 选项（aria2 会 pause+重启整个 BT 任务）；
  // 只有在播放文件尚未被选中（必须改 select-file）时才允许一次受控的 pause→changeOption→unpause。
  async preparePlayback(infoHash: string, options: { filePath?: string; offsetBytes?: number } = {}): Promise<PreparePlaybackResult> {
    const hash = infoHash.toLowerCase()
    return this.serializeTask(hash, async () => {
      let status = await this.findStatus(infoHash)
      const task = this.taskSources.get(hash) || this.taskSources.get(infoHash)
      if (task?.type === 'video') {
        if (status.status === 'paused') { this.resumeVideo(hash); return { applied: false, option: '', reason: 'video-resumed' } }
        if (!this.videoProcs.has(status.gid) && status.status !== 'complete' && status.status !== 'error') this.startVideoDownload(status.gid, task.source, status.dir || this.dataDir)
        return { applied: false, option: '', reason: 'video' }
      }
      if (status.followedBy?.length) status = await this.refreshGid(status.followedBy[0], hash)
      const gid = status.gid
      const files = status.files || []
      if (!files.length) return { applied: false, option: '', reason: 'no-files' }
      if (status.status === 'complete' || this.isFinished(status)) {
        if (status.status === 'paused') await this.rpc('unpause', [gid]).catch(() => undefined)
        return { applied: false, option: '', reason: 'complete' }
      }
      const filePath = options.filePath
      const playing = filePath ? files.find((file) => file.path === filePath || basename(file.path) === filePath) : undefined
      // 并集语义：保留已勾选文件，只把播放文件与伴随字幕并入，绝不收缩（避免其它集停止下载/任务提前 done）
      let selectOption: string | undefined
      if (playing) {
        const extras = companionSubtitleIndexes(files.map((file) => ({ index: file.index, path: file.path, type: getFileType(file.path) })), playing.path)
        const merged = mergePlaybackSelection(files.map((file) => ({ index: file.index, selected: file.selected })), [playing.index], extras)
        const current = mergePlaybackSelection(files.map((file) => ({ index: file.index, selected: file.selected })), [], [])
        if (merged && merged !== current) selectOption = merged
      }
      const option = this.streamPriority
        ? prioritizePieceOption(options.offsetBytes || 0, DEFAULT_READ_WINDOW, tailPriorityBytes(playing ? toNumber(playing.length) : 0, playing?.path))
        : ''
      const payload: Record<string, string> = {}
      if (selectOption) payload['select-file'] = selectOption
      if (option) payload['bt-prioritize-piece'] = option
      const active = status.status === 'active'
      if (!active) {
        // paused/waiting：选项直接落到 grOption（下次激活生效），不触发 restart/重哈希
        if (Object.keys(payload).length) await this.rpc('changeOption', [gid, payload])
        if (selectOption) this.persistSelectFile(hash, selectOption)
        await this.rpc('unpause', [gid]).catch(() => undefined)
        if (Object.keys(payload).length) logger.info('stream', `prepare playback ${hash}: ${option || '(priority off)'}${selectOption ? ` select=${selectOption}` : ''}`)
        await this.refreshGid(gid, hash)
        return { applied: Object.keys(payload).length > 0, option }
      }
      if (selectOption) {
        // 播放文件原本未选中：必须改 select-file，一次受控重启（合并下发优先级，避免两次重启）
        await this.rpc('pause', [gid]).catch(() => undefined)
        await this.rpc('changeOption', [gid, payload])
        this.persistSelectFile(hash, selectOption)
        await this.rpc('unpause', [gid]).catch(() => undefined)
        logger.info('stream', `prepare playback ${hash}: active task restarted once to include ${basename(playing!.path)}`)
        await this.refreshGid(gid, hash)
        return { applied: true, option, reason: 'selection-changed' }
      }
      // 已在下载中且无需改选择：不下发 changeOption（active 任务会被 pause+restart），任务建立时已有 head/tail 优先
      return { applied: false, option, reason: 'active' }
    })
  }

  // 重试/重下/恢复后按原选择恢复 BT 意图：磁力需等元数据（真实文件列表）到手再下发
  private async applyPendingBtRestore(infoHash: string): Promise<void> {
    const hash = infoHash.toLowerCase()
    const pending = this.pendingBtRestore.get(hash)
    if (!pending || this.pendingRestoreRunning.has(hash)) return
    const status = this.statuses.get(hash) || this.statuses.get(infoHash)
    if (!status) return
    const allFiles = status.files || []
    const files = allFiles.filter((file) => !isMetadataPlaceholder(file.path))
    // 仍是 [METADATA] 占位/尚未拿到文件列表：等下一次状态刷新再试
    if (!files.length || this.metadataGids.has(status.gid)) return
    if (status.followedBy?.length && status.status !== 'active') return
    if (status.status === 'complete') { this.pendingBtRestore.delete(hash); return }
    this.pendingRestoreRunning.add(hash)
    try {
      const payload: Record<string, string> = {}
      if (pending.selectFile) payload['select-file'] = pending.selectFile
      if (this.streamPriority) {
        const maxFile = files.reduce((max, file) => Math.max(max, toNumber(file.length)), 0)
        const largest = files.find((file) => toNumber(file.length) === maxFile)
        payload['bt-prioritize-piece'] = prioritizePieceOption(0, DEFAULT_READ_WINDOW, tailPriorityBytes(maxFile, largest?.path))
      }
      const active = status.status === 'active'
      if (!active) {
        if (Object.keys(payload).length) await this.rpc('changeOption', [status.gid, payload])
      } else if (pending.selectFile) {
        await this.rpc('pause', [status.gid]).catch(() => undefined)
        await this.rpc('changeOption', [status.gid, payload])
      }
      if (pending.selectFile) this.persistSelectFile(hash, pending.selectFile)
      if (pending.autoStart) await this.rpc('unpause', [status.gid]).catch(() => undefined)
      this.pendingBtRestore.delete(hash)
      logger.info('stream', `restored BT selection for ${hash}${pending.autoStart ? ' and resumed' : ''}`)
      await this.refreshGid(status.gid, hash)
    } catch (error) {
      logger.warn('stream', `restore BT selection failed for ${hash}: ${getErrorMessage(error)}`)
    } finally { this.pendingRestoreRunning.delete(hash) }
  }

  // ── 做种策略（A5）──────────────────────────────────────────────
  // aria2 的 --seed-time / --seed-ratio 是「下载选项」：命令行给定的是默认值，任务建好就改不了
  private seedArgs() {
    if (this.seedMode === 'ratio') return [`--seed-ratio=${this.seedRatio}`]
    if (this.seedMode === 'time') return [`--seed-time=${this.seedMinutes}`]
    return ['--seed-time=0']
  }

  private seedOptions() {
    if (this.seedMode === 'ratio') return { 'seed-ratio': String(this.seedRatio) }
    if (this.seedMode === 'time') return { 'seed-time': String(this.seedMinutes) }
    return { 'seed-time': '0' }
  }

  // ── 边下边播（A1）──────────────────────────────────────────────
  // bt-prioritize-piece 是 aria2 的 reserved-only 选项：对 ACTIVE 任务 changeOption 会被 aria2
  // pause+重启整个任务（1.37 实测），因此这里只对 paused/waiting 任务下发；active 时返回 applied:false + reason，
  // 不再写「假成功」日志。拖动时也不应再调用本方法（起播由 preparePlayback 在 paused 阶段合并下发）。
  async prioritizeStream(infoHash: string, offsetBytes = 0) {
    if (!this.streamPriority) return { applied: false, option: '', reason: 'disabled' }
    const status = await this.findStatus(infoHash)
    const target = status.followedBy?.length ? await this.refreshGid(status.followedBy[0], infoHash.toLowerCase()) : status
    const files = target.files || []
    const playing = files.find((file) => getFileType(file.path) === 'video') || files[0]
    const option = prioritizePieceOption(offsetBytes, DEFAULT_READ_WINDOW, tailPriorityBytes(playing ? toNumber(playing.length) : 0, playing?.path))
    if (target.status === 'active') {
      logger.info('stream', `prioritize skipped for ${infoHash}: task is active (changeOption would restart the whole torrent)`)
      return { applied: false, option, reason: 'active' }
    }
    if (target.status === 'complete' || target.status === 'error') return { applied: false, option, reason: target.status }
    try {
      await this.rpc('changeOption', [target.gid, { 'bt-prioritize-piece': option }])
      logger.info('stream', `prioritize ${infoHash} → ${option}`)
      return { applied: true, option }
    } catch (error) {
      logger.info('stream', `prioritize skipped for ${infoHash}: ${getErrorMessage(error)}`)
      return { applied: false, option, reason: getErrorMessage(error) }
    }
  }

  // 已下载分片之上的播放位置换算（详情面板与播放器共用）
  static prioritizeOptionFor(offsetBytes: number) { return prioritizePieceOption(offsetBytes) }
  static prioritizeTailSize() { return ariaSize(PRIORITIZE_TAIL) }

  // ── 任务级操作（A4）────────────────────────────────────────────
  // 单任务限速：aria2.changeOption 的 max-download-limit 对活动中任务同样有效
  async setTaskSpeedLimit(infoHash: string, limit: string) {
    const status = await this.findStatus(infoHash)
    await this.rpc('changeOption', [status.gid, { 'max-download-limit': limit.trim() || '0' }])
    await this.refreshGid(status.gid, infoHash)
  }

  // 队列顺序：aria2 只对等待中的任务提供位置（tellWaiting 的下标即位置）
  async moveTask(infoHash: string, action: 'top' | 'up' | 'down') {
    const hash = infoHash.toLowerCase()
    const waiting = await this.rpc<AriaStatus[]>('tellWaiting', [0, 1000]).catch(() => [])
    const index = waiting.findIndex((item) => item.gid === hash || this.gidHashes.get(item.gid) === hash)
    if (index < 0) throw new Error('只有排队中的任务可以调整顺序')
    if (action === 'top') { await this.rpc('changePosition', [waiting[index].gid, 0, 'POS_SET']); return }
    if (action === 'up') {
      if (index === 0) return
      await this.rpc('changePosition', [waiting[index].gid, index - 1, 'POS_SET'])
      return
    }
    if (index >= waiting.length - 1) return
    await this.rpc('changePosition', [waiting[index].gid, 1, 'POS_CUR'])
  }

  // 全部暂停：记录本次暂停的任务，避免「恢复全部」把用户自己暂停或尚未选择文件的任务一起启动
  async pauseAll() {
    this.pauseAllHashes.clear()
    for (const [hash, status] of this.statuses) {
      const type = this.taskSources.get(hash)?.type || 'bt'
      if (type === 'video') { this.pauseVideo(hash); this.pauseAllHashes.add(hash); continue }
      if (status.status === 'active' || status.status === 'waiting') this.pauseAllHashes.add(hash)
    }
    await this.rpc('pauseAll', [])
    await this.refreshStatuses()
    return [...this.pauseAllHashes]
  }

  async resumeAll() {
    const hashes = [...this.pauseAllHashes]
    this.pauseAllHashes.clear()
    for (const hash of hashes) await this.resumeTorrent(hash).catch((error) => logger.error('tasks', `resume failed for ${hash}: ${getErrorMessage(error)}`))
    return hashes
  }

  // 失败重试（A8）：清掉 aria2 里的结果记录（保留磁盘数据）后按原来源重新入队。
  // 自动重试不再清 retryCounts（否则按次数退避永远停在 5s 无限重试）；只有手动点重试才清零。
  // BT 任务重建后按持久化的 selectFile 恢复选择并 unpause（磁力需等元数据到手，由 pendingBtRestore 接手）。
  async retryTorrent(infoHash: string, options: { manual?: boolean } = {}) {
    const hash = infoHash.toLowerCase()
    return this.serializeTask(hash, async () => {
      const task = this.taskSources.get(hash) || this.taskSources.get(infoHash)
      if (!task) throw new Error('任务来源已丢失，无法重试')
      const status = this.statuses.get(hash) || this.statuses.get(infoHash)
      const savedSelection = task.selectFile || this.selectedIndexesFromFiles(status?.files)
      const savedName = task.name || this.taskNames.get(hash) || this.taskNames.get(infoHash)
      const savedAddedAt = task.addedAt
      // 取消尚未触发的自动重试定时器，避免手动/自动重试后旧定时器再次重入队
      const pendingTimer = this.retryTimers.get(hash)
      if (pendingTimer) { clearTimeout(pendingTimer); this.retryTimers.delete(hash) }
      this.pendingBtRestore.delete(hash)
      for (const gid of new Set([...(status ? [status.gid] : []), ...(status?.followedBy || [])])) {
        await this.rpc('remove', [gid]).catch(() => undefined)
        await this.rpc('removeDownloadResult', [gid]).catch(() => undefined)
        this.gidHashes.delete(gid)
        this.metadataGids.delete(gid)
      }
      this.statuses.delete(hash)
      this.statuses.delete(infoHash)
      if (options.manual) this.retryCounts.delete(hash)
      if (task.type === 'bt' && hash) this.pendingIntegrity.add(hash)
      this.taskSources.delete(hash)
      this.taskSources.delete(infoHash)
      this.persistTasks()
      const restored = await this.addTask(task.source, undefined, { wait: false })
      const restoredKey = restored.infoHash.toLowerCase()
      this.taskNames.set(restored.infoHash, savedName || restored.name)
      const entry = this.taskSources.get(restored.infoHash) || this.taskSources.get(restoredKey)
      if (entry) {
        if (savedSelection) entry.selectFile = savedSelection
        if (savedName) entry.name = savedName
        if (savedAddedAt !== undefined) entry.addedAt = savedAddedAt
      }
      if (task.type === 'bt') {
        this.pendingBtRestore.set(restoredKey, { selectFile: savedSelection, autoStart: true })
        await this.applyPendingBtRestore(restoredKey).catch((error) => logger.warn('stream', `restore after retry failed: ${getErrorMessage(error)}`))
      }
      this.persistTasks()
      const latest = this.statuses.get(restoredKey) || this.statuses.get(restored.infoHash) || this.statuses.get(hash)
      return latest ? this.toTorrentStatus(restored.infoHash, latest) : restored
    })
  }

  // 重新下载（详情页「重新下载」按钮）：面向「已完成但文件已不在磁盘」的任务，按原来源重新入队。
  // 与 retryTorrent 的区别：不删除任务记录（保留 source/name/addedAt），不碰磁盘上任何文件。
  // 关键约束：全程不把任务从 statuses 里删掉。旧实现先 delete 再 await probeVideo（视频降级序列长达 80s+），
  // 期间渲染层轮询 getAllStatuses 拿不到这个任务 → 详情页卸载 → 用户看到「自动跳回首页」。
  async redownload(infoHash: string): Promise<TorrentStatus> {
    const hash = infoHash.toLowerCase()
    return this.serializeTask(hash, () => this.redownloadLocked(infoHash))
  }

  private async redownloadLocked(infoHash: string): Promise<TorrentStatus> {
    const hash = infoHash.toLowerCase()
    const key = this.taskSources.has(hash) ? hash : this.taskSources.has(infoHash) ? infoHash : ''
    const task = key ? this.taskSources.get(key) : undefined
    if (!task) throw new Error('任务来源已丢失，无法重新下载')
    const { source, type } = task
    const name = task.name
    const addedAt = task.addedAt
    const prev = this.statuses.get(key) || this.statuses.get(hash)
    const savedSelection = task.selectFile || this.selectedIndexesFromFiles(prev?.files)
    // 失败回滚快照：重下前的任务字段 + 状态（含原 files）。连续点击重下时沿用最早那份快照，
    // 避免把过渡态当成原始状态存下来、失败后回滚成空文件列表
    const snapshot: RedownloadSnapshot = this.redownloadRollbacks.get(key) || {
      task: { ...task },
      status: prev
        ? { ...prev, files: prev.files ? prev.files.map((file) => ({ ...file })) : undefined }
        : { gid: key, status: 'paused', totalLength: '0', completedLength: '0', downloadSpeed: '0', uploadSpeed: '0', connections: '0', dir: this.dataDir || this.effectiveDownloadDir(), files: [] },
      name: this.taskNames.get(key)
    }
    // 视频重下不走 probeVideo（慢且可能因 cookies/风控失败）：只确认 yt-dlp 可用，
    // 缺失时同步报错（任务状态原样不动，错误经 IPC 返回给详情页 detailError）
    if (type === 'video' && !await this.resolveYtdlp()) throw new Error('未找到 yt-dlp，可在设置中自动安装或配置路径')
    await this.startServer()
    // 清掉引擎会话里的旧记录（与 retryTorrent 相同的 remove / removeDownloadResult 兜底）；
    // taskSources 保留不动：重下要用里面的 source / client / noCookies
    for (const gid of new Set([...(prev ? [prev.gid] : []), ...(prev?.followedBy || [])])) {
      await this.rpc('remove', [gid]).catch(() => undefined)
      await this.rpc('removeDownloadResult', [gid]).catch(() => undefined)
      this.gidHashes.delete(gid)
      this.metadataGids.delete(gid)
    }
    const dir = this.dataDir || this.effectiveDownloadDir()
    this.retryCounts.delete(key)
    const pendingTimer = this.retryTimers.get(key) || this.retryTimers.get(hash)
    if (pendingTimer) { clearTimeout(pendingTimer); this.retryTimers.delete(key); this.retryTimers.delete(hash) }
    this.pendingBtRestore.delete(hash)
    if (type === 'bt' && hash) this.pendingIntegrity.add(hash)
    let restored: TorrentStatus
    if (type === 'video') {
      // 视频任务：原任务已存 name/client/noCookies，直接重置成过渡态并起 yt-dlp（参考 addVideo），
      // stdout 的 Destination / after_move:filepath 行会补齐 files（startVideoDownload 已处理 files 为空）
      const child = this.videoProcs.get(key)
      if (child) { child.kill(); this.videoProcs.delete(key) }
      // 记录快照：yt-dlp 异步失败（退出非零/启动失败）时回滚成「已完成 + 原文件列表」
      this.redownloadRollbacks.set(key, snapshot)
      task.done = false
      this.persistTasks()
      this.applyStatus(key, redownloadTransitionStatus(key, dir))
      this.startVideoDownload(key, source, dir)
      restored = this.toTorrentStatus(key, this.statuses.get(key)!)
    } else {
      // 原地重置成过渡态：key 不变，重下期间任务仍在状态列表里
      task.done = false
      this.persistTasks()
      this.applyStatus(key, redownloadTransitionStatus(key, dir))
      try {
        // 带上 replace：addDirect/addTorrent 见到同 key 的过渡态会早退，必须显式要求重新入队
        if (type === 'http' || type === 'ftp') {
          restored = await this.addDirect([source], undefined, { name, replace: true })
        } else {
          // BT：沿用 addTask 重新入队（磁力的 pause-metadata 逻辑保持原样）
          restored = await this.addTask(source, undefined, { wait: false, replace: true })
        }
      } catch (error) {
        // 入队失败：按快照恢复任务字段与状态（done=true + 原 files），任务留在列表与详情页里
        this.restoreRedownloadSnapshot(key, snapshot)
        throw error
      }
    }
    // addXxx 会重建任务条目：恢复原来的 name、addedAt、selectFile（以及任务键变化时清掉旧条目）
    if (restored.infoHash !== key && restored.infoHash !== hash) {
      this.taskSources.delete(key)
      this.taskSources.delete(hash)
    }
    const entry = this.taskSources.get(restored.infoHash) || this.taskSources.get(key)
    if (entry) {
      if (name) entry.name = name
      if (addedAt !== undefined) entry.addedAt = addedAt
      if (type === 'bt' && savedSelection) entry.selectFile = savedSelection
    }
    if (name) { this.taskNames.set(restored.infoHash, name); restored.name = name }
    if (addedAt !== undefined) restored.addedAt = addedAt
    // BT 重下：恢复原选择并在元数据/文件列表就绪后自动继续下载（不再停在默认全选的暂停态）
    if (type === 'bt') {
      const restoredKey = restored.infoHash.toLowerCase()
      this.pendingBtRestore.set(restoredKey, { selectFile: savedSelection, autoStart: true })
      await this.applyPendingBtRestore(restoredKey).catch((error) => logger.warn('stream', `restore after redownload failed: ${getErrorMessage(error)}`))
      const latest = this.statuses.get(restoredKey) || this.statuses.get(restored.infoHash)
      if (latest) restored = { ...this.toTorrentStatus(restored.infoHash, latest), name: name || restored.name, addedAt: addedAt ?? restored.addedAt }
    }
    this.persistTasks()
    return restored
  }

  // 恢复重下前的任务快照：任务字段（done/filePath/name/…）+ 状态（含原 files）+ 展示名。
  // 不走 applyStatus：避免状态边沿触发完成通知或 error 自动重试（把任务删掉重新探测会让它再次从列表消失）
  private restoreRedownloadSnapshot(key: string, snapshot: RedownloadSnapshot, errorMessage?: string): void {
    const task = this.taskSources.get(key)
    if (task) Object.assign(task, snapshot.task)
    else this.taskSources.set(key, { ...snapshot.task })
    if (snapshot.name !== undefined) this.taskNames.set(key, snapshot.name)
    this.persistTasks()
    const restored = errorMessage ? redownloadFailureStatus(snapshot.status, errorMessage) : { ...snapshot.status }
    this.statuses.set(key, restored)
    const listener = this.callbacks.get(key) || this.globalListener
    if (listener) listener(this.toTorrentStatus(key, restored))
  }

  // 视频任务进入错误态：若这是一次「重新下载」，按快照恢复重下前的 done / 文件列表 / 文件路径，
  // 只把错误挂到任务上——「文件已丢失 + 重新下载」入口留在详情页，任务也不会从列表消失
  private failVideoDownload(key: string, current: AriaStatus, errorMessage: string): void {
    const rollback = this.redownloadRollbacks.get(key)
    if (!rollback) { this.applyStatus(key, { ...current, status: 'error', errorMessage }); return }
    this.redownloadRollbacks.delete(key)
    this.restoreRedownloadSnapshot(key, rollback, errorMessage)
  }

  // ── 批量添加与清单导入导出（A6/A7）──────────────────────────────
  // 批量入队：直链/视频任务立即开始下载；BT 任务只登记（解析后不自动下载，等用户在媒体库里选文件）。
  // 不等待 metadata，避免一次性粘贴十几个链接时逐串等待。
  async addTasksBatch(inputs: string[]) {
    const errors: string[] = []
    let added = 0
    let bt = 0
    for (const input of inputs) {
      const value = input.trim()
      if (!value) continue
      try {
        const status = await this.addTask(value, undefined, { wait: false })
        added++
        if ((status.type || 'bt') === 'bt') bt++
      } catch (error) {
        errors.push(`${value.slice(0, 60)}：${getErrorMessage(error)}`)
      }
    }
    return { added, bt, failed: errors.length, errors }
  }

  hasTask(source: string) {
    const value = source.trim()
    if (!value) return false
    const hash = infoHashFromMagnet(value)
    for (const task of this.taskSources.values()) {
      if (task.source.trim() === value) return true
      if (hash && infoHashFromMagnet(task.source) === hash) return true
    }
    return [...this.statuses.keys()].some((key) => key === hash || key.toLowerCase() === hash)
  }

  // 任务清单导出：只含「怎么再下一次」的信息，不含文件内容
  exportTaskList() {
    return [...this.taskSources.entries()]
      .map(([hash, task]) => ({ hash, source: task.source, type: task.type, name: task.name || this.taskNames.get(hash) || '', done: !!task.done, addedAt: task.addedAt || 0 }))
      .sort((a, b) => b.addedAt - a.addedAt)
  }

  // 清单导入：已存在的来源按重复跳过，其余按原类型重新入队（BT 不自动开始下载）
  async importTaskList(sources: string[]) {
    const errors: string[] = []
    let added = 0
    let skipped = 0
    for (const source of sources) {
      const value = source.trim()
      if (!value) continue
      if (this.hasTask(value)) { skipped++; continue }
      try {
        await this.addTask(value, undefined, { wait: false })
        added++
      } catch (error) {
        errors.push(`${value.slice(0, 60)}：${getErrorMessage(error)}`)
      }
    }
    return { added, skipped, failed: errors.length, errors }
  }

  // ── 兼容播放（B1）──────────────────────────────────────────────
  // 思路：内置播放器（Chromium）解不了的编码，用 ffmpeg 生成一个可播放的副本放到下载目录下的
  // .btviewer-compat/（与源文件同卷，避免占用系统盘），再由 /compat/:id 路由以 Range 方式喂给播放器。
  onCompatProgress(listener: (payload: CompatProgressEvent) => void) { this.compatListener = listener }

  private emitCompat(payload: CompatProgressEvent) { this.compatListener?.(payload) }

  // 完成后的动作需要「还有多少任务在下载」（做种中的不算）与「完成的文件在哪」。
  // 直接按 aria2 状态映射（mapAriaState），不再为每个任务构造完整 TorrentStatus（含 files/magnetURI）
  pendingCount() {
    let count = 0
    for (const [, status] of this.statuses) {
      const state = mapAriaState({ status: status.status, seeder: status.seeder, isMetadata: this.metadataGids.has(status.gid) })
      if (state === 'downloading' || state === 'connecting' || state === 'parsing') count++
    }
    return count
  }

  taskSnapshot(infoHash: string): { name: string; saveDir: string; paths: Array<{ path: string; kind: TorrentFileInfo['type'] }> } | null {
    const hash = infoHash.toLowerCase()
    const status = this.statuses.get(hash) || this.statuses.get(infoHash)
    if (!status) return null
    const task = this.taskSources.get(hash) || this.taskSources.get(infoHash)
    return {
      name: status.bittorrent?.info?.name || this.taskNames.get(hash) || task?.name || hash,
      saveDir: status.dir || this.dataDir,
      paths: (status.files || []).map((file) => ({ path: file.path, kind: getFileType(file.path) }))
    }
  }

  private compatDir() {
    const dir = join(this.effectiveDownloadDir(), '.btviewer-compat')
    mkdirSync(dir, { recursive: true })
    return dir
  }

  // 内嵌封面（B7）：优先于截帧缩略图；路径必须是该任务已知的文件，避免渲染层任意读盘
  async extractCover(infoHash: string, filePath: string) {
    const file = this.findMediaFile(infoHash, filePath)
    return extractEmbeddedCover(file.path)
  }

  private async resolveFfmpeg() { return (await resolveFfmpeg())?.ffmpeg ?? null }

  // ffprobe 优先（结构化 JSON，不受本地化影响）；缺失时退回解析 ffmpeg -i 的 stderr
  private async probeMedia(ffmpeg: string, input: string): Promise<MediaStreams> {
    const name = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'
    const ffprobe = join(dirname(ffmpeg), name)
    if (existsSync(ffprobe)) {
      const { stdout } = await runCapture(ffprobe, probeCommand(input))
      try { return parseProbeJson(stdout) } catch { /* 换 ffmpeg -i 解析 */ }
    }
    const { stderr } = await runCapture(ffmpeg, ['-hide_banner', '-i', input])
    return parseMediaInfo(stderr)
  }

  // 容器立体元数据探测（文件名提示的补充）：渲染层在立体关闭时调用，自动预选 VR180/SBS/TB；
  // 部分下载的文件探测可能失败，一律返回 null 由调用方保持现状
  async detectStereo(infoHash: string, filePath: string): Promise<StereoMode | null> {
    try {
      const file = this.findMediaFile(infoHash, filePath)
      const ffmpeg = await this.resolveFfmpeg()
      if (!ffmpeg) return null
      const ffprobe = join(dirname(ffmpeg), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe')
      if (!existsSync(ffprobe)) return null
      return await probeStereoFromContainer(ffprobe, file.path)
    } catch { return null }
  }

  // 进度条雪碧图：只对已完整下载的文件生成（未完成直接返回 null，不触发 ffmpeg）
  async spriteFor(infoHash: string, filePath: string): Promise<SpriteMeta | null> {
    try {
      const file = this.findMediaFile(infoHash, filePath)
      const total = toNumber(file.length)
      const done = 'completedLength' in file ? toNumber(file.completedLength) : total
      if (total <= 0 || done < total) return null
      return await ensureSprite(file.path, total, statSync(file.path).mtimeMs)
    } catch { return null }
  }

  private findMediaFile(infoHash: string, filePath: string) {
    // 本地媒体：infoHash 是合成值，路径即文件本身（其余字段与 aria2 文件记录对齐，取值方只用 path/length）
    if (infoHash === LOCAL_MEDIA_HASH) {
      const path = resolve(filePath)
      let size: number
      try { size = statSync(path).size } catch { throw new Error('文件不存在或不可读') }
      return { path, length: String(size) }
    }
    const status = this.statuses.get(infoHash.toLowerCase())
    const file = status?.files?.find((item) => item.path === filePath || basename(item.path) === filePath)
    if (!status || !file) throw new Error('媒体文件尚未准备完成')
    return file
  }

  // 先给出方案（编码、原因、时长、音轨清单），用户确认后再真正开跑
  async compatPlan(infoHash: string, filePath: string, audioIndex = 0) {
    const file = this.findMediaFile(infoHash, filePath)
    const ffmpeg = await this.resolveFfmpeg()
    if (!ffmpeg) return { available: false, mode: 'copy' as CompatMode, reason: '未找到 ffmpeg，可在设置页一键安装后再试', durationSeconds: 0, sizeBytes: toNumber(file.length), audioTracks: [] }
    const streams = await this.probeMedia(ffmpeg, file.path)
    const index = Number.isFinite(audioIndex) && audioIndex > 0 && audioIndex < streams.audioTracks.length ? Math.floor(audioIndex) : 0
    const plan = planCompatPlayback(streams, index)
    const note = streams.audioTracks.length > 1 ? `（保留第 ${index + 1} 条音轨 / 共 ${streams.audioTracks.length} 条）` : ''
    return { available: true, mode: plan.mode, reason: `${plan.reason}${note}`, durationSeconds: streams.durationSeconds, sizeBytes: toNumber(file.length), audioTracks: streams.audioTracks }
  }

  // 媒体信息（详情页 / 播放器「信息」面板）：ffprobe 优先，缺失时退回 ffmpeg -i 文本解析。
  // 路径必须通过 findMediaFile 白名单校验；原始探测错误只写日志，面向用户一律友好文案。
  async mediaInfo(infoHash: string, filePath: string): Promise<MediaInfo> {
    const file = this.findMediaFile(infoHash, filePath)
    const total = toNumber(file.length)
    const completed = 'completedLength' in file ? toNumber(file.completedLength) : total
    if (total > 0 && completed < total) throw new Error('文件尚未下载完成，下载完成后可查看媒体信息')
    let readable: boolean
    try {
      const stat = statSync(file.path)
      readable = stat.isFile() && stat.size > 0
    } catch { readable = false }
    if (!readable) throw new Error('文件不存在或不可读')
    const binaries = await resolveFfmpeg()
    if (!binaries) throw new Error('未找到 ffmpeg，可在设置页一键安装后再试')
    try {
      if (binaries.ffprobe) {
        const { stdout, stderr } = await runCapture(binaries.ffprobe, probeCommand(file.path))
        const info = parseMediaInfoJson(stdout)
        if (info) return info
        logger.warn('media-info', `ffprobe parse failed (${basename(file.path)}): ${(stderr || '').trim().slice(0, 300)}`)
      } else {
        const { stderr } = await runCapture(binaries.ffmpeg, ['-hide_banner', '-i', file.path])
        const info = mediaInfoFromFfmpegText(stderr)
        if (info) return info
        logger.warn('media-info', `ffmpeg parse failed (${basename(file.path)}): ${(stderr || '').trim().slice(0, 300)}`)
      }
    } catch (error) {
      logger.warn('media-info', `probe failed (${basename(file.path)}): ${getErrorMessage(error)}`)
    }
    throw new Error('无法读取媒体信息（文件可能尚未下载完整）')
  }

  async compatStart(infoHash: string, filePath: string, audioIndex = 0) {
    const file = this.findMediaFile(infoHash, filePath)
    const ffmpeg = await this.resolveFfmpeg()
    if (!ffmpeg) throw new Error('未找到 ffmpeg，可在设置页一键安装后再试')
    const streams = await this.probeMedia(ffmpeg, file.path)
    const index = Number.isFinite(audioIndex) && audioIndex > 0 && audioIndex < streams.audioTracks.length ? Math.floor(audioIndex) : 0
    const plan = planCompatPlayback(streams, index)
    const id = randomBytes(8).toString('hex')
    const output = join(this.compatDir(), `${id}.${plan.container}`)
    this.compatFiles.set(id, { path: output, complete: false, mode: plan.mode, infoHash: infoHash.toLowerCase() })
    const child = spawn(ffmpeg, compatCommand(file.path, output, plan, index), { windowsHide: true })
    this.compatProcs.set(id, child)
    let buffer = ''
    let finished = false
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString()
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''
      for (const line of lines) {
        const parsed = parseFfmpegProgress(line.trim())
        if (parsed.done) {
          const entry = this.compatFiles.get(id)
          if (entry) entry.complete = true
        } else if (parsed.outSeconds !== undefined && streams.durationSeconds > 0) {
          this.emitCompat({ id, percent: Math.min(99, Math.round((parsed.outSeconds / streams.durationSeconds) * 100)), phase: 'running', mode: plan.mode })
        }
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => logger.info('compat', chunk.toString().trim().slice(0, 300)))
    const settle = (phase: 'done' | 'error', message?: string) => {
      if (finished) return
      finished = true
      this.compatProcs.delete(id)
      if (phase === 'done') {
        const entry = this.compatFiles.get(id)
        if (entry) entry.complete = true
      }
      this.emitCompat({ id, percent: phase === 'done' ? 100 : 0, phase, mode: plan.mode, message })
    }
    child.on('error', (error) => settle('error', getErrorMessage(error)))
    child.on('exit', (code) => settle(code === 0 ? 'done' : 'error', code === 0 ? undefined : `ffmpeg 退出码 ${code}`))
    return { id, mode: plan.mode, container: plan.container, reason: plan.reason, durationSeconds: streams.durationSeconds, outputSize: toNumber(file.length) }
  }

  // 生成完成后才给出播放地址；文件必须落在下载目录内（与 /stream 同一套越权检查）
  compatUrl(id: string) {
    const entry = this.compatFiles.get(id)
    if (!entry || !entry.complete) throw new Error('转码尚未完成')
    if (!isUnderRoot(resolve(this.effectiveDownloadDir()), resolve(entry.path))) throw new Error('转码文件不在下载目录内')
    return `http://127.0.0.1:${this.serverPort}/compat/${encodeURIComponent(id)}?token=${this.streamToken}`
  }

  compatCancel(id: string) {
    const child = this.compatProcs.get(id)
    if (child) { try { child.kill() } catch { /* 已退出 */ } this.compatProcs.delete(id) }
    const entry = this.compatFiles.get(id)
    if (entry) { try { rmSync(entry.path, { force: true }) } catch { /* 文件可能还没生成 */ } this.compatFiles.delete(id) }
    // 取消由调用方自行收尾状态，这里不再推送事件（否则会把已经收起的浮层重新点亮成错误）
  }

  // 任务被移除时清掉它的兼容副本，避免转码产物留在下载目录里没人管
  private removeCompatFilesFor(infoHash: string) {
    const hash = infoHash.toLowerCase()
    for (const [id, entry] of [...this.compatFiles]) {
      if (entry.infoHash !== hash) continue
      const child = this.compatProcs.get(id)
      if (child) { try { child.kill() } catch { /* 已退出 */ } this.compatProcs.delete(id) }
      try { rmSync(entry.path, { force: true }) } catch { /* 文件可能还没生成 */ }
      this.compatFiles.delete(id)
    }
  }

  // 启动时清掉上次遗留的兼容副本（派生数据，可随时重建）
  private cleanCompatDir() {
    try { rmSync(join(this.effectiveDownloadDir(), '.btviewer-compat'), { recursive: true, force: true }) } catch { /* 目录不存在或被占用 */ }
  }

  // ── 诊断（A2）──────────────────────────────────────────────────
  async taskPeers(infoHash: string) {
    const status = await this.findStatus(infoHash)
    const target = status.followedBy?.length ? await this.refreshGid(status.followedBy[0], infoHash.toLowerCase()) : status
    const peers = await this.rpc<AriaPeer[]>('getPeers', [target.gid]).catch(() => [])
    return peers.map((peer) => ({ ip: peer.ip, port: toNumber(peer.port), downloadSpeed: toNumber(peer.downloadSpeed), uploadSpeed: toNumber(peer.uploadSpeed), seeder: peer.seeder === 'true', choked: peer.peerChoking === 'true' }))
  }

  async taskTrackers(infoHash: string) {
    const status = await this.findStatus(infoHash)
    return (status.bittorrent?.announceList || []).flat().filter(Boolean)
  }

  async pauseTorrent(infoHash: string) {
    return this.serializeTask(infoHash, async () => {
      const status = await this.findStatus(infoHash)
      if (this.taskSources.get(status.gid)?.type === 'video' || this.taskSources.get(infoHash.toLowerCase())?.type === 'video') return this.pauseVideo(infoHash.toLowerCase())
      await this.rpc('pause', [status.gid]); await this.refreshGid(status.gid, infoHash)
    })
  }
  async resumeTorrent(infoHash: string) {
    return this.serializeTask(infoHash, async () => {
      const status = await this.findStatus(infoHash)
      if (this.taskSources.get(status.gid)?.type === 'video' || this.taskSources.get(infoHash.toLowerCase())?.type === 'video') return this.resumeVideo(infoHash.toLowerCase())
      await this.rpc('unpause', [status.gid]); await this.refreshGid(status.gid, infoHash)
    })
  }
  async removeTorrent(infoHash: string, destroy = false) {
    const task = this.taskSources.get(infoHash.toLowerCase()) || this.taskSources.get(infoHash)
    if (task?.type === 'video') return this.removeVideo(infoHash.toLowerCase(), destroy)
    const status = await this.findStatus(infoHash)
    const hash = infoHash.toLowerCase()
    // 连带清理同属这个资源的所有 gid（metadata 父任务 + 后续任务），防止移除后子任务以 gid 形式复活
    const gids = new Set<string>([status.gid])
    for (const [gid, h] of this.gidHashes) if (h === hash || h === infoHash) gids.add(gid)
    for (const gid of gids) {
      // remove 用于活动/暂停中的任务，removeDownloadResult 用于已停止任务的记录清理；各司其职、互为兜底
      await this.rpc('remove', [gid]).catch(() => undefined)
      await this.rpc('removeDownloadResult', [gid]).catch(() => undefined)
      this.metadataGids.delete(gid)
    }
    this.statuses.delete(infoHash)
    this.statuses.delete(hash)
    this.callbacks.delete(infoHash)
    this.callbacks.delete(hash)
    this.taskSources.delete(hash)
    this.taskSources.delete(infoHash)
    this.persistTasks()
    this.removeCompatFilesFor(hash)
    for (const gid of gids) this.gidHashes.delete(gid)
    if (destroy) await this.removeTaskFiles(status)
  }

  // 删除单个文件：优先移入系统回收站（误删可恢复），回收站失败（如网络盘）再直接删
  private async trashFile(path: string) {
    try { await shell.trashItem(path) } catch { try { rmSync(path, { force: true }) } catch { /* 单个文件清理失败不阻断其余 */ } }
  }

  private async removeTaskFiles(status: AriaStatus) {
    // 守卫根用任务自己的保存目录：文件都落在这之下；this.dataDir 可能因启动后改过下载目录而与实际不符
    const root = resolve(status.dir || this.effectiveDownloadDir())
    const dirs = new Set<string>()
    for (const file of status.files || []) {
      const path = resolve(file.path)
      if (!isUnderRoot(root, path)) continue
      await this.trashFile(path)
      dirs.add(dirname(path))
    }
    for (const dir of dirs) {
      let current = dir
      while (isUnderRoot(root, current)) {
        try { rmdirSync(current) } catch { break }
        current = dirname(current)
      }
    }
  }
  getAllStatuses() { return [...this.statuses.entries()].map(([hash, status]) => this.toTorrentStatus(hash, status)) }
  getStreamUrl(infoHash: string, filePath: string) { const hash = infoHash.toLowerCase(); const status = this.statuses.get(hash); const fileIndex = status?.files?.find((file) => file.path === filePath || basename(file.path) === filePath)?.index; if (!status || !fileIndex) throw new Error('媒体文件尚未准备完成'); return `http://127.0.0.1:${this.serverPort}/stream/${encodeURIComponent(hash)}/${fileIndex}?token=${this.streamToken}` }

  // 返回可挂载到 <track> 的字幕 URL：仅支持 .srt/.vtt，主进程会实时把 srt 转成 vtt
  getSubtitleUrl(infoHash: string, filePath: string) {
    const hash = infoHash.toLowerCase()
    const status = this.statuses.get(hash)
    const file = status?.files?.find((item) => item.path === filePath || basename(item.path) === filePath)
    if (!status || !file || !isAttachableSubtitle(file.path)) throw new Error('字幕文件不存在或格式不支持')
    return `http://127.0.0.1:${this.serverPort}/subtitle/${encodeURIComponent(hash)}/${file.index}?token=${this.streamToken}`
  }

  // 本地媒体（不经下载任务）：登记绝对路径并返回 /local 流地址；只接受可识别的媒体/字幕文件
  getLocalMediaUrl(localPath: string) {
    const path = resolve(localPath)
    if (getFileType(path) === 'other') throw new Error('不支持的本地媒体格式')
    let size: number
    try { size = statSync(path).size } catch { throw new Error('文件不存在或不可读') }
    if (!size) throw new Error('文件为空')
    const id = createHash('sha1').update(path).digest('hex')
    // 注册表设上限兜底（正常使用远达不到）：超出时淘汰最早登记的条目
    if (!this.localMedia.has(id) && this.localMedia.size >= 200) {
      const oldest = this.localMedia.keys().next().value
      if (oldest) this.localMedia.delete(oldest)
    }
    this.localMedia.set(id, path)
    return `http://127.0.0.1:${this.serverPort}/local/${id}?token=${this.streamToken}`
  }

  // 远端流代理（不经下载任务）：登记嗅探到的媒体 URL 并返回 /p/<token>/<id>/<文件名> 流地址。
  // token 与 id 放路径而非 query：HLS 播放器解析清单内相对地址时丢 query 不丢路径，
  // 分片/变体子请求才能带回鉴权与目标 id（子请求按清单所在目录 base 拼接回上游）。
  // 只接受 http(s)——blob:/data: 无法回源，由渲染层的嗅探分类提前过滤。
  getProxyUrl(target: ProxyTarget) {
    const url = target.url.trim()
    if (!/^https?:\/\//i.test(url)) throw new Error('仅支持 http(s) 直链代理')
    const parsed = new URL(url)
    const lastSlash = parsed.pathname.lastIndexOf('/')
    let filename: string
    try { filename = decodeURIComponent(lastSlash >= 0 ? parsed.pathname.slice(lastSlash + 1) : '') } catch { filename = parsed.pathname.slice(lastSlash + 1) }
    if (!filename) filename = 'stream'
    const base = `${parsed.origin}${parsed.pathname.slice(0, lastSlash + 1)}`
    const id = createHash('sha1').update(url).digest('hex')
    // 注册表设上限兜底（正常使用远达不到）：超出时淘汰最早登记的条目
    if (!this.proxyTargets.has(id) && this.proxyTargets.size >= 200) {
      const oldest = this.proxyTargets.keys().next().value
      if (oldest) this.proxyTargets.delete(oldest)
    }
    this.proxyTargets.set(id, { url, base, filename, host: parsed.host, referer: target.referer, userAgent: target.userAgent, cookie: target.cookie })
    return `http://127.0.0.1:${this.serverPort}/p/${this.streamToken}/${id}/${encodeURIComponent(filename)}`
  }

  // 本地视频的同目录字幕：收集可挂载的 srt/vtt，同名/同前缀的排前面（最终排序仍由渲染层 rankSubtitles 决定）
  getLocalSubtitles(videoPath: string): TorrentFileInfo[] {
    const dir = dirname(resolve(videoPath))
    let entries: string[]
    try { entries = readdirSync(dir) } catch { return [] }
    const stem = basename(videoPath).replace(/\.[^.]+$/, '').toLowerCase()
    const files: Array<TorrentFileInfo & { priority: number }> = []
    for (const name of entries) {
      if (!isAttachableSubtitle(name)) continue
      const path = resolve(dir, name)
      let size: number
      try { size = statSync(path).size } catch { continue }
      const subStem = name.replace(/\.[^.]+$/, '').toLowerCase()
      const priority = subStem === stem ? 0 : subStem.startsWith(stem) ? 1 : 2
      files.push({ name, path, size, completed: size, type: 'subtitle', localPath: path, priority })
    }
    return files.sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name)).map(({ priority: _priority, ...file }) => file)
  }

  private async refreshStatuses() {
    if (this.refreshing) return
    this.refreshing = true
    try {
      const tick = ++this.pollTick
      // 每 5 拍（约 5 秒）拉一次完整字段（files/bittorrent）与 stopped 历史；其余拍只拉关键标量，
      // 并合并到上一次的完整状态上（见 mergePolledStatus），避免每秒重复传输上千文件/17 个 tracker。
      const full = tick % 5 === 0
      const keys = full ? ARIA_FULL_KEYS : ARIA_FAST_KEYS
      const active = await this.rpc<AriaStatus[]>('tellActive', [keys]).catch(() => null)
      // RPC 无响应计数：进程活着但事件循环卡死（CLOSE_WAIT 堆积）时，连续失败约 10 秒强制重启；
      // exit handler 会自动 respawn 并恢复任务
      if (active === null) {
        this.rpcFailCount++
        if (this.rpcFailCount >= 10 && this.process && !this.destroying) {
          logger.error('aria2', `RPC 连续 ${this.rpcFailCount} 次无响应，强制重启 aria2`)
          this.rpcFailCount = 0
          try { this.process.kill() } catch { /* 进程已退出 */ }
        }
        return
      }
      this.rpcFailCount = 0
      const waiting = await this.rpc<AriaStatus[]>('tellWaiting', [0, 1000, keys]).catch(() => [])
      const stopped = full ? await this.rpc<AriaStatus[]>('tellStopped', [0, 1000, ARIA_FULL_KEYS]).catch(() => []) : []
      // 队列位置：tellWaiting 的返回顺序就是排队位次（aria2 不直接返回 position 字段）
      this.queuePositions.clear()
      waiting.forEach((item, index) => this.queuePositions.set(item.gid, index))
      const prevByGid = new Map<string, AriaStatus>()
      for (const [, item] of this.statuses) prevByGid.set(item.gid, item)
      let polled = [...active, ...waiting, ...stopped]
      // 新出现的 gid（如磁力元数据完成后接管的子任务）：立即补一次完整 tellStatus，文件列表无需等下一个完整拍
      if (!full) {
        const newGids = [...new Set(polled.map((item) => item.gid).filter((gid) => !prevByGid.has(gid)))].slice(0, 20)
        if (newGids.length) {
          const detailed = await Promise.all(newGids.map((gid) => this.rpc<AriaStatus>('tellStatus', [gid, ARIA_FULL_KEYS]).catch(() => null)))
          const byGid = new Map(detailed.filter((item): item is AriaStatus => !!item).map((item) => [item.gid, item]))
          polled = polled.map((item) => byGid.get(item.gid) || item)
        }
      }
      for (const rawStatus of polled) {
        const status = mergePolledStatus(prevByGid.get(rawStatus.gid), rawStatus)
        // aria2 的 tellStatus 不返回 infoHash：磁力任务的哈希来自 URI，后续任务从父任务的 followedBy 反查
        let hash = status.bittorrent?.infoHash?.toLowerCase() || this.gidHashes.get(status.gid)
        if (!hash && status.belongsTo) hash = this.gidHashes.get(status.belongsTo)
        if (!hash) hash = [...this.statuses.entries()].find(([, item]) => item.gid === status.gid)?.[0] || status.gid
        this.gidHashes.set(status.gid, hash)
        for (const childGid of status.followedBy || []) this.gidHashes.set(childGid, hash)
        // metadata 下载任务完成后由后续任务接管展示，避免覆盖真实文件列表
        if (status.followedBy?.length && status.status !== 'active') {
          this.metadataGids.delete(status.gid)
          continue
        }
        if (status.status === 'error') this.metadataGids.delete(status.gid)
        this.applyStatus(hash, status)
      }
      // 清理幽灵拷贝：任务迁移到 hash key 后遗留的旧 gid key 条目
      for (const [key, item] of this.statuses) {
        const mapped = this.gidHashes.get(item.gid)
        if (key === item.gid && mapped && mapped !== item.gid) this.statuses.delete(key)
      }
      // 全局统计（C2）：与状态刷新共用一次轮询周期
      if (this.globalStatListener) {
        const stat = await this.getGlobalStat().catch(() => null)
        if (stat) this.globalStatListener(stat)
      }
    } finally { this.refreshing = false }
  }
  private applyStatus(hash: string, status: AriaStatus) {
    const prev = this.statuses.get(hash)
    this.statuses.set(hash, status)
    const task = this.taskSources.get(hash)
    // 完成边沿检测：做种开启时 aria2 会长期停留在 active，因此用「字节数下满」而不是 status==='complete'
    if (prev && !this.isFinished(prev) && this.isFinished(status) && task && !task.done) {
      task.done = true
      this.persistTasks()
      this.retryCounts.delete(hash.toLowerCase())
      this.completeListener?.(hash, status.bittorrent?.info?.name || this.taskNames.get(hash) || status.info || hash)
    }
    const key = this.taskSources.has(hash) ? hash : this.taskSources.has(hash.toLowerCase()) ? hash.toLowerCase() : ''
    const entry = key ? this.taskSources.get(key)! : undefined
    // 首次到达「下满」时把任务标记为已完整下载，重启恢复时会自动校验复用数据
    if (this.isFinished(status) && entry && !entry.done) {
      entry.done = true
      this.persistTasks()
      logger.info('tasks', `download complete: ${hash}`)
    }
    // 失败自动重试（A8）：仅在错误边沿触发一次，退避后按原来源重新入队
    if (status.status === 'error' && (!prev || prev.status !== 'error')) this.scheduleAutoRetry(hash)
    // 重试/重下/恢复后待恢复的 BT 选择：元数据/文件列表一到就恢复（磁力异步到达的路径）
    if (this.pendingBtRestore.has(hash.toLowerCase()) && !this.pendingRestoreRunning.has(hash.toLowerCase())) void this.applyPendingBtRestore(hash)
    // 内容没有变化时不触发推送，避免渲染层每秒整体重渲染
    if (sameAriaStatus(prev, status)) return
    const listener = this.callbacks.get(hash) || this.callbacks.get(hash.toLowerCase()) || this.globalListener
    if (listener) listener(this.toTorrentStatus(hash, status))
  }

  // 是否已下满（做种中同样算完成）：totalLength 未知（磁力解析中）时不算
  private isFinished(status: AriaStatus) {
    return isFinishedBytes(toNumber(status.completedLength), toNumber(status.totalLength))
  }

  private scheduleAutoRetry(hash: string) {
    const key = hash.toLowerCase()
    if (!this.autoRetry || this.maxRetries <= 0) return
    if (!this.taskSources.has(key) && !this.taskSources.has(hash)) return
    // 已有定时器时不重复自增计数（旧实现会先把 attempt 写高再返回）
    if (this.retryTimers.has(key)) return
    const next = nextRetryAttempt(this.retryCounts.get(key), this.maxRetries)
    if (!next) {
      logger.error('tasks', `${hash} 重试 ${this.maxRetries} 次仍失败，停止自动重试`)
      return
    }
    this.retryCounts.set(key, next.attempt)
    logger.info('tasks', `${hash} 出错，${Math.round(next.delay / 1000)} 秒后自动重试（第 ${next.attempt}/${this.maxRetries} 次）`)
    const timer = setTimeout(() => {
      this.retryTimers.delete(key)
      if (this.destroying) return
      void this.retryTorrent(key).catch((error) => logger.error('tasks', `auto retry failed for ${hash}: ${getErrorMessage(error)}`))
    }, next.delay)
    this.retryTimers.set(key, timer)
  }

  private async refreshGid(gid: string, hash: string, callback?: (status: TorrentStatus) => void): Promise<AriaStatus> { const status = await this.rpc<AriaStatus>('tellStatus', [gid, ARIA_FULL_KEYS]); this.gidHashes.set(gid, hash); if (callback) this.callbacks.set(hash, callback); this.applyStatus(hash, status); return status }
  private async findStatus(infoHash: string) { const hash = infoHash.toLowerCase(); const existing = this.statuses.get(hash); if (existing) return existing; await this.refreshStatuses(); const found = this.statuses.get(hash); if (!found) throw new Error('下载任务不存在'); return found }
  // 就绪判定（B2）：用已存在的 probeRanges（头 1MB + 自适应尾部）和续播点窗口一起判，
  // 不再只看 bytes=0-0（尾部 moov 未下载 / 续播位置未下载会被误报成「格式不支持」）。
  async streamReady(infoHash: string, filePath: string, startOffset = 0): Promise<StreamReadyInfo> {
    const hash = infoHash.toLowerCase()
    const status = this.statuses.get(hash) || this.statuses.get(infoHash)
    const file = status?.files?.find((item) => item.path === filePath || basename(item.path) === filePath)
    if (!status || !file) throw new Error('媒体文件尚未准备完成')
    const fileLength = toNumber(file.length)
    const fileCompleted = toNumber(file.completedLength)
    const bitfield = status.bitfield || ''
    const pieceLength = bitfield ? pieceLengthFromBitfield(bitfield, toNumber(status.totalLength)) : 0
    const totalPieces = pieceLength > 0 ? Math.ceil(toNumber(status.totalLength) / pieceLength) : 0
    const downloadedPieces = bitfield ? countPieces(bitfield) : 0
    // 非 BT（直链/视频站点）：没有 bitfield，以磁盘上文件是否已出现为准（yt-dlp 首帧前路径尚不存在）
    if (!bitfield) {
      let hasData = false
      try { const stat = statSync(resolve(file.path)); hasData = stat.isFile() && stat.size > 0 } catch { /* 文件尚未落盘 */ }
      if (!hasData) return { ready: false, complete: false, fileLength, fileCompleted, downloadedPieces, totalPieces, missing: [{ start: 0, end: Math.max(0, fileLength - 1) }] }
      return { ready: true, complete: fileLength > 0 && fileCompleted >= fileLength, fileLength, fileCompleted, downloadedPieces, totalPieces, missing: [] }
    }
    // 无法判断分片长度 / 已下满：直接就绪
    if (!pieceLength || fileLength <= 0 || fileCompleted >= fileLength) {
      return { ready: true, complete: true, fileLength, fileCompleted, downloadedPieces, totalPieces, missing: [] }
    }
    const files = status.files || []
    const fileOffset = files.filter((item) => Number(item.index) < Number(file.index)).reduce((sum, item) => sum + toNumber(item.length), 0)
    const info = { pieceLength, fileOffset, fileLength }
    const ranges = probeRanges(fileLength, tailPriorityBytes(fileLength, file.path))
    // 续播：把目标位置附近的预读窗口也纳入就绪判定
    const offset = Number.isFinite(startOffset) ? Math.max(0, Math.floor(startOffset)) : 0
    if (offset > 0 && offset < fileLength) {
      ranges.push({ start: offset, end: Math.min(fileLength - 1, offset + DEFAULT_READ_WINDOW - 1) })
    }
    const missing = ranges.filter((range) => range.end >= range.start && !isRangeDownloaded(bitfield, { ...info, rangeStart: range.start, rangeEnd: range.end }))
    const complete = isRangeDownloaded(bitfield, { ...info, rangeStart: 0, rangeEnd: fileLength - 1 })
    return { ready: missing.length === 0, complete, fileLength, fileCompleted, downloadedPieces, totalPieces, missing }
  }

  private toTorrentStatus(hash: string, status: AriaStatus): TorrentStatus {
    const task = this.taskSources.get(hash) || this.taskSources.get(hash.toLowerCase())
    const type: TaskProtocol = task?.type || 'bt'
    const totalSize = toNumber(status.totalLength) || (status.files || []).reduce((sum, file) => sum + toNumber(file.length), 0)
    const downloaded = toNumber(status.completedLength)
    const downloadSpeed = toNumber(status.downloadSpeed)
    // [METADATA] 是 aria2 记录 metadata 下载进度的占位文件，展示出来会让用户误以为解析成功
    // selected 来自 aria2（changeOption 改 select-file 后同步更新）：媒体库据此默认只显示勾选的文件
    const files = filterMetadataPlaceholders((status.files || []).map((file) => ({ name: relative(status.dir || this.dataDir, file.path) || basename(file.path), path: file.path, size: toNumber(file.length), completed: toNumber(file.completedLength), type: getFileType(file.path), selected: file.selected !== 'false' })))
    // 名字优先级：aria2 的 bt 名称 > 磁力 dn= > 已记录名称 > 哈希
    const name = resolveTaskName({
      btName: status.bittorrent?.info?.name,
      magnet: task?.type === 'bt' ? task.source : undefined,
      storedName: this.taskNames.get(hash) || this.taskNames.get(hash.toLowerCase()) || status.info,
      hash
    })
    // 磁力链接只对 BT 任务有意义：直链任务的 key 是 sha1(url)，不是 btih 哈希；
    // 按 (hash,name) 记忆化，避免每秒为每个任务重建含全部 tracker 的长字符串
    let magnetURI = ''
    if (type === 'bt') {
      const cacheKey = `${hash}\u0000${name}`
      const cached = this.magnetCache.get(cacheKey)
      if (cached !== undefined) magnetURI = cached
      else {
        magnetURI = buildMagnetURI(hash, name, this.trackers())
        if (this.magnetCache.size > 500) this.magnetCache.clear()
        this.magnetCache.set(cacheKey, magnetURI)
      }
    }
    // 做种中（aria2 seeder=true 时状态仍是 active）：展示为「已完成」，否则会一直挂在「进行中」
    const state = mapAriaState({ status: status.status, seeder: status.seeder, isMetadata: this.metadataGids.has(status.gid) })
    return { infoHash: hash, name, magnetURI, progress: computeProgress(downloaded, totalSize), downloadSpeed, uploadSpeed: toNumber(status.uploadSpeed), downloaded, totalSize, numPeers: toNumber(status.connections), timeRemaining: computeTimeRemaining(downloaded, totalSize, downloadSpeed), status: state, uploaded: toNumber(status.uploadLength), saveDir: status.dir || '', type, sourceUrl: type === 'bt' ? undefined : task?.source, error: status.errorMessage || (state === 'error' ? '任务出错' : undefined), queuePosition: this.queuePositions.get(status.gid), addedAt: task?.addedAt, done: task?.done, files }
  }

  private handleStream(request: IncomingMessage, response: ServerResponse) {
    let url: URL
    try { url = new URL(request.url || '/', `http://127.0.0.1:${this.serverPort}`) } catch { response.writeHead(400); response.end(); return }
    const cors = { 'access-control-allow-origin': '*' }
    const route = parseStreamRoute(url.pathname)
    // 随机 token 防止本机其它进程或浏览器页面（CSRF/DNS rebinding）读取下载内容；
    // proxy 路由的 token 内嵌在路径里（HLS 相对地址解析会丢 query），其余路由走 query
    if (!tokenMatches(url.searchParams.get('token') || route.token || null, this.streamToken)) { response.writeHead(403); response.end(); return }
    // 渲染层用 fetch 探测数据就绪状态（跨源），需要放行 CORS 预检；安全性由 token 保证
    if (request.method === 'OPTIONS') { response.writeHead(204, { ...CORS_PREFLIGHT }); response.end(); return }
    if (route.kind === 'unknown') { response.writeHead(404, cors); response.end(); return }
    // 兼容播放副本：转码输出在下载目录的 .btviewer-compat 下，走同一套 token 与 Range 逻辑
    if (route.kind === 'compat') { this.serveCompatFile(request, response, route.id, cors); return }
    // 字幕路由：srt 在内存中转成 vtt 后整体返回（字幕文件都很小，无需 Range）
    if (route.kind === 'subtitle') { this.serveSubtitle(response, route.id, route.fileIndex || '', cors); return }
    // 本地媒体路由：注册表内的磁盘文件，媒体走 Range、字幕走 srt→vtt 转换
    if (route.kind === 'local') { this.serveLocalFile(request, response, route.id, cors); return }
    // 远端流代理：回源嗅探到的媒体 URL（回填 Referer/UA/Cookie、透传 Range）
    if (route.kind === 'proxy') { this.serveProxy(request, response, route, cors); return }
    this.serveTaskFile(request, response, route.id, route.fileIndex || '', cors)
  }

  // 任务文件：先按路由找到 aria2 文件记录，再做目录越界检查
  private serveTaskFile(request: IncomingMessage, response: ServerResponse, hash: string, fileIndex: string, cors: Record<string, string>) {
    const status = this.statuses.get(hash)
    if (!status) { response.writeHead(404, cors); response.end('Task not found'); return }
    const file = status.files?.find((item) => item.index === fileIndex)
    if (!file) { response.writeHead(404, cors); response.end('File not found'); return }
    const path = resolve(file.path)
    if (!isWithinRoot(resolve(status.dir || this.dataDir), path)) { response.writeHead(403, cors); response.end(); return }
    // 文件存在不代表请求的字节已经下载：稀疏文件在任一分片完成时就以完整长度出现，
    // 直接返回 206 会让播放器以为数据就绪，随后解码失败（moov 还在没下到的尾部）
    const availability = this.pieceAvailability(status, file, request.headers.range)
    if (availability.ready === false) {
      // 诊断头：播放器控制台只看得到状态码，这里把「为什么还没就绪」和分片进度一起带出来
      response.writeHead(404, {
        ...cors,
        'x-btv-reason': 'piece-not-ready',
        'x-btv-piece-length': String(availability.pieceLength),
        'x-btv-file-offset': String(availability.fileOffset),
        'x-btv-range': request.headers.range || '',
        'x-btv-progress': `${availability.downloadedPieces}/${availability.totalPieces}`,
        'x-btv-file-progress': `${file.completedLength}/${file.length}`
      })
      response.end('Piece not ready')
      return
    }
    // 开放式/整文件请求只放行连续的已下载窗口，回一个更短的 206（Chromium 会继续请求下一段）；
    // 避免只检查头部 512 片就把后面的稀疏空洞当已就绪流出去（B4）
    if (availability.clamp) {
      this.serveFileRange(request, response, path, cors, availability.clamp)
      return
    }
    this.serveFileRange(request, response, path, cors)
  }

  // 判断请求区间是否已下载。BT 任务用 bitfield 精确判断；非 BT 或已完成时直接放行。
  private pieceAvailability(status: AriaStatus, file: AriaFile, rangeHeader?: string): {
    ready: boolean
    pieceLength: number
    fileOffset: number
    downloadedPieces: number
    totalPieces: number
    clamp?: { start: number; end: number }
  } {
    const unknown = { ready: true, pieceLength: 0, fileOffset: 0, downloadedPieces: 0, totalPieces: 0 }
    const bitfield = status.bitfield
    if (!bitfield) return unknown
    if (toNumber(file.completedLength) >= toNumber(file.length)) return unknown
    const pieceLength = pieceLengthFromBitfield(bitfield, toNumber(status.totalLength))
    if (!pieceLength) return unknown
    const files = status.files || []
    const fileOffset = files
      .filter((item) => Number(item.index) < Number(file.index))
      .reduce((sum, item) => sum + toNumber(item.length), 0)
    const fileLength = toNumber(file.length)
    const range = parseByteRange(rangeHeader, fileLength)
    const totalPieces = pieceLength > 0 ? Math.ceil(toNumber(status.totalLength) / pieceLength) : bitfield.length * 4
    const downloadedPieces = countPieces(bitfield)
    if (range.kind === 'empty' || range.kind === 'invalid') return { ...unknown, ready: true, pieceLength, fileOffset, downloadedPieces, totalPieces }
    const window = readyRangeWindow(bitfield, { pieceLength, fileOffset, fileLength, rangeStart: range.start, rangeEnd: range.end }, RANGE_CHECK_WINDOW_BYTES)
    if (!window.ready) return { ready: false, pieceLength, fileOffset, downloadedPieces, totalPieces }
    return { ready: true, pieceLength, fileOffset, downloadedPieces, totalPieces, ...(window.end < range.end ? { clamp: { start: range.start, end: window.end } } : {}) }
  }

  // 字幕：srt 转 vtt 后整段返回（体积小，不做 Range）
  private serveSubtitle(response: ServerResponse, hash: string, fileIndex: string, cors: Record<string, string>) {
    const status = this.statuses.get(hash)
    const file = status?.files?.find((item) => item.index === fileIndex)
    if (!file || !isAttachableSubtitle(file.path)) { response.writeHead(404, cors); response.end('Subtitle not found'); return }
    const path = resolve(file.path)
    if (!isWithinRoot(resolve(status!.dir || this.dataDir), path)) { response.writeHead(403, cors); response.end(); return }
    let body: Buffer
    try { body = Buffer.from(srtToVtt(readFileSync(path, 'utf8')), 'utf8') } catch { response.writeHead(404, cors); response.end('File not ready'); return }
    response.writeHead(200, { ...cors, 'content-type': getMime(path), 'content-length': body.length, 'cache-control': 'no-store' })
    response.end(body)
  }

  // 兼容播放副本：/compat/:id（id 是本次转码会话，只有生成完成才可读）
  private serveCompatFile(request: IncomingMessage, response: ServerResponse, id: string, cors: Record<string, string>) {
    const entry = this.compatFiles.get(id)
    if (!entry || !entry.complete) { response.writeHead(404, cors); response.end('Transcode not ready'); return }
    const path = resolve(entry.path)
    if (!isWithinRoot(resolve(this.effectiveDownloadDir()), path)) { response.writeHead(403, cors); response.end(); return }
    this.serveFileRange(request, response, path, cors)
  }

  // 本地媒体：/local/:id → 注册表里的绝对路径；字幕整体转换返回，媒体走与 /stream 共用的 Range 逻辑
  private serveLocalFile(request: IncomingMessage, response: ServerResponse, id: string, cors: Record<string, string>) {
    const path = this.localMedia.get(id)
    if (!path) { response.writeHead(404, cors); response.end('Local media not registered'); return }
    if (isAttachableSubtitle(path)) {
      let body: Buffer
      try { body = Buffer.from(srtToVtt(readFileSync(path, 'utf8')), 'utf8') } catch { response.writeHead(404, cors); response.end('File not ready'); return }
      response.writeHead(200, { ...cors, 'content-type': getMime(path), 'content-length': body.length, 'cache-control': 'no-store' })
      response.end(body)
      return
    }
    this.serveFileRange(request, response, path, cors)
  }

  // 远端流代理：回源嗅探到的媒体 URL（回填嗅探时的 Referer/UA/Cookie、透传 Range）。
  // 用 Electron net（Chromium 网络栈）而非 Node fetch：自动跟随系统代理设置（Node fetch 直连在
  // 代理环境下不可达），且不受浏览器 fetch 规范对 Referer/Cookie 头的禁改限制；
  // 经本地服务回源同时保持同源（crossorigin 画布不污染，截图/录制可用）。
  // HLS 清单回传前做子资源重写（hls-manifest.ts）：清单内的绝对/根相对引用直连会被 CORS 拦
  // （表现正是「清单能载入、时长显示，但画面不出来」），改写成本地代理地址后分片/密钥也走回源。
  private serveProxy(request: IncomingMessage, response: ServerResponse, route: StreamRoute, cors: Record<string, string>) {
    const target = this.proxyTargets.get(route.id)
    if (!target) { response.writeHead(404, cors); response.end('Proxy target not registered'); return }
    // 上游 URL：/pu 路由用内嵌的完整地址；/p 路由清单自己的文件名原样用注册 URL（保留签名 query），
    // 其余相对后缀按清单所在目录拼接
    const suffix = route.suffix || ''
    const upstreamUrl = route.absoluteUrl || (suffix && suffix !== target.filename ? `${target.base}${encodeURI(suffix.replace(/^\/+/, ''))}` : target.url)
    const headers: Record<string, string> = {}
    if (target.referer) headers.referer = target.referer
    if (target.userAgent) headers['user-agent'] = target.userAgent
    let upstreamHost = ''
    try { upstreamHost = new URL(upstreamUrl).host } catch { /* upstreamUrl 恒为合法 http(s) 地址 */ }
    // Cookie 只回填给注册时的同一主机，避免把签名域的会话 Cookie 带去第三方 CDN
    if (target.cookie && upstreamHost === target.host) headers.cookie = target.cookie
    const range = request.headers.range
    if (range) headers.range = range
    // 清单引用的本地化改写器：纯相对保持原样（本地相对解析天然成立）；与注册目录同源之下转纯相对；
    // 其余（跨目录/跨域 CDN）内嵌完整上游地址生成 /pu 代理地址，回源头仍继承本目标
    const localize = (reference: string): string => {
      if (isRelativeReference(reference)) return reference
      const resolved = resolveReference(reference, upstreamUrl)
      if (!resolved) return reference
      if (resolved.startsWith(target.base)) return resolved.slice(target.base.length)
      return `/pu/${this.streamToken}/${route.id}/${encodeUpstreamUrl(resolved)}`
    }
    let client: ReturnType<typeof net.request>
    try { client = net.request({ method: 'GET', url: upstreamUrl }) } catch (error) {
      logger.warn('proxy', `上游请求创建失败：${getErrorMessage(error)}（${upstreamUrl}）`)
      response.writeHead(502, cors); response.end('Upstream fetch failed'); return
    }
    // 连接阶段限时：15s 没等到响应头视为不可达；正文流式传输不设总时限，由客户端断开兜底中止
    const connectTimer = setTimeout(() => { try { client.abort() } catch { /* 已结束 */ } }, 15000)
    client.on('response', (upstream) => {
      clearTimeout(connectTimer)
      const headersOut: Record<string, string> = { ...cors, 'content-type': 'application/octet-stream' }
      for (const name of ['content-type', 'content-length', 'accept-ranges', 'content-range']) {
        const value = upstream.headers[name]
        if (value) headersOut[name] = Array.isArray(value) ? value.join(', ') : String(value)
      }
      // 清单响应整体缓冲后重写（清单都很小）；已压缩的响应无法按文本重写，只能原样透传（我们不请求压缩，此为兜底）
      const compressed = Boolean(upstream.headers['content-encoding'])
      const isManifest = !compressed && (/mpegurl/i.test(headersOut['content-type'] || '') || /\.m3u8$/i.test(upstreamUrl.split(/[?#]/)[0]))
      if (isManifest) delete headersOut['content-length']
      try { response.writeHead(upstream.statusCode || 502, headersOut) } catch { /* 已断开 */ return }
      upstream.on('error', () => { try { response.destroy() } catch { /* 已断开 */ } })
      // 播放器 seek 会中断上一个请求：中止上游连接，避免挂着的连接堆积
      response.on('close', () => { try { client.abort() } catch { /* 已结束 */ } })
      if (!isManifest) {
        // IncomingMessage 运行时实现 Node Readable 接口（Electron 文档），仅类型未声明
        ;(upstream as unknown as import('stream').Readable).pipe(response)
        return
      }
      const chunks: Buffer[] = []
      upstream.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
      upstream.on('end', () => {
        try { response.end(rewriteHlsManifest(Buffer.concat(chunks).toString('utf8'), localize)) } catch { /* 已断开 */ }
      })
    })
    client.on('error', (error) => {
      clearTimeout(connectTimer)
      logger.warn('proxy', `上游请求失败：${getErrorMessage(error)}（${upstreamUrl}）`)
      if (!response.headersSent) { response.writeHead(502, cors); response.end('Upstream fetch failed') } else { try { response.destroy() } catch { /* 已断开 */ } }
    })
    client.end()
  }
  private serveFileRange(request: IncomingMessage, response: ServerResponse, path: string, cors: Record<string, string>, clamp?: { start: number; end: number }) {
    let size: number
    try { size = statSync(path).size } catch { response.writeHead(404, cors); response.end('File not ready'); return }
    // clamp：只回连续的已下载窗口时，用显式 partial 区间构造 206 Content-Range
    const range = clamp ? { kind: 'partial' as const, start: clamp.start, end: clamp.end } : parseByteRange(request.headers.range, size)
    const result = buildRangeResponse(range, size, path, cors)
    response.writeHead(result.status, result.headers)
    if (!result.body) { response.end(); return }
    const stream = createReadStream(path, { start: result.body.start, end: result.body.end })
    // 播放器 seek 会中断上一个请求：不销毁读流会持续占用文件句柄
    stream.on('error', () => { try { response.destroy() } catch { /* 已断开 */ } })
    response.on('close', () => stream.destroy())
    stream.pipe(response)
  }

  async destroy() {
    // 关窗只停引擎、进程继续驻留（见 main.ts 的 window-all-closed），重复调用要幂等
    if (this.destroying) return
    this.destroying = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    for (const timer of this.retryTimers.values()) clearTimeout(timer)
    this.retryTimers.clear()
    for (const [, child] of this.compatProcs) { try { child.kill() } catch { /* 进程已退出 */ } }
    this.compatProcs.clear()
    this.compatFiles.clear()
    for (const [, child] of this.videoProcs) { try { child.kill() } catch { /* 进程已退出 */ } }
    this.videoProcs.clear()
    if (this.process) {
      const child = this.process
      await new Promise<void>((resolve) => {
        const forceTimer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* 进程已退出 */ } }, 3000)
        child.once('exit', () => { clearTimeout(forceTimer); resolve() })
        child.kill()
      })
    }
    this.server?.close()
    this.server = null
    this.serverPort = 0
    this.statuses.clear(); this.gidHashes.clear(); this.metadataGids.clear(); this.callbacks.clear()
    this.localMedia.clear()
    this.proxyTargets.clear()
    this.process = null
  }
}
export const torrentEngine = new TorrentEngine()
export { base32ToHex, buildMagnetURI, getFileType, infoHashFromMagnet, isUnderRoot, isV2OnlyMagnet, parseMetalink, srtToVtt, stableKey, torrentInfoHash, trackerList, companionSubtitleIndexes, mergeSelectFileIndexes }
