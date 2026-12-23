// 可选 AI 模型：hand = 手势识别（MediaPipe HandLandmarker）；face = 人脸关键点（MediaPipe FaceLandmarker）；sface = 人脸识别特征（ONNX）
export type AiModelId = 'hand' | 'face' | 'sface'
export type AiModelStatus = Record<AiModelId, { installed: boolean; bytes: number }>

export interface TorrentFileInfo {
  name: string
  path: string
  size: number
  // 已下载字节数（任务进行中会随状态刷新增长），用于单文件进度展示
  completed: number
  type: 'video' | 'audio' | 'subtitle' | 'other'
  // 该文件是否被选中下载（aria2 的 select-file）。缺省视为已选，兼容旧的任务记录
  selected?: boolean
  // 本地媒体（不经下载任务，直接播放磁盘文件）：值为文件绝对路径，播放器据此走流服务的 /local 路由
  localPath?: string
  // 远端嗅探源（不经下载任务）：播放器据此走流服务的 /proxy 路由回源播放
  remote?: ProxyTarget & { kind: SniffKind; mimeType?: string }
}

// ── 浏览嗅探（内嵌浏览页 + 实时播放） ──────────────────────────

// 嗅探种类：hls/dash 清单、direct 直链（视频/音频）；unknown 表示判定为非媒体（不收录）
export type SniffKind = 'hls' | 'dash' | 'direct' | 'unknown'

// 嗅探到的媒体条目（主进程 webRequest 捕获后整表推送）
export interface SniffedMedia {
  url: string
  kind: SniffKind
  name: string
  // 响应 content-type（嗅探时捕获，播放源类型兜底用）
  contentType?: string
  // 嗅探时捕获的请求上下文：播放时经 /proxy 回填，绕过 CDN 的 Referer/UA/Cookie 校验
  referer?: string
  userAgent?: string
  cookie?: string
  // 发现该媒体时的页面 URL（溯源展示）
  pageUrl: string
  at: number
  // 媒体时长（秒）。HLS 清单在嗅探后异步拉取解析得出；直链/DASH 暂无
  duration?: number
}

// 浏览页标签条状态（主进程推送；同一浏览会话的标签共用嗅探列表）
export interface BrowseTab { id: string; url: string; title: string; loading: boolean }

// 浏览书签（userData/bookmarks.json 持久化）
export interface Bookmark { id: string; url: string; title: string; addedAt: number }

// 远端流回源目标（/proxy/:id 注册表条目）：媒体 URL + 嗅探时捕获的请求头
export interface ProxyTarget { url: string; referer?: string; userAgent?: string; cookie?: string }

// 浏览视口的窗口内容坐标（渲染层 ResizeObserver 上报，主进程 setBounds 直用；CSS px = DIP）
export interface BrowseBounds { x: number; y: number; width: number; height: number }

// 本地媒体播放的合成任务哈希：进度存储与兼容转码用它复用同一套键，且不会与真实 infoHash 冲突
export const LOCAL_MEDIA_HASH = 'local-media'

// 媒体库里的本地视频引用：只存磁盘文件的绝对路径（不复制文件），随应用持久化
export interface LocalMediaEntry {
  // 文件绝对路径（引用主键，去重/移除都按它）
  path: string
  name: string
  size: number
  type: 'video' | 'audio'
  addedAt: number
  // 列表时现查：文件当前是否不可访问（移动硬盘未挂载/被删除），播放按钮据此禁用
  missing?: boolean
}

export interface MediaCollectionItem {
  type: 'task' | 'local'
  id: string
}

export interface MediaCollection {
  id: string
  name: string
  createdAt: number
  items: MediaCollectionItem[]
}

export type TorrentStatusType = 'parsing' | 'connecting' | 'downloading' | 'seeding' | 'paused' | 'error'

// 任务协议类型：bt（磁力/torrent）、http/ftp（直链）、metalink、video（yt-dlp 视频站点）
export type TaskProtocol = 'bt' | 'http' | 'ftp' | 'metalink' | 'video'

export interface TorrentStatus {
  infoHash: string
  name: string
  magnetURI: string
  progress: number
  downloadSpeed: number
  uploadSpeed: number
  downloaded: number
  totalSize: number
  numPeers: number
  timeRemaining: number
  status: TorrentStatusType
  files: TorrentFileInfo[]
  // 累计上传字节数（用于分享率）
  uploaded: number
  // 任务保存目录
  saveDir: string
  // 任务协议；缺省视为 bt（兼容旧持久化数据）
  type?: TaskProtocol
  // 直链/视频任务的原始 URL（详情展示与复制）
  sourceUrl?: string
  error?: string
  // 排队位次（aria2 只对等待中的任务提供位置）；undefined 表示不是排队状态
  queuePosition?: number
  // 任务加入时间（毫秒）；用于媒体库「最近添加」排序，旧任务可能为空
  addedAt?: number
  // 任务持久化的「已下满」标记（tasks.json 的 done）：文件列表为空时用来区分
  // 「还没解析出文件」与「已完成但文件已不在磁盘」，后者要提示重新下载而不是一直等待
  done?: boolean
}

