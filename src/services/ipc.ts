import type { AppSettings, BatchAddSummary, Bookmark, BrowseBounds, BrowseTab, CompatPlanResult, CompatProgressEvent, CompatStartResult, EngineNetworkStatus, GlobalStat, IPCResult, LocalMediaEntry, MediaInfo, MediaCollection, MediaCollectionItem, AiModelId, AiModelStatus, PreparePlaybackResult, ProxyTarget, RatingEntry, SmartCollection, SmartCollectionRules, SniffedMedia, SpriteMeta, StreamReadyInfo, SubtitleCandidate, SubtitleDownloadResult, SubtitleSearchResult, TaskHistoryEntry, TaskImportSummary, TaskPeer, TorrentFileInfo, TorrentStatus, WatchProgress } from '../types'
import type { StereoMode } from './stereo3d'
import type { DetectedFaceDraft, FaceView, PersonSummary } from './people'

// capabilities：该平台能否一键安装，决定设置页显示「安装」按钮还是面向普通用户的说明
export interface InstallCapabilities { ytdlp: boolean; ffmpeg: boolean; deno: boolean }
export interface YtdlpCheck { available: boolean; path: string; ffmpegAvailable: boolean; jsRuntime: { name: string; path: string; version?: string } | null; capabilities?: InstallCapabilities }

// 内嵌浏览页当前状态（切回浏览页时恢复标签条、地址栏与嗅探列表）
export interface BrowseState { activeId: string; tabs: BrowseTab[]; list: SniffedMedia[] }

// 运行日志（C5）：主进程解析好的日志行与文件清单
export interface LogEntry { time: string; level: string; tag: string; message: string; raw: string }
export interface LogFileInfo { name: string; size: number; modifiedAt: number }

