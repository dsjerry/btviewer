import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { BrowseBounds, ProxyTarget, SmartCollectionRules, SniffedMedia } from '../src/types'
// 类型单一来源：接口定义在 src/services/ipc.ts，这里注解后方法签名不匹配会在编译期暴露
import type { ElectronAPI, UpdateStatus } from '../src/services/ipc'
import type { AiModelId, CompatProgressEvent, GlobalStat, TorrentStatus } from '../src/types'
import type { DetectedFaceDraft } from '../src/services/people'

const electronAPI: ElectronAPI = {
  minimizeWindow: () => ipcRenderer.invoke('window:minimize'),
  toggleMaximizeWindow: () => ipcRenderer.invoke('window:toggle-maximize'),
  closeWindow: () => ipcRenderer.invoke('window:close'),
  addTask: (input: string) => ipcRenderer.invoke('torrent:add', input),
  checkYtDlp: (customPath?: string) => ipcRenderer.invoke('ytdlp:check', customPath),
  installerCapabilities: () => ipcRenderer.invoke('installer:capabilities'),
  installYtDlp: () => ipcRenderer.invoke('ytdlp:install'),
  updateYtDlp: (binaryPath: string) => ipcRenderer.invoke('ytdlp:update', binaryPath),
  installFfmpeg: () => ipcRenderer.invoke('ffmpeg:install'),
  installDeno: () => ipcRenderer.invoke('deno:install'),
  onYtdlpInstallProgress: (callback: (progress: { received: number; total: number }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => callback(payload as { received: number; total: number })
    ipcRenderer.on('ytdlp:install-progress', listener)
    return () => ipcRenderer.removeListener('ytdlp:install-progress', listener)
  },
  onFfmpegInstallProgress: (callback: (progress: { received: number; total: number }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => callback(payload as { received: number; total: number })
    ipcRenderer.on('ffmpeg:install-progress', listener)
    return () => ipcRenderer.removeListener('ffmpeg:install-progress', listener)
  },
  onDenoInstallProgress: (callback: (progress: { received: number; total: number }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => callback(payload as { received: number; total: number })
    ipcRenderer.on('deno:install-progress', listener)
    return () => ipcRenderer.removeListener('deno:install-progress', listener)
  },
  aiModelStatus: () => ipcRenderer.invoke('models:status'),
  installAiModel: (id: AiModelId) => ipcRenderer.invoke('models:install', id),
  removeAiModel: (id: AiModelId) => ipcRenderer.invoke('models:remove', id),
  onAiModelInstallProgress: (callback: (progress: { received: number; total: number }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => callback(payload as { received: number; total: number })
    ipcRenderer.on('models:install-progress', listener)
    return () => ipcRenderer.removeListener('models:install-progress', listener)
  },
  peopleSummary: () => ipcRenderer.invoke('people:summary'),
  peopleFaces: (personId: string) => ipcRenderer.invoke('people:faces', personId),
  peopleVideoMap: () => ipcRenderer.invoke('people:video-map'),
  peopleNextJob: () => ipcRenderer.invoke('people:next-job'),
  peopleFrame: (path: string, t: number) => ipcRenderer.invoke('people:frame', path, t),
  peopleSubmit: (key: string, duration: number, drafts: DetectedFaceDraft[]) => ipcRenderer.invoke('people:submit', key, duration, drafts),
  peopleRename: (personId: string, name: string) => ipcRenderer.invoke('people:rename', personId, name),
  peopleMerge: (fromIds: string[], toId: string) => ipcRenderer.invoke('people:merge', fromIds, toId),
  peopleSplit: (faceIds: string[]) => ipcRenderer.invoke('people:split', faceIds),
  peopleRemove: (personIds: string[]) => ipcRenderer.invoke('people:remove', personIds),
  peopleClear: () => ipcRenderer.invoke('people:clear'),
  onPeopleChanged: (callback: () => void) => {
    const listener = () => callback()
    ipcRenderer.on('people:changed', listener)
    return () => ipcRenderer.removeListener('people:changed', listener)
  },
  removeTorrent: (infoHash: string, destroy = false) => ipcRenderer.invoke('torrent:remove', infoHash, destroy),
  pauseTorrent: (infoHash: string) => ipcRenderer.invoke('torrent:pause', infoHash),
  resumeTorrent: (infoHash: string) => ipcRenderer.invoke('torrent:resume', infoHash),
  retryTorrent: (infoHash: string) => ipcRenderer.invoke('torrent:retry', infoHash),
  redownloadTorrent: (infoHash: string) => ipcRenderer.invoke('torrent:redownload', infoHash),
  setTaskSpeedLimit: (infoHash: string, limit: string) => ipcRenderer.invoke('torrent:set-speed-limit', infoHash, limit),
  moveTask: (infoHash: string, action: 'top' | 'up' | 'down') => ipcRenderer.invoke('torrent:move', infoHash, action),
  pauseAll: () => ipcRenderer.invoke('torrent:pause-all'),
  resumeAll: () => ipcRenderer.invoke('torrent:resume-all'),
  prioritizeStream: (infoHash: string, offsetBytes?: number) => ipcRenderer.invoke('torrent:prioritize-stream', infoHash, offsetBytes),
  preparePlayback: (infoHash: string, options?: { filePath?: string; offsetBytes?: number }) => ipcRenderer.invoke('torrent:prepare-playback', infoHash, options), 
  streamReady: (infoHash: string, filePath: string, startOffset?: number) => ipcRenderer.invoke('torrent:stream-ready', infoHash, filePath, startOffset),
  taskPeers: (infoHash: string) => ipcRenderer.invoke('torrent:peers', infoHash),
  taskTrackers: (infoHash: string) => ipcRenderer.invoke('torrent:trackers', infoHash),
  networkStatus: () => ipcRenderer.invoke('engine:network-status'),
  restartEngine: () => ipcRenderer.invoke('engine:restart'),
  addTasksBatch: (inputs: string[]) => ipcRenderer.invoke('torrent:add-batch', inputs),
  compatPlan: (infoHash: string, filePath: string, audioIndex?: number) => ipcRenderer.invoke('media:compat-plan', infoHash, filePath, audioIndex),
  mediaInfo: (infoHash: string, filePath: string) => ipcRenderer.invoke('media:info', infoHash, filePath),
  compatStart: (infoHash: string, filePath: string, audioIndex?: number) => ipcRenderer.invoke('media:compat-start', infoHash, filePath, audioIndex),
  compatUrl: (id: string) => ipcRenderer.invoke('media:compat-url', id),
  compatCancel: (id: string) => ipcRenderer.invoke('media:compat-cancel', id),
  onCompatProgress: (callback: (event: CompatProgressEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => callback(payload as CompatProgressEvent)
    ipcRenderer.on('media:compat-progress', listener)
    return () => ipcRenderer.removeListener('media:compat-progress', listener)
  },
  exportTasks: () => ipcRenderer.invoke('tasks:export'),
  importTasks: () => ipcRenderer.invoke('tasks:import'),
  downloadTorrent: (infoHash: string, filePaths?: string[]) => ipcRenderer.invoke('torrent:download', infoHash, filePaths),
  getAllStatuses: () => ipcRenderer.invoke('torrent:all-status'),
  getGlobalStat: () => ipcRenderer.invoke('torrent:global-stat'),
  getStreamUrl: (infoHash: string, filePath: string) => ipcRenderer.invoke('torrent:get-stream-url', infoHash, filePath),
  getSubtitleUrl: (infoHash: string, filePath: string) => ipcRenderer.invoke('torrent:get-subtitle-url', infoHash, filePath),
  getProgress: (infoHash: string, filePath: string) => ipcRenderer.invoke('progress:get', infoHash, filePath),
  setProgress: (infoHash: string, filePath: string, position: number, duration: number) => ipcRenderer.invoke('progress:set', infoHash, filePath, position, duration),
  getThumbnails: (keys: string[]) => ipcRenderer.invoke('thumbs:get', keys),
  saveThumbnail: (key: string, dataUrl: string) => ipcRenderer.invoke('thumbs:set', key, dataUrl),
  getEmbeddedCover: (infoHash: string, filePath: string) => ipcRenderer.invoke('thumbs:cover', infoHash, filePath),
  saveMediaFile: (defaultName: string, dataUrl: string) => ipcRenderer.invoke('media:save', defaultName, dataUrl),
  recordBegin: (defaultName: string) => ipcRenderer.invoke('media:record-begin', defaultName),
  recordAppend: (id: string, chunk: Uint8Array) => ipcRenderer.invoke('media:record-append', id, chunk),
  recordEnd: (id: string) => ipcRenderer.invoke('media:record-end', id),
  recordAbort: (id: string) => ipcRenderer.invoke('media:record-abort', id),
  getPathForFile: (file: File) => webUtils.getPathForFile(file),
  openFile: () => ipcRenderer.invoke('dialog:open-file'),
  pickLocalMedia: () => ipcRenderer.invoke('local:pick'),
  addLocalMedia: (paths: string[]) => ipcRenderer.invoke('local:add-paths', paths),
  localList: () => ipcRenderer.invoke('local:list'),
  removeLocalMedia: (path: string, deleteFile = false) => ipcRenderer.invoke('local:remove', path, deleteFile),
  mediaCollectionsList: () => ipcRenderer.invoke('media-collections:list'),
  taskHistoryList: () => ipcRenderer.invoke('task-history:list'),
  taskHistoryClear: () => ipcRenderer.invoke('task-history:clear'),
  ratingsGet: () => ipcRenderer.invoke('ratings:get'),
  ratingsSet: (key: string, stars: number) => ipcRenderer.invoke('ratings:set', key, stars),
  stereoProbe: (infoHash: string, filePath: string) => ipcRenderer.invoke('stereo:probe', infoHash, filePath),
  spriteGet: (infoHash: string, filePath: string) => ipcRenderer.invoke('sprite:get', infoHash, filePath),
  smartCollectionsList: () => ipcRenderer.invoke('smart-collections:list'),
  smartCollectionCreate: (name: string, rules: SmartCollectionRules) => ipcRenderer.invoke('smart-collections:create', name, rules),
  smartCollectionRename: (id: string, name: string) => ipcRenderer.invoke('smart-collections:rename', id, name),
  smartCollectionRemove: (id: string) => ipcRenderer.invoke('smart-collections:remove', id),
  mediaCollectionCreate: (name: string) => ipcRenderer.invoke('media-collections:create', name),
  mediaCollectionRename: (id: string, name: string) => ipcRenderer.invoke('media-collections:rename', id, name),
  mediaCollectionRemove: (id: string) => ipcRenderer.invoke('media-collections:remove', id),
  mediaCollectionUpdateItems: (id: string, items: { type: 'task' | 'local'; id: string }[], action: 'add' | 'remove') => ipcRenderer.invoke('media-collections:update-items', id, items, action),
  getLocalMediaUrl: (localPath: string) => ipcRenderer.invoke('local:media-url', localPath),
  getLocalSubtitles: (videoPath: string) => ipcRenderer.invoke('local:subtitles', videoPath),
  subtitleSearch: (infoHash: string, filePath: string, query?: string) => ipcRenderer.invoke('subtitle:search', infoHash, filePath, query),
  subtitleDownload: (infoHash: string, filePath: string, candidate: Parameters<ElectronAPI['subtitleDownload']>[2]) => ipcRenderer.invoke('subtitle:download', infoHash, filePath, candidate),
  subtitleCached: (infoHash: string, filePath: string) => ipcRenderer.invoke('subtitle:cached', infoHash, filePath),
  pickDownloadDir: () => ipcRenderer.invoke('dialog:pick-download-dir'),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (patch: Record<string, unknown>) => ipcRenderer.invoke('settings:set', patch),
  openPath: (path: string) => ipcRenderer.invoke('shell:open-path', path),
  showItemInFolder: (path: string) => ipcRenderer.invoke('shell:show-item', path),
  pathsExist: (paths: string[]) => ipcRenderer.invoke('fs:paths-exist', paths),
  openExternal: (url: string) => ipcRenderer.invoke('shell:open-external', url),
  // ── 内嵌浏览 + 媒体嗅探 ──
  browseNavigate: (input: string) => ipcRenderer.invoke('browse:navigate', input),
  browseNewTab: (url?: string) => ipcRenderer.invoke('browse:new-tab', url),
  browseCloseTab: (id: string) => ipcRenderer.invoke('browse:close-tab', id),
  browseSelectTab: (id: string) => ipcRenderer.invoke('browse:select-tab', id),
  browseBack: () => ipcRenderer.invoke('browse:back'),
  browseForward: () => ipcRenderer.invoke('browse:forward'),
  browseReload: () => ipcRenderer.invoke('browse:reload'),
  browseStop: () => ipcRenderer.invoke('browse:stop'),
  browseSetBounds: (bounds: BrowseBounds) => ipcRenderer.invoke('browse:set-bounds', bounds),
  browseSetVisible: (visible: boolean) => ipcRenderer.invoke('browse:set-visible', visible),
  browseClearSniffed: () => ipcRenderer.invoke('browse:clear-sniffed'),
  browseGetState: () => ipcRenderer.invoke('browse:get-state'),
  getProxyUrl: (target: ProxyTarget) => ipcRenderer.invoke('media:proxy-url', target),
  bookmarksList: () => ipcRenderer.invoke('bookmarks:list'),
  bookmarksAdd: (url: string, title: string) => ipcRenderer.invoke('bookmarks:add', url, title),
  bookmarksRemove: (id: string) => ipcRenderer.invoke('bookmarks:remove', id),
  onSniffedMedia: (callback: (list: SniffedMedia[]) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => callback(Array.isArray(payload) ? (payload as SniffedMedia[]) : [])
    ipcRenderer.on('browse:sniffed', listener)
    return () => ipcRenderer.removeListener('browse:sniffed', listener)
  },
  onBrowseTabs: (callback: (state: { tabs: { id: string; url: string; title: string; loading: boolean }[]; activeId: string }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => {
      const state = payload as { tabs?: unknown; activeId?: unknown } | null
      const tabs = Array.isArray(state?.tabs) ? (state?.tabs as { id: string; url: string; title: string; loading: boolean }[]) : []
      callback({ tabs, activeId: String(state?.activeId ?? '') })
    }
    ipcRenderer.on('browse:tabs', listener)
    return () => ipcRenderer.removeListener('browse:tabs', listener)
  },
  onStatusUpdate: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, status: unknown) => callback(status as TorrentStatus)
    ipcRenderer.on('torrent:status-update', listener)
    return () => ipcRenderer.removeListener('torrent:status-update', listener)
  },
  // 外部输入（双击种子 / 点磁力链接 / 二次启动命令行）
  onOpenInput: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, input: unknown) => callback(String(input ?? ''))
    ipcRenderer.on('app:open-input', listener)
    return () => ipcRenderer.removeListener('app:open-input', listener)
  },
  // Finder「打开方式」/ 双击视频音频：主进程批量推送媒体路径
  onOpenMedia: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, paths: unknown) => callback(Array.isArray(paths) ? paths.map((p) => String(p ?? '')).filter(Boolean) : [])
    ipcRenderer.on('app:open-media', listener)
    return () => ipcRenderer.removeListener('app:open-media', listener)
  },
  // 全局统计推送（侧边栏速度）
  onGlobalStat: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, stat: unknown) => callback(stat as GlobalStat)
    ipcRenderer.on('torrent:global-stat-update', listener)
    return () => ipcRenderer.removeListener('torrent:global-stat-update', listener)
  },
  // 点系统通知跳转到对应任务
  onFocusTask: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, hash: unknown) => callback(String(hash ?? ''))
    ipcRenderer.on('app:focus-task', listener)
    return () => ipcRenderer.removeListener('app:focus-task', listener)
  },
  // 剪贴板检测到链接（仅提示，不自动下载）
  onClipboardInput: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, input: unknown) => callback(String(input ?? ''))
    ipcRenderer.on('app:clipboard-input', listener)
    return () => ipcRenderer.removeListener('app:clipboard-input', listener)
  },
  // 原生菜单（macOS 菜单栏）跳转视图
  onNavigate: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, view: unknown) => callback(String(view ?? ''))
    ipcRenderer.on('app:navigate', listener)
    return () => ipcRenderer.removeListener('app:navigate', listener)
  },
  ignoreClipboardInput: (input: string) => ipcRenderer.invoke('clipboard:ignore', input),
  listLogs: () => ipcRenderer.invoke('logs:list'),
  readLogs: (maxLines?: number, fileName?: string) => ipcRenderer.invoke('logs:read', maxLines, fileName),
  getDiagnostics: () => ipcRenderer.invoke('diagnostics:get'),
  updateCheck: () => ipcRenderer.invoke('update:check'),
  updateStatus: () => ipcRenderer.invoke('update:status'),
  updateInstall: () => ipcRenderer.invoke('update:install'),
  onUpdateStatus: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => callback(payload as UpdateStatus)
    ipcRenderer.on('update:status', listener)
    return () => ipcRenderer.removeListener('update:status', listener)
  }
}

contextBridge.exposeInMainWorld('electronAPI', electronAPI)