// 下载任务清单导出条目（tasks.json 的可读投影，用于备份与跨设备迁移）
export interface TaskListEntry {
  hash: string
  source: string
  type: TaskProtocol
  name: string
  done: boolean
  addedAt: number
}

// 任务历史（从下载引擎移除/完成后的留档，补 tasks.json 不存的运行期字段）
export interface TaskHistoryEntry {
  id: string             // infoHash（BT）或 sha1(source)（直链/视频），与 taskSources 键一致
  name: string
  type: TaskProtocol
  source: string         // 磁力或原始链接
  saveDir?: string
  totalSize?: number
  downloaded?: number
  uploaded?: number
  fileCount?: number
  addedAt?: number
  completedAt?: number
  removedAt?: number
  destroy?: boolean      // 移除时是否勾选了删除文件
}

// 媒体评分（键 = mediaCollectionItemKey，即 task:${hash} / local:${path}）
export interface RatingEntry { stars: number; updatedAt: number }

// 智能合集：规则驱动的动态合集（全部规则须同时满足；空 rules 无意义，创建时强制至少一条）
export interface SmartCollectionRules {
  kind?: 'video' | 'audio'            // 媒体类型
  watchState?: 'unfinished'           // 未看完（0 < 进度 < 95%）
  minRating?: number                  // 评分下限（1-5）
  addedWithinDays?: number            // 最近 N 天内添加
  personId?: string                   // 包含某个人物（人物合集的 ID）
}

export interface SmartCollection {
  id: string
  name: string
  createdAt: number
  rules: SmartCollectionRules
}

// 清单导入结果
export interface TaskImportSummary {
  added: number
  skipped: number
  failed: number
  errors: string[]
}

// 下载完成后的动作（C3）：仅在队列全部下载完成时执行
export type PostAction = 'none' | 'openDir' | 'openFile' | 'quit' | 'shutdown' | 'sleep'

// 下载引擎全局统计（C2）：侧边栏与托盘展示实时上下行与任务数
// 边下边播就绪判定（streamReady）：头/尾（moov）/续播窗口是否已下载，以及缺少的字节区间
export interface StreamReadyRange { start: number; end: number }
export interface StreamReadyInfo {
  // 头/尾/续播窗口都就绪，可以挂载播放器
  ready: boolean
  // 整个文件已下载完成
  complete: boolean
  fileLength: number
  fileCompleted: number
  downloadedPieces: number
  totalPieces: number
  missing: StreamReadyRange[]
}

// 起播准备的结果（合并 select-file 并集 + 分片优先级 + unpause 的原子操作）
export interface PreparePlaybackResult {
  applied: boolean
  option: string
  reason?: string
}

export interface GlobalStat {
  downloadSpeed: number
  uploadSpeed: number
  numActive: number
  numWaiting: number
  numStopped: number
}

// 播放列表条目（B4）：同一部剧的集可能分散在多个任务里，因此条目自带任务身份
export interface PlaylistEntry {
  infoHash: string
  file: TorrentFileInfo
  torrentName: string
}

// 片头/片尾标记（B6）：按剧集键记忆，同剧各集共用
export interface SkipMarks {
  introEnd?: number
  outroStart?: number
}

// 兼容播放（B1）：方案与进度
export type CompatMode = 'copy' | 'audio' | 'video'
export interface CompatPlanResult {
  available: boolean
  mode: CompatMode
  reason: string
  durationSeconds: number
  sizeBytes: number
  // 多音轨（Chromium 不支持切轨，只有走兼容转码时才能选择保留哪条）
  audioTracks: CompatAudioTrack[]
}
export interface CompatAudioTrack {
  index: number
  codec: string
  language: string
  title: string
  channels: number
}
export interface CompatProgressEvent {
  id: string
  percent: number
  phase: 'running' | 'done' | 'error'
  mode?: CompatMode
  message?: string
}
export interface CompatStartResult {
  id: string
  mode: CompatMode
  container: 'mp4' | 'webm'
  reason: string
  durationSeconds: number
  outputSize: number
}