export interface ElectronAPI {
  minimizeWindow: () => Promise<{ success: boolean }>
  toggleMaximizeWindow: () => Promise<{ success: boolean; maximized?: boolean }>
  closeWindow: () => Promise<{ success: boolean }>
  addTask: (input: string) => Promise<IPCResult<TorrentStatus>>
  checkYtDlp: (customPath?: string) => Promise<IPCResult<YtdlpCheck>>
  installerCapabilities: () => Promise<IPCResult<InstallCapabilities>>
  installYtDlp: () => Promise<IPCResult<string>>
  updateYtDlp: (binaryPath: string) => Promise<IPCResult<string>>
  installFfmpeg: () => Promise<IPCResult<string>>
  installDeno: () => Promise<IPCResult<string>>
  onYtdlpInstallProgress: (callback: (progress: { received: number; total: number }) => void) => () => void
  onFfmpegInstallProgress: (callback: (progress: { received: number; total: number }) => void) => () => void
  onDenoInstallProgress: (callback: (progress: { received: number; total: number }) => void) => () => void
  aiModelStatus: () => Promise<IPCResult<AiModelStatus>>
  installAiModel: (id: AiModelId) => Promise<IPCResult<AiModelStatus>>
  removeAiModel: (id: AiModelId) => Promise<IPCResult<AiModelStatus>>
  onAiModelInstallProgress: (callback: (progress: { received: number; total: number }) => void) => () => void
  peopleSummary: () => Promise<IPCResult<{ people: PersonSummary[]; analyzed: number }>>
  peopleFaces: (personId: string) => Promise<IPCResult<FaceView[]>>
  peopleVideoMap: () => Promise<IPCResult<Record<string, string[]>>>
  peopleNextJob: () => Promise<IPCResult<{ key: string; path: string; duration: number } | null>>
  peopleFrame: (path: string, t: number) => Promise<IPCResult<Uint8Array | null>>
  peopleSubmit: (key: string, duration: number, drafts: DetectedFaceDraft[]) => Promise<IPCResult>
  peopleRename: (personId: string, name: string) => Promise<IPCResult>
  peopleMerge: (fromIds: string[], toId: string) => Promise<IPCResult>
  peopleSplit: (faceIds: string[]) => Promise<IPCResult<string>>
  peopleRemove: (personIds: string[]) => Promise<IPCResult>
  peopleClear: () => Promise<IPCResult>
  onPeopleChanged: (callback: () => void) => () => void
  removeTorrent: (infoHash: string, destroy?: boolean) => Promise<IPCResult>
  pauseTorrent: (infoHash: string) => Promise<IPCResult>
  resumeTorrent: (infoHash: string) => Promise<IPCResult>
  retryTorrent: (infoHash: string) => Promise<IPCResult<TorrentStatus>>
  redownloadTorrent: (infoHash: string) => Promise<IPCResult<TorrentStatus>>
  setTaskSpeedLimit: (infoHash: string, limit: string) => Promise<IPCResult>
  moveTask: (infoHash: string, action: 'top' | 'up' | 'down') => Promise<IPCResult>
  pauseAll: () => Promise<IPCResult<string[]>>
  resumeAll: () => Promise<IPCResult<string[]>>
  prioritizeStream: (infoHash: string, offsetBytes?: number) => Promise<IPCResult<{ applied: boolean; option: string; reason?: string }>>
  // 原子起播准备：合并下发 select-file（并集）+ bt-prioritize-piece 后 unpause，避免活动任务被重启
  preparePlayback: (infoHash: string, options?: { filePath?: string; offsetBytes?: number }) => Promise<IPCResult<PreparePlaybackResult>>
  // 就绪判定：头/尾/续播窗口是否已下载，返回缺少区间与进度
  streamReady: (infoHash: string, filePath: string, startOffset?: number) => Promise<IPCResult<StreamReadyInfo>>
  taskPeers: (infoHash: string) => Promise<IPCResult<TaskPeer[]>>
  taskTrackers: (infoHash: string) => Promise<IPCResult<string[]>>
  networkStatus: () => Promise<IPCResult<EngineNetworkStatus>>
  restartEngine: () => Promise<IPCResult>
  addTasksBatch: (inputs: string[]) => Promise<IPCResult<BatchAddSummary>>
  compatPlan: (infoHash: string, filePath: string, audioIndex?: number) => Promise<IPCResult<CompatPlanResult>>
  mediaInfo: (infoHash: string, filePath: string) => Promise<IPCResult<MediaInfo>>
  compatStart: (infoHash: string, filePath: string, audioIndex?: number) => Promise<IPCResult<CompatStartResult>>
  compatUrl: (id: string) => Promise<IPCResult<string>>
  compatCancel: (id: string) => Promise<IPCResult>
  onCompatProgress: (callback: (event: CompatProgressEvent) => void) => () => void
  exportTasks: () => Promise<IPCResult<{ path: string; count: number }>>
  importTasks: () => Promise<IPCResult<TaskImportSummary>>
  downloadTorrent: (infoHash: string, filePaths?: string[]) => Promise<IPCResult>
  getAllStatuses: () => Promise<TorrentStatus[]>
  getGlobalStat: () => Promise<IPCResult<GlobalStat>>
  getStreamUrl: (infoHash: string, filePath: string) => Promise<string>
  getSubtitleUrl: (infoHash: string, filePath: string) => Promise<string>
  getProgress: (infoHash: string, filePath: string) => Promise<WatchProgress | null>
  setProgress: (infoHash: string, filePath: string, position: number, duration: number) => Promise<void>
  getThumbnails: (keys: string[]) => Promise<IPCResult<Array<string | null>>>
  saveThumbnail: (key: string, dataUrl: string) => Promise<IPCResult>
  getEmbeddedCover: (infoHash: string, filePath: string) => Promise<IPCResult<string | null>>
  saveMediaFile: (defaultName: string, dataUrl: string) => Promise<IPCResult<string>>
  recordBegin: (defaultName: string) => Promise<IPCResult<{ id: string; path: string }>>
  recordAppend: (id: string, chunk: Uint8Array) => Promise<IPCResult>
  recordEnd: (id: string) => Promise<IPCResult<string>>
  recordAbort: (id: string) => Promise<IPCResult>
  getPathForFile: (file: File) => string
  openFile: () => Promise<IPCResult<TorrentStatus>>
  pickLocalMedia: () => Promise<IPCResult<LocalMediaEntry[]>>
  addLocalMedia: (paths: string[]) => Promise<IPCResult<LocalMediaEntry[]>>
  localList: () => Promise<IPCResult<LocalMediaEntry[]>>
  removeLocalMedia: (path: string, deleteFile?: boolean) => Promise<IPCResult<LocalMediaEntry[]>>
  mediaCollectionsList: () => Promise<IPCResult<MediaCollection[]>>
  mediaCollectionCreate: (name: string) => Promise<IPCResult<MediaCollection[]>>
  mediaCollectionRename: (id: string, name: string) => Promise<IPCResult<MediaCollection[]>>
  mediaCollectionRemove: (id: string) => Promise<IPCResult<MediaCollection[]>>
  mediaCollectionUpdateItems: (id: string, items: MediaCollectionItem[], action: 'add' | 'remove') => Promise<IPCResult<MediaCollection[]>>
  taskHistoryList: () => Promise<IPCResult<TaskHistoryEntry[]>>
  taskHistoryClear: () => Promise<IPCResult<TaskHistoryEntry[]>>
  ratingsGet: () => Promise<IPCResult<Record<string, RatingEntry>>>
  ratingsSet: (key: string, stars: number) => Promise<IPCResult<Record<string, RatingEntry>>>
  stereoProbe: (infoHash: string, filePath: string) => Promise<StereoMode | null>
  spriteGet: (infoHash: string, filePath: string) => Promise<IPCResult<SpriteMeta | null>>
  smartCollectionsList: () => Promise<IPCResult<SmartCollection[]>>
  smartCollectionCreate: (name: string, rules: SmartCollectionRules) => Promise<IPCResult<SmartCollection[]>>
  smartCollectionRename: (id: string, name: string) => Promise<IPCResult<SmartCollection[]>>
  smartCollectionRemove: (id: string) => Promise<IPCResult<SmartCollection[]>>
  getLocalMediaUrl: (localPath: string) => Promise<string>
  getLocalSubtitles: (videoPath: string) => Promise<IPCResult<TorrentFileInfo[]>>
  // 在线字幕：搜索结果与缓存列表都不含原始网络错误，下载成功返回文本
  subtitleSearch: (infoHash: string, filePath: string, query?: string) => Promise<IPCResult<SubtitleSearchResult>>
  subtitleDownload: (infoHash: string, filePath: string, candidate: SubtitleCandidate) => Promise<IPCResult<SubtitleDownloadResult>>
  subtitleCached: (infoHash: string, filePath: string) => Promise<IPCResult<SubtitleCandidate[]>>
  pickDownloadDir: () => Promise<IPCResult<string>>
  getSettings: () => Promise<IPCResult<AppSettings>>
  saveSettings: (patch: Partial<AppSettings>) => Promise<IPCResult<AppSettings>>
  openPath: (path: string) => Promise<IPCResult>
  // 在访达/资源管理器中显示文件（限下载与日志目录内）
  showItemInFolder: (path: string) => Promise<IPCResult>
  // 批量检查文件是否存在（限下载目录内）：详情页判断媒体文件是否被移走
  pathsExist: (paths: string[]) => Promise<IPCResult<boolean[]>>
  openExternal: (url: string) => Promise<IPCResult>
  // ── 内嵌浏览 + 媒体嗅探 ──
  browseNavigate: (input: string) => Promise<IPCResult>
  browseNewTab: (url?: string) => Promise<IPCResult>
  browseCloseTab: (id: string) => Promise<IPCResult>
  browseSelectTab: (id: string) => Promise<IPCResult>
  browseBack: () => Promise<IPCResult>
  browseForward: () => Promise<IPCResult>
  browseReload: () => Promise<IPCResult>
  browseStop: () => Promise<IPCResult>
  browseSetBounds: (bounds: BrowseBounds) => Promise<IPCResult>
  browseSetVisible: (visible: boolean) => Promise<IPCResult>
  browseClearSniffed: () => Promise<IPCResult>
  browseGetState: () => Promise<IPCResult<BrowseState>>
  // 嗅探播放的回源代理地址（流服务 /proxy/:id，token 鉴权与 /stream 一致）
  getProxyUrl: (target: ProxyTarget) => Promise<IPCResult<string>>
  // 浏览书签
  bookmarksList: () => Promise<IPCResult<Bookmark[]>>
  bookmarksAdd: (url: string, title: string) => Promise<IPCResult<Bookmark[]>>
  bookmarksRemove: (id: string) => Promise<IPCResult<Bookmark[]>>
  onSniffedMedia: (callback: (list: SniffedMedia[]) => void) => () => void
  // 标签条整表推送（url/title/loading 变化都走这里；地址栏取 activeId 对应项）
  onBrowseTabs: (callback: (state: { tabs: BrowseTab[]; activeId: string }) => void) => () => void
  onStatusUpdate: (callback: (status: TorrentStatus) => void) => () => void
  onOpenInput: (callback: (input: string) => void) => () => void
  onOpenMedia: (callback: (paths: string[]) => void) => () => void
  onGlobalStat: (callback: (stat: GlobalStat) => void) => () => void
  onFocusTask: (callback: (infoHash: string) => void) => () => void
  onClipboardInput: (callback: (input: string) => void) => () => void
  // 原生菜单跳转（macOS 菜单栏「设置…」等），参数是视图名，未知视图由渲染层忽略
  onNavigate: (callback: (view: string) => void) => () => void
  ignoreClipboardInput: (input: string) => Promise<IPCResult>
  listLogs: () => Promise<IPCResult<LogFileInfo[]>>
  readLogs: (maxLines?: number, fileName?: string) => Promise<IPCResult<{ name: string; entries: LogEntry[] }>>
  getDiagnostics: () => Promise<IPCResult<string>>
  // 应用内更新：检查并自动开始下载；状态通过 onUpdateStatus 推送，重启安装走 updateInstall
  updateCheck: () => Promise<IPCResult>
  updateStatus: () => Promise<IPCResult<UpdateStatus>>
  updateInstall: () => Promise<IPCResult>
  onUpdateStatus: (callback: (status: UpdateStatus) => void) => () => void
}