// ── 媒体信息（媒体信息面板 / 播放器信息面板） ──────────────────
export interface MediaInfoVideo {
  codec: string
  width: number
  height: number
  fps?: number
  bitRate?: number
  pixFmt?: string
  profile?: string
}
export interface MediaInfoAudio {
  index: number
  codec: string
  channels: number
  channelLayout?: string
  sampleRate?: number
  bitRate?: number
  language?: string
  title?: string
}
export interface MediaInfo {
  // 友好容器名（ffprobe format_name 的逗号列表映射而来）
  container?: string
  // 原始 format_name
  formatName?: string
  durationSeconds: number
  // 总码率 bps
  bitRate?: number
  sizeBytes?: number
  video?: MediaInfoVideo
  audioTracks: MediaInfoAudio[]
  subtitleCount?: number
  title?: string
  artist?: string
  album?: string
}

// 批量添加结果（多链接粘贴 / 多文件拖放）
export interface BatchAddSummary {
  added: number
  bt: number
  failed: number
  errors: string[]
}

// 单个 BT 节点（aria2.getPeers 映射而来，字号已转成数字）
export interface TaskPeer {
  ip: string
  port: number
  downloadSpeed: number
  uploadSpeed: number
  seeder: boolean
  choked: boolean
}

// 下载引擎的网络状态（设置页「网络与连通性」卡片）
export interface EngineNetworkStatus {
  // 用户配置的监听端口；空 = aria2 默认范围
  listenPort: string
  enableDht: boolean
  enablePex: boolean
  enableLpd: boolean
  btEncryption: 'auto' | 'require'
  // 运行中修改了需要重启才生效的选项
  restartRequired: boolean
  running: boolean
  version: string
  // aria2 实际使用的端口
  actualPort: string
}

export type ThemeMode = 'light' | 'dark' | 'system'

// 主题强调色：每个预设在暗色/亮色主题下各有对应色值（见 global.css 的 [data-accent] 规则）
export type ThemeAccent = 'lime' | 'glacier' | 'violet' | 'sunset' | 'sakura' | 'magenta' | 'coral' | 'champagne' | 'mint' | 'mocha' | 'titanium'

// 旧版五色 ID（设置迁移时映射到新预设）
export type LegacyThemeAccent = 'sky' | 'amber' | 'rose'

// 单个明暗模式的外观配置：预设 ID 或自定义 HEX + 氛围强度
// accent 为 'custom' 时颜色取自 customColor；intensity 为 0-100 的氛围百分比
export interface ModeAppearance {
  accent: ThemeAccent | 'custom'
  customColor: string
  intensity: number
}

// Spectrum 完整主题设置；与旧的 theme/themeColor 字段并存，向后兼容旧设置文件
export interface SpectrumThemeSettings {
  version: 1
  // 关闭 perMode 时的共享外观；开启后按当前明暗分别读取 light/dark
  accent: ThemeAccent | 'custom'
  customColor: string
  intensity: number
  perMode: boolean
  light: ModeAppearance
  dark: ModeAppearance
  // 最近使用的自定义颜色（最新在前，最多 8 个）
  recentColors: string[]
  // 播放器使用封面/缩略图动态取色（默认关闭）
  playerDynamicColor: boolean
}

// 界面语言（C6）：默认中文，可切英文
export type Language = 'zh' | 'en'

export interface AppSettings {
  downloadDir?: string
  trackers?: string
  maxConcurrentDownloads?: number
  speedLimit?: string
  // 直链下载：每服务器最大连接数（1-16，缺省 8）
  httpSplit?: number
  // yt-dlp 可执行文件路径；缺省从 PATH 查找
  ytdlpPath?: string
  // yt-dlp 的 cookies 来源浏览器（登录 YouTube 后可解锁高画质）；空则不带 cookies
  ytdlpBrowser?: string
  // 代理地址（http/socks4/socks5），用于直链与视频站点下载；BT/DHT 不走代理
  proxy?: string
  logDir?: string
  theme?: ThemeMode
  // 主题强调色（旧字段：缺省 lime；写入时同步为当前预设，供旧版本兼容读取）
  themeColor?: ThemeAccent
  // Spectrum 主题完整设置（强度、自定义取色、明暗分别记忆、最近颜色、播放器动态取色）
  themeSpectrum?: SpectrumThemeSettings
  // 界面语言（缺省中文）
  language?: Language
  // 关闭窗口时是否隐藏到托盘；缺省视为开启
  closeToTray?: boolean
  // 开机自启（主进程以系统登录项状态回显；系统拒绝登记时会被重置为 false）
  launchOnStartup?: boolean
  // 设置页读取的平台能力：false 表示该开关在当前平台/构建形态下不起作用，应隐藏或禁用而不是假装生效
  capabilities?: { closeToTray: boolean; launchOnStartup: boolean }
  // 下载完成桌面通知；缺省视为开启
  notifyOnComplete?: boolean
  // 注册为系统默认磁力链接处理程序（默认关闭：避免抢掉其它 BT 客户端的关联）
  registerMagnet?: boolean
  // 下载完成后执行的动作（缺省不执行）
  postAction?: PostAction
  // 监听剪贴板：复制到磁力/直链时在应用内提示一键添加（默认关闭，且不会自动开始下载）
  clipboardWatch?: boolean
  // 手势控制（MediaPipe 可选功能）：播放页内用摄像头识别手势，默认关闭；开启前需下载模型
  gestureEnabled?: boolean
  // 人物合集（可选 AI 功能）：后台分析已下载完成的视频，默认关闭；开启前需下载人脸模型
  peopleEnabled?: boolean
  // ── 网络与连通性（aria2 命令行选项，改动需重启下载引擎生效）
  // BT 监听端口；空则使用 aria2 默认范围（6881-6999）
  listenPort?: string
  enableDht?: boolean
  enablePex?: boolean
  enableLpd?: boolean
  // BT 传输加密：auto 允许明文（兼容性最好，默认）；require 强制加密
  btEncryption?: 'auto' | 'require'
  // ── 做种策略（对之后添加的任务生效）
  seedMode?: 'off' | 'ratio' | 'time'
  seedRatio?: number
  seedMinutes?: number
  // 边下边播优化：为 BT 任务预置 head/tail 分片优先，为媒体直链启用顺序分片
  streamPriority?: boolean
  // 启动/恢复 BT 任务时校验已下载数据（关闭时仅在没有 control 文件或重试/重下时校验）
  verifyOnStart?: boolean
  // 失败自动重试与最大次数
  autoRetry?: boolean
  maxRetries?: number
  // 在线字幕（OpenSubtitles）API Key；留空则不启用在线字幕搜索
  opensubtitlesApiKey?: string
}

// 单个媒体文件的观看进度，用于续播
export interface WatchProgress {
  position: number
  duration: number
  updatedAt: number
}

// 进度条雪碧图元数据：url 为 sprite:// 地址，count 格按 columns 列排布，每格 cellWidth×cellHeight
export interface SpriteMeta {
  url: string
  interval: number
  count: number
  columns: number
  rows: number
  cellWidth: number
  cellHeight: number
  duration: number
}

// ── 在线字幕（OpenSubtitles） ────────────────────────────────
export type SubtitleProviderId = 'opensubtitles'

// 字幕候选：v1 只接 OpenSubtitles，provider 字段为后续换源/加源保留
export interface SubtitleCandidate {
  // provider 内的文件 id（OpenSubtitles 的 file_id），下载时回传
  id: string
  provider: SubtitleProviderId
  // API 语言代码（zh-cn / zh-tw / en…）
  language: string
  // 发布名（release），用于展示与集数匹配
  release: string
  // srt / vtt / ass / ssa / unknown
  format: string
  downloads: number
  // 本地缓存命中标记（仅搜索结果与缓存列表返回）
  downloaded?: boolean
}

export interface SubtitleQuery {
  // 清洗后的片名
  title: string
  // 'S01E02'；电影为空
  episode?: string
  // 按偏好顺序排列的语言代码
  language: string[]
}

export interface SubtitleSearchResult {
  // 实际使用的搜索词（用户可编辑）
  query: string
  // 未缓存的候选，已按语言/集数/下载量/格式排序
  candidates: SubtitleCandidate[]
  // 该文件已下载的字幕，按最近使用排序；命中缓存不联网
  cached: SubtitleCandidate[]
}

export interface SubtitleDownloadResult {
  candidate: SubtitleCandidate
  // 主进程直接返回文本，渲染层转 VTT + blob URL 挂载
  text: string
  ext: 'srt' | 'vtt'
  // OpenSubtitles 返回的剩余下载额度（可选）
  remaining?: number
}

export interface IPCResult<T = undefined> {
  success: boolean
  data?: T
  error?: string
  canceled?: boolean
}

export type IPCChannel =
  | 'torrent:add'
  | 'torrent:remove'
  | 'torrent:pause'
  | 'torrent:resume'
  | 'torrent:all-status'
  | 'torrent:get-stream-url'
  | 'media-collections:list'
  | 'media-collections:create'
  | 'media-collections:rename'
  | 'media-collections:remove'
  | 'media-collections:update-items'
  | 'ytdlp:check'
  | 'ytdlp:install'
  | 'ytdlp:update'
  | 'media:info'
  | 'ffmpeg:install'
  | 'dialog:open-file'