// 应用内更新状态（主进程 → 渲染层事件与状态查询共用）
export interface UpdateStatus {
  state: 'idle' | 'checking' | 'not-available' | 'available' | 'downloading' | 'downloaded' | 'error'
  current: string
  version?: string
  notes?: string
  url?: string
  percent?: number
  transferred?: number
  total?: number
  bytesPerSecond?: number
  message?: string
  // 需要手动打开 Releases 下载（开发模式、Linux deb 等）
  manual?: boolean
  // 已下载完成且可在应用内重启安装
  canInstall?: boolean
}

declare global {
  interface Window {
    electronAPI?: ElectronAPI
  }
}

function getElectronAPI(): ElectronAPI {
  if (!window.electronAPI) {
    throw new Error('BTViewer 运行环境未正确初始化，请重启应用')
  }
  return window.electronAPI
}

export const ipc: ElectronAPI = {
  minimizeWindow: () => getElectronAPI().minimizeWindow(),
  toggleMaximizeWindow: () => getElectronAPI().toggleMaximizeWindow(),
  closeWindow: () => getElectronAPI().closeWindow(),
  addTask: (input) => getElectronAPI().addTask(input),
  checkYtDlp: (customPath) => getElectronAPI().checkYtDlp(customPath),
  installerCapabilities: () => getElectronAPI().installerCapabilities(),
  installYtDlp: () => getElectronAPI().installYtDlp(),
  updateYtDlp: (binaryPath) => getElectronAPI().updateYtDlp(binaryPath),
  installFfmpeg: () => getElectronAPI().installFfmpeg(),
  installDeno: () => getElectronAPI().installDeno(),
  onYtdlpInstallProgress: (callback) => getElectronAPI().onYtdlpInstallProgress(callback),
  onFfmpegInstallProgress: (callback) => getElectronAPI().onFfmpegInstallProgress(callback),
  onDenoInstallProgress: (callback) => getElectronAPI().onDenoInstallProgress(callback),
  aiModelStatus: () => getElectronAPI().aiModelStatus(),
  installAiModel: (id) => getElectronAPI().installAiModel(id),
  removeAiModel: (id) => getElectronAPI().removeAiModel(id),
  onAiModelInstallProgress: (callback) => getElectronAPI().onAiModelInstallProgress(callback),
  peopleSummary: () => getElectronAPI().peopleSummary(),
  peopleFaces: (personId) => getElectronAPI().peopleFaces(personId),
  peopleVideoMap: () => getElectronAPI().peopleVideoMap(),
  peopleNextJob: () => getElectronAPI().peopleNextJob(),
  peopleFrame: (path, t) => getElectronAPI().peopleFrame(path, t),
  peopleSubmit: (key, duration, drafts) => getElectronAPI().peopleSubmit(key, duration, drafts),
  peopleRename: (personId, name) => getElectronAPI().peopleRename(personId, name),
  peopleMerge: (fromIds, toId) => getElectronAPI().peopleMerge(fromIds, toId),
  peopleSplit: (faceIds) => getElectronAPI().peopleSplit(faceIds),
  peopleRemove: (personIds) => getElectronAPI().peopleRemove(personIds),
  peopleClear: () => getElectronAPI().peopleClear(),
  onPeopleChanged: (callback) => getElectronAPI().onPeopleChanged(callback),
  removeTorrent: (infoHash, destroy) => getElectronAPI().removeTorrent(infoHash, destroy),
  pauseTorrent: (infoHash) => getElectronAPI().pauseTorrent(infoHash),
  resumeTorrent: (infoHash) => getElectronAPI().resumeTorrent(infoHash),
  retryTorrent: (infoHash) => getElectronAPI().retryTorrent(infoHash),
  redownloadTorrent: (infoHash) => getElectronAPI().redownloadTorrent(infoHash),
  setTaskSpeedLimit: (infoHash, limit) => getElectronAPI().setTaskSpeedLimit(infoHash, limit),
  moveTask: (infoHash, action) => getElectronAPI().moveTask(infoHash, action),
  pauseAll: () => getElectronAPI().pauseAll(),
  resumeAll: () => getElectronAPI().resumeAll(),
  prioritizeStream: (infoHash, offsetBytes) => getElectronAPI().prioritizeStream(infoHash, offsetBytes),
  preparePlayback: (infoHash, options) => getElectronAPI().preparePlayback(infoHash, options),
  streamReady: (infoHash, filePath, startOffset) => getElectronAPI().streamReady(infoHash, filePath, startOffset),
  taskPeers: (infoHash) => getElectronAPI().taskPeers(infoHash),
  taskTrackers: (infoHash) => getElectronAPI().taskTrackers(infoHash),
  networkStatus: () => getElectronAPI().networkStatus(),
  restartEngine: () => getElectronAPI().restartEngine(),
  addTasksBatch: (inputs) => getElectronAPI().addTasksBatch(inputs),
  compatPlan: (infoHash, filePath, audioIndex) => getElectronAPI().compatPlan(infoHash, filePath, audioIndex),
  mediaInfo: (infoHash, filePath) => getElectronAPI().mediaInfo(infoHash, filePath),
  compatStart: (infoHash, filePath, audioIndex) => getElectronAPI().compatStart(infoHash, filePath, audioIndex),
  compatUrl: (id) => getElectronAPI().compatUrl(id),
  compatCancel: (id) => getElectronAPI().compatCancel(id),
  onCompatProgress: (callback) => getElectronAPI().onCompatProgress(callback),
  exportTasks: () => getElectronAPI().exportTasks(),
  importTasks: () => getElectronAPI().importTasks(),
  downloadTorrent: (infoHash, filePaths) => getElectronAPI().downloadTorrent(infoHash, filePaths),
  getAllStatuses: () => getElectronAPI().getAllStatuses(),
  getGlobalStat: () => getElectronAPI().getGlobalStat(),
  getStreamUrl: (infoHash, filePath) => getElectronAPI().getStreamUrl(infoHash, filePath),
  getSubtitleUrl: (infoHash, filePath) => getElectronAPI().getSubtitleUrl(infoHash, filePath),
  getProgress: (infoHash, filePath) => getElectronAPI().getProgress(infoHash, filePath),
  setProgress: (infoHash, filePath, position, duration) => getElectronAPI().setProgress(infoHash, filePath, position, duration),
  getThumbnails: (keys) => getElectronAPI().getThumbnails(keys),
  saveThumbnail: (key, dataUrl) => getElectronAPI().saveThumbnail(key, dataUrl),
  getEmbeddedCover: (infoHash, filePath) => getElectronAPI().getEmbeddedCover(infoHash, filePath),
  saveMediaFile: (defaultName, dataUrl) => getElectronAPI().saveMediaFile(defaultName, dataUrl),
  recordBegin: (defaultName) => getElectronAPI().recordBegin(defaultName),
  recordAppend: (id, chunk) => getElectronAPI().recordAppend(id, chunk),
  recordEnd: (id) => getElectronAPI().recordEnd(id),
  recordAbort: (id) => getElectronAPI().recordAbort(id),
  getPathForFile: (file) => getElectronAPI().getPathForFile(file),
  openFile: () => getElectronAPI().openFile(),
  pickLocalMedia: () => getElectronAPI().pickLocalMedia(),
  addLocalMedia: (paths) => getElectronAPI().addLocalMedia(paths),
  localList: () => getElectronAPI().localList(),
  removeLocalMedia: (path, deleteFile) => getElectronAPI().removeLocalMedia(path, deleteFile),
  mediaCollectionsList: () => getElectronAPI().mediaCollectionsList(),
  mediaCollectionCreate: (name) => getElectronAPI().mediaCollectionCreate(name),
  mediaCollectionRename: (id, name) => getElectronAPI().mediaCollectionRename(id, name),
  mediaCollectionRemove: (id) => getElectronAPI().mediaCollectionRemove(id),
  mediaCollectionUpdateItems: (id, items, action) => getElectronAPI().mediaCollectionUpdateItems(id, items, action),
  taskHistoryList: () => getElectronAPI().taskHistoryList(),
  taskHistoryClear: () => getElectronAPI().taskHistoryClear(),
  ratingsGet: () => getElectronAPI().ratingsGet(),
  ratingsSet: (key, stars) => getElectronAPI().ratingsSet(key, stars),
  stereoProbe: (infoHash, filePath) => getElectronAPI().stereoProbe(infoHash, filePath),
  spriteGet: (infoHash, filePath) => getElectronAPI().spriteGet(infoHash, filePath),
  smartCollectionsList: () => getElectronAPI().smartCollectionsList(),
  smartCollectionCreate: (name, rules) => getElectronAPI().smartCollectionCreate(name, rules),
  smartCollectionRename: (id, name) => getElectronAPI().smartCollectionRename(id, name),
  smartCollectionRemove: (id) => getElectronAPI().smartCollectionRemove(id),
  getLocalMediaUrl: (localPath) => getElectronAPI().getLocalMediaUrl(localPath),
  getLocalSubtitles: (videoPath) => getElectronAPI().getLocalSubtitles(videoPath),
  subtitleSearch: (infoHash, filePath, query) => getElectronAPI().subtitleSearch(infoHash, filePath, query),
  subtitleDownload: (infoHash, filePath, candidate) => getElectronAPI().subtitleDownload(infoHash, filePath, candidate),
  subtitleCached: (infoHash, filePath) => getElectronAPI().subtitleCached(infoHash, filePath),
  pickDownloadDir: () => getElectronAPI().pickDownloadDir(),
  getSettings: () => getElectronAPI().getSettings(),
  saveSettings: (patch) => getElectronAPI().saveSettings(patch),
  openPath: (path) => getElectronAPI().openPath(path),
  showItemInFolder: (path) => getElectronAPI().showItemInFolder(path),
  pathsExist: (paths) => getElectronAPI().pathsExist(paths),
  openExternal: (url) => getElectronAPI().openExternal(url),
  browseNavigate: (input) => getElectronAPI().browseNavigate(input),
  browseNewTab: (url) => getElectronAPI().browseNewTab(url),
  browseCloseTab: (id) => getElectronAPI().browseCloseTab(id),
  browseSelectTab: (id) => getElectronAPI().browseSelectTab(id),
  browseBack: () => getElectronAPI().browseBack(),
  browseForward: () => getElectronAPI().browseForward(),
  browseReload: () => getElectronAPI().browseReload(),
  browseStop: () => getElectronAPI().browseStop(),
  browseSetBounds: (bounds) => getElectronAPI().browseSetBounds(bounds),
  browseSetVisible: (visible) => getElectronAPI().browseSetVisible(visible),
  browseClearSniffed: () => getElectronAPI().browseClearSniffed(),
  browseGetState: () => getElectronAPI().browseGetState(),
  getProxyUrl: (target) => getElectronAPI().getProxyUrl(target),
  bookmarksList: () => getElectronAPI().bookmarksList(),
  bookmarksAdd: (url, title) => getElectronAPI().bookmarksAdd(url, title),
  bookmarksRemove: (id) => getElectronAPI().bookmarksRemove(id),
  onSniffedMedia: (callback) => getElectronAPI().onSniffedMedia(callback),
  onBrowseTabs: (callback) => getElectronAPI().onBrowseTabs(callback),
  onStatusUpdate: (callback) => getElectronAPI().onStatusUpdate(callback),
  onOpenInput: (callback) => getElectronAPI().onOpenInput(callback),
  onOpenMedia: (callback) => getElectronAPI().onOpenMedia(callback),
  onGlobalStat: (callback) => getElectronAPI().onGlobalStat(callback),
  onFocusTask: (callback) => getElectronAPI().onFocusTask(callback),
  onClipboardInput: (callback) => getElectronAPI().onClipboardInput(callback),
  onNavigate: (callback) => getElectronAPI().onNavigate(callback),
  ignoreClipboardInput: (input) => getElectronAPI().ignoreClipboardInput(input),
  listLogs: () => getElectronAPI().listLogs(),
  readLogs: (maxLines, fileName) => getElectronAPI().readLogs(maxLines, fileName),
  getDiagnostics: () => getElectronAPI().getDiagnostics(),
  updateCheck: () => getElectronAPI().updateCheck(),
  updateStatus: () => getElectronAPI().updateStatus(),
  updateInstall: () => getElectronAPI().updateInstall(),
  onUpdateStatus: (callback) => getElectronAPI().onUpdateStatus(callback)
}
