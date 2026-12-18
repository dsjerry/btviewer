import { app, BrowserWindow, ipcMain, dialog, Menu, shell, nativeTheme, Tray, Notification, clipboard, net, protocol } from 'electron'
import { basename, join, resolve } from 'path'
import { pathToFileURL } from 'url'
import { spawn } from 'child_process'
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { randomUUID } from 'crypto'
import { torrentEngine } from './engine/torrent-engine'
import { browseController } from './browse/browse-view'
import { addBookmark, listBookmarks, removeBookmark } from './browse/bookmarks'
import { getProgress, setProgress } from './stores/progress-store'
import { getThumbnails, saveThumbnail } from './stores/thumbnail-store'
import { loadSettings, saveSettings } from './stores/settings'
import { getFileType, isUnderRoot, resolveAria2Binary } from './engine/torrent-engine'
import { addLocalMediaEntries, listLocalMedia, removeLocalMedia } from './stores/local-media'
import { createMediaCollection, listMediaCollections, removeMediaCollection, renameMediaCollection, updateMediaCollectionMembership } from './stores/media-collections'
import { collectLaunchInputs, collectMediaLaunchInputs } from './infra/launch-inputs'
import { clearTaskHistory, listTaskHistory, recordTaskHistory, type TaskHistoryDraft } from './stores/task-history'
import { listRatings, setRating } from './stores/ratings'
import { pruneSprites, spriteDir } from './stores/sprite-store'
import { createSmartCollection, listSmartCollections, removeSmartCollection, renameSmartCollection } from './stores/smart-collections'
import { cachedSubtitles, downloadSubtitle, searchSubtitles, subtitleErrorCode } from './subtitles/service'
import { pruneSubtitles } from './subtitles/store'
import type { SmartCollectionRules } from '../src/types'
import { planPostAction } from './infra/post-action'
import { createClipboardWatcher } from './infra/clipboard-watch'
import { formatSpeed } from '../src/services/task-meta'
import { detectBinary, detectJsRuntime, clearDetectCache } from './ytdlp/ytdlp-engine'
import { downloadYtDlp, downloadFfmpeg, downloadDeno, updateYtDlp, seedBundledMedia, installDir, installCapabilities } from './ytdlp/ytdlp-installer'
import { aiModelStatus, aiModelsDir, aiRuntimeDir, downloadModel, removeModel, resolveAiAsset } from './infra/ai-models'
import { clearPeopleData, extractAnalysisFrame, mergePersonsInto, nextAnalysisJob, peopleFacesOf, peopleSummary, peopleVideoMap, removePersonsById, renamePersonById, splitPersonFaces, submitAnalysis } from './stores/people-store'
import { logger, listLogFiles, readLogTail } from './infra/logger'
import { defaultDownloadDir, legacyDownloadDir, moveDirContents, resolveDownloadDir } from './infra/download-dir'
import { buildDiagnostics } from './infra/diagnostics'
import { isNewerVersion, parseLatestRelease } from './infra/update-check'
import type { AiModelId, AppSettings, BrowseBounds, GlobalStat, LocalMediaEntry, MediaCollectionItem, ProxyTarget, TorrentStatus } from '../src/types'
import type { DetectedFaceDraft } from '../src/services/people'

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let isQuitting = false
const isDev = !app.isPackaged

// 单实例：第二次启动（双击种子 / 点磁力 / 重复点图标）只把输入交给已有实例后退出，
// 否则会有多个 aria2 进程、多份 tasks.json 互相打架。
// `--diagnostics` 是只读的诊断输出，不参与单实例协商（出问题时任何实例都能生成）
const isDiagnosticsRun = process.argv.includes('--diagnostics')
const hasSingleInstanceLock = isDiagnosticsRun ? false : app.requestSingleInstanceLock()
if (!hasSingleInstanceLock && !isDiagnosticsRun) {
  logger.info('launch', `已有实例在运行，退出并把输入交给它：${process.argv.slice(1).join(' ')}`)
  app.quit()
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// 本地媒体路径 → 媒体库引用条目（对话框导入与拖放导入共用一套过滤；只收视频/音频）
const toLocalMediaEntry = (path: string): LocalMediaEntry | null => {
  let size: number
  try { size = statSync(path).size } catch { return null }
  const type = getFileType(path)
  if ((type !== 'video' && type !== 'audio') || !size) return null
  return { name: basename(path), path, size, type, addedAt: Date.now() }
}

// 原生控件（对话框、菜单）跟随设置的主题；非法值回退为跟随系统
function applyNativeTheme(theme?: string) {
  nativeTheme.themeSource = theme === 'light' || theme === 'dark' ? theme : 'system'
}

// 开机自启写系统登录项；--hidden 配合静默启动。
// macOS 走登录项（10.13+ 的 SMAppService 需要已签名且位于 /Applications），用 openAsHidden 而不是
// path/args 传参——mac 上给登录项塞自定义 argv 不生效；Windows 仍用 arguments 附带 --hidden。
function applyLoginItem(enabled: boolean) {
  if (process.platform === 'darwin') {
    app.setLoginItemSettings({ openAtLogin: enabled, openAsHidden: enabled })
    return
  }
  app.setLoginItemSettings({ openAtLogin: enabled, path: process.execPath, args: ['--hidden'] })
}

// 系统实际是否登记了登录项：setLoginItemSettings 失败时不抛错（mac 未签名/未放进应用程序目录时
// 会被系统静默拒绝），所以必须回读而不是假设写入成功，否则设置页会显示一个并不存在的「已开启」。
function loginItemEnabled(): boolean {
  try { return app.getLoginItemSettings().openAtLogin } catch { return false }
}

// 设置页需要的平台能力：哪些开关在当前平台/构建形态下真的起作用
function platformCapabilities() {
  const bundled = app.isPackaged
  return {
    // mac 没有托盘，关窗即关窗（应用留 Dock），「最小化到托盘」在 mac 上不适用
    closeToTray: process.platform !== 'darwin',
    // 未签名或未放进 /Applications 的 mac 构建无法注册登录项（SMAppService 的限制）
    launchOnStartup: process.platform !== 'darwin' || bundled
  }
}

// 下载目录迁移：旧版本（≤1.7.0）默认目录在 userData（macOS 的 Application Support）里，
// 那里常被「清缓存 / 卸载残留」工具当缓存扫掉，下载好的视频会凭空消失。
// 这里把「旧默认」升级为新默认（系统下载目录下的 BTViewer），并把旧目录里的文件搬过去。
function migrateDownloadDir(settings: AppSettings): AppSettings {
  const target = defaultDownloadDir()
  const legacy = legacyDownloadDir()
  const plan = resolveDownloadDir(settings.downloadDir, target, legacy)
  if (plan.needsMigration && existsSync(legacy)) {
    try {
      mkdirSync(plan.dir, { recursive: true })
      const result = moveDirContents(legacy, plan.dir)
      if (result.moved || result.skipped) logger.info('launch', `下载目录迁移：${legacy} → ${plan.dir}（搬走 ${result.moved}，跳过 ${result.skipped}，失败 ${result.failed}）`)
      if (torrentEngine.migratePersistedPaths(legacy, plan.dir)) logger.info('launch', '已同步修正任务记录中的文件路径')
    } catch (error) {
      logger.warn('launch', `下载目录迁移失败：${getErrorMessage(error)}`)
    }
  }
  if (!plan.changed) return settings
  const next = { ...settings, downloadDir: plan.dir }
  saveSettings(next)
  return next
}

// 设置 → 引擎配置：映射集中在一处，避免「启动时」与「保存设置时」两个调用点漂移。
// 只有显式出现（!== undefined）的字段才会覆盖引擎值，未设置时保留引擎默认。
function engineConfig(settings: AppSettings) {
  return {
    downloadDir: settings.downloadDir,
    trackers: settings.trackers,
    maxConcurrentDownloads: settings.maxConcurrentDownloads,
    speedLimit: settings.speedLimit,
    httpSplit: settings.httpSplit,
    ytdlpPath: settings.ytdlpPath,
    proxy: settings.proxy,
    ytdlpBrowser: settings.ytdlpBrowser,
    listenPort: settings.listenPort,
    enableDht: settings.enableDht,
    enablePex: settings.enablePex,
    enableLpd: settings.enableLpd,
    btEncryption: settings.btEncryption,
    seedMode: settings.seedMode,
    seedRatio: settings.seedRatio,
    seedMinutes: settings.seedMinutes,
    streamPriority: settings.streamPriority,
    verifyOnStart: settings.verifyOnStart,
    autoRetry: settings.autoRetry,
    maxRetries: settings.maxRetries
  }
}

// 任务历史：从引擎实时状态里抽一条留档（完成 / 移除采集点共用）
function taskHistorySnapshot(infoHash: string): TaskHistoryDraft | null {
  const status = torrentEngine.getAllStatuses().find((item) => item.infoHash.toLowerCase() === infoHash.toLowerCase())
  if (!status) return null
  return {
    id: status.infoHash.toLowerCase(),
    name: status.name,
    type: status.type ?? 'bt',
    source: status.type === 'bt' ? status.magnetURI : status.sourceUrl || '',
    saveDir: status.saveDir,
    totalSize: status.totalSize,
    downloaded: status.downloaded,
    uploaded: status.uploaded,
    fileCount: status.files.length,
    addedAt: status.addedAt
  }
}

// 下载完成桌面通知 + 完成后的动作（均可在设置关闭）
function setupCompleteNotifications() {
  torrentEngine.onTorrentComplete((hash, name) => {
    // 完成即写入历史留档（含运行期字段，任务移除后仍可查）
    try {
      const draft = taskHistorySnapshot(hash)
      if (draft) recordTaskHistory({ ...draft, name, completedAt: Date.now() })
    } catch { /* 历史留档失败不影响通知与后处理 */ }
    const settings = loadSettings()
    if (settings.notifyOnComplete !== false && Notification.isSupported()) {
      const notification = new Notification({ title: 'BTViewer 下载完成', body: name })
      // 点通知直接跳到该任务（放到下载队列页并展开详情）
      notification.on('click', () => {
        showMainWindow()
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:focus-task', hash)
      })
      notification.show()
    }
    void runPostAction(settings.postAction || 'none', hash, name)
  })
  // 全局状态广播：跨会话恢复的任务（无 per-task callback）也能实时推送进度
  torrentEngine.onStatusBroadcast(sendStatus)
}

// 一键诊断（C5）：渲染层按钮与 `--diagnostics` 命令行共用同一份收集逻辑
async function collectDiagnostics(): Promise<string> {
  const settings = loadSettings()
  const statuses = torrentEngine.getAllStatuses()
  const errors = readLogTail(200).entries.filter((entry) => entry.level === 'ERROR' || entry.level === 'WARN').slice(-12).map((entry) => entry.raw)
  const [ffmpeg, ytdlp, jsRuntime] = await Promise.all([
    detectBinary(undefined, 'ffmpeg', join(app.getPath('userData'), 'bin')).catch(() => null),
    detectBinary(settings.ytdlpPath || undefined, 'yt-dlp', join(app.getPath('userData'), 'bin')).catch(() => null),
    detectJsRuntime(join(app.getPath('userData'), 'bin')).catch(() => null)
  ])
  const count = (state: TorrentStatus['status']) => statuses.filter((status) => status.status === state).length
  return buildDiagnostics({
    appVersion: app.getVersion(),
    versions: { electron: process.versions.electron || '', chrome: process.versions.chrome || '', node: process.versions.node || '' },
    platform: process.platform,
    arch: process.arch,
    packaged: app.isPackaged,
    home: app.getPath('home'),
    settings: {
      downloadDir: torrentEngine.effectiveDownloadDir(),
      maxConcurrentDownloads: settings.maxConcurrentDownloads,
      speedLimit: settings.speedLimit,
      httpSplit: settings.httpSplit,
      proxy: settings.proxy,
      trackers: settings.trackers,
      ytdlpPath: settings.ytdlpPath,
      ytdlpBrowser: settings.ytdlpBrowser,
      seedMode: settings.seedMode,
      listenPort: settings.listenPort,
      streamPriority: settings.streamPriority,
      verifyOnStart: settings.verifyOnStart,
      autoRetry: settings.autoRetry
    },
    network: await torrentEngine.networkStatus().catch(() => null),
    tasks: { total: statuses.length, downloading: count('downloading'), connecting: count('connecting'), parsing: count('parsing'), seeding: count('seeding'), paused: count('paused'), error: count('error') },
    binaries: {
      ffmpeg,
      ytdlp,
      jsRuntime: jsRuntime ? `${jsRuntime.name} ${jsRuntime.version || ''}`.trim() : null,
      aria2: process.env.ARIA2C_PATH || resolveAria2Binary(app.isPackaged ? join(process.resourcesPath, 'aria2') : join(app.getAppPath(), 'resources', 'aria2'))
    },
    recentErrors: errors
  })
}

// 剪贴板监听（C4）：只在应用内提示，绝不自动开始下载
let clipboardWatcher: ReturnType<typeof createClipboardWatcher> | null = null

function applyClipboardWatch(enabled: boolean) {
  if (enabled) {
    if (!clipboardWatcher) {
      clipboardWatcher = createClipboardWatcher({
        read: () => clipboard.readText(),
        onInput: (input) => {
          logger.info('clipboard', `检测到链接：${input.slice(0, 120)}`)
          if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:clipboard-input', input)
        }
      })
    }
    clipboardWatcher.start()
  } else {
    clipboardWatcher?.stop()
  }
}

// 完成后的动作（C3）：只在队列没有别的任务还在下载时执行；关机/睡眠都给用户留出取消窗口
async function runPostAction(action: AppSettings['postAction'] | undefined, hash: string, name: string) {
  if (!action || action === 'none') return
  const request = planPostAction(action, torrentEngine.taskSnapshot(hash), torrentEngine.pendingCount(), process.platform)
  if (!request) return
  logger.info('post-action', `${action} → ${request.kind}${request.path ? ` ${request.path}` : ''}`)
  if (request.kind === 'quit') { quitApp(); return }
  if (request.kind === 'power' && request.command) {
    // 先弹一条系统通知说明将要发生什么（关机可取消），再执行命令
    if (Notification.isSupported()) new Notification({ title: `BTViewer：${name} 已完成`, body: request.message }).show()
    try { spawn(request.command, request.args || [], { windowsHide: true, detached: true, stdio: 'ignore' }).unref() } catch (error) { logger.error('post-action', getErrorMessage(error)) }
    return
  }
  if (request.path) {
    const error = await shell.openPath(request.path)
    if (error) logger.error('post-action', `打开失败：${error}`)
    else if (Notification.isSupported()) new Notification({ title: 'BTViewer', body: request.message }).show()
  }
}

// 录制会话：渲染层 MediaRecorder 的分片经 IPC 流式写入磁盘，内存不随录制时长增长
const recordHandles = new Map<string, { stream: ReturnType<typeof createWriteStream>; path: string }>()

function closeRecordHandle(id: string, remove: boolean) {
  const handle = recordHandles.get(id)
  if (!handle) return
  recordHandles.delete(id)
  try { handle.stream.end() } catch { /* 已关闭时忽略 */ }
  if (remove) { try { rmSync(handle.path, { force: true }) } catch { /* 删除失败不影响主流程 */ } }
}

function trayIconPath() {
  // macOS 菜单栏优先用模板图（Template 后缀 + 透明底），系统会自动反色；
  // 没有模板图时 Electron 仍把普通 png 压到 16pt，但在深色菜单栏上会发糊。
  const name = process.platform === 'darwin' && existsSync(resourcePath('trayTemplate.png')) ? 'trayTemplate.png' : 'icon.png'
  return resourcePath(name)
}

function resourcePath(name: string) {
  return app.isPackaged ? join(process.resourcesPath, name) : join(app.getAppPath(), 'resources', name)
}

function showMainWindow() {
  if (process.platform === 'darwin') void app.dock?.show()
  if (!mainWindow || mainWindow.isDestroyed()) { void createWindow(); return }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

// mac 菜单栏是常驻的：清空会让 ⌘C/⌘V/⌘W 全失效，所以保留最小可用的应用/编辑/窗口菜单；
// Windows/Linux 用自定义标题栏，不需要原生菜单（autoHideMenuBar 已隐藏）。
function setupAppMenu() {
  if (process.platform !== 'darwin') { Menu.setApplicationMenu(null); return }
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: app.name, submenu: [
      { role: 'about', label: `关于 ${app.name}` },
      { type: 'separator' },
      { label: '设置…', accelerator: 'Cmd+,', click: () => focusView('settings') },
      { type: 'separator' },
      { role: 'hide', label: `隐藏 ${app.name}` },
      { role: 'hideOthers', label: '隐藏其他' },
      { role: 'unhide', label: '全部显示' },
      { type: 'separator' },
      { label: `退出 ${app.name}`, accelerator: 'Cmd+Q', click: () => quitApp() }
    ] },
    { label: '编辑', submenu: [
      { role: 'undo', label: '撤销' }, { role: 'redo', label: '重做' }, { type: 'separator' },
      { role: 'cut', label: '剪切' }, { role: 'copy', label: '拷贝' }, { role: 'paste', label: '粘贴' },
      { role: 'selectAll', label: '全选' }
    ] },
    { label: '窗口', submenu: [
      { role: 'minimize', label: '最小化' }, { role: 'zoom', label: '缩放' }, { type: 'separator' },
      { label: '显示主窗口', accelerator: 'Cmd+0', click: showMainWindow }
    ] }
  ]))
}

// 菜单里跳转到某个视图：复用渲染层既有的导航事件
function focusView(view: string) {
  showMainWindow()
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:navigate', view)
}

function createTray() {
  if (tray) return
  // mac 有菜单栏与 Dock 两个入口，托盘属于可选装饰：先不建，避免菜单栏出现一个发糊的第二图标
  if (process.platform === 'darwin') return
  tray = new Tray(trayIconPath())
  tray.setToolTip('BTViewer')
  const menu = Menu.buildFromTemplate([
    { label: '显示主窗口', click: showMainWindow },
    { type: 'separator' },
    { label: '全部暂停', click: () => void torrentEngine.pauseAll().catch((error) => logger.error('tray', getErrorMessage(error))) },
    { label: '恢复全部', click: () => void torrentEngine.resumeAll().catch((error) => logger.error('tray', getErrorMessage(error))) },
    { type: 'separator' },
    { label: '退出', click: () => quitApp() }
  ])
  tray.setContextMenu(menu)
  // Windows 左键点击默认无动作，统一为唤起主窗口
  tray.on('click', showMainWindow)
}

// 托盘提示实时反映全局速度与任务数（C2）；速度按 KB 取整后再比对，避免无意义刷新
let lastTrayStat = ''
function updateTrayStat(stat: GlobalStat) {
  if (!tray) return
  const signature = `${Math.round(stat.downloadSpeed / 1024)}|${Math.round(stat.uploadSpeed / 1024)}|${stat.numActive}|${stat.numWaiting}`
  if (signature === lastTrayStat) return
  lastTrayStat = signature
  const parts = ['BTViewer']
  if (stat.downloadSpeed > 0 || stat.uploadSpeed > 0) parts.push(`↓ ${formatSpeed(stat.downloadSpeed)} ↑ ${formatSpeed(stat.uploadSpeed)}`)
  const pending = stat.numActive + stat.numWaiting
  if (pending > 0) parts.push(`${pending} 个任务`)
  tray.setToolTip(parts.join(' · '))
}

// 发往渲染层的统计做同样去重，避免每秒都触发一次无变化的重渲染
let lastSentStat = ''
function forwardGlobalStat(stat: GlobalStat) {
  updateTrayStat(stat)
  if (!mainWindow || mainWindow.isDestroyed()) return
  const signature = `${Math.round(stat.downloadSpeed / 1024)}|${Math.round(stat.uploadSpeed / 1024)}|${stat.numActive}|${stat.numWaiting}|${stat.numStopped}`
  if (signature === lastSentStat) return
  lastSentStat = signature
  mainWindow.webContents.send('torrent:global-stat-update', stat)
}

// 真正退出：置标志后 app.quit()，由 before-quit → shutdown 完成清理
function quitApp() {
  isQuitting = true
  app.quit()
}

function sendStatus(status: TorrentStatus) {
  if (!mainWindow || mainWindow.isDestroyed()) return
  mainWindow.webContents.send('torrent:status-update', status)
}

async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: 'BTViewer',
    frame: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    },
    titleBarStyle: 'hiddenInset',
    backgroundColor: loadSettings().theme === 'light' ? '#f2f2ea' : '#11110f',
    // 自启静默启动：先隐藏窗口，由托盘唤起
    show: !process.argv.includes('--hidden')
  })

  // 关闭按钮默认隐藏到托盘（设置可关闭）；真正退出时放行走清理链路。
  // macOS 仍关闭而不是隐藏：红绿灯的「关闭」语义就是关窗，应用留在 Dock，点 Dock 图标由 activate 重建窗口。
  mainWindow.on('close', (event) => {
    if (isQuitting || process.platform === 'darwin') return
    if (loadSettings().closeToTray !== false) {
      event.preventDefault()
      mainWindow?.hide()
    }
  })

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
    logger.error('window', `页面加载失败（${errorCode}）：${errorDescription}`)
  })

  // 内嵌浏览视图跟随主窗口挂载（视图本体延迟到首次导航时创建）
  browseController.attach(mainWindow)

  // 渲染层加载完成后再投递排队中的外部输入（双击种子时应用可能还没起来）
  mainWindow.webContents.on('did-finish-load', () => {
    flushPendingInputs()
    // 开发版标题带上项目路径，避免把开发版与已安装版/其它副本的窗口搞混
    if (!app.isPackaged) mainWindow?.setTitle(`BTViewer（开发版：${app.getAppPath()}）`)
  })

  try {
    if (isDev) {
      // electron-vite 注入的 dev server 地址，避免多实例时连到别的实例
      await mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL || 'http://localhost:5173')
      // 开发模式自动挂出 DevTools（打包版不受影响）
      mainWindow.webContents.openDevTools({ mode: 'detach' })
    } else {
      await mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
    }
  } catch (error) {
    logger.error('window', `页面加载异常：${getErrorMessage(error)}`)
  }

  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

function setupIPC() {
  ipcMain.handle('window:minimize', () => {
    mainWindow?.minimize()
    return { success: true }
  })

  ipcMain.handle('window:toggle-maximize', () => {
    if (!mainWindow) return { success: false }
    if (mainWindow.isMaximized()) mainWindow.unmaximize()
    else mainWindow.maximize()
    return { success: true, maximized: mainWindow.isMaximized() }
  })

  ipcMain.handle('window:close', () => {
    mainWindow?.close()
    return { success: true }
  })

  ipcMain.handle('torrent:add', async (_event, torrentId: string) => {
    try {
      // 磁力/种子不再阻塞在元数据等待上（最长 120s）：立即返回解析态，
      // 首页解析视图/秒表/提示由状态推送与轮询驱动，真正拿到文件列表后再展示文件
      const status = await torrentEngine.addTask(torrentId, sendStatus, { wait: false })
      return { success: true, data: status }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  ipcMain.handle('torrent:remove', async (_event, infoHash: string, destroy = false) => {
    // 移除前先抽快照（引擎删除时会清掉状态），移除成功后写入历史留档
    const snapshot = taskHistorySnapshot(String(infoHash ?? ''))
    try {
      await torrentEngine.removeTorrent(String(infoHash ?? ''), Boolean(destroy))
      if (snapshot) {
        try { recordTaskHistory({ ...snapshot, removedAt: Date.now(), destroy: Boolean(destroy) }) }
        catch { /* 历史留档失败不影响移除 */ }
      }
      return { success: true }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  ipcMain.handle('torrent:pause', async (_event, infoHash: string) => {
    try {
      await torrentEngine.pauseTorrent(infoHash)
      return { success: true }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  ipcMain.handle('torrent:resume', async (_event, infoHash: string) => {
    try {
      await torrentEngine.resumeTorrent(infoHash)
      return { success: true }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  ipcMain.handle('torrent:download', async (_event, infoHash: string, filePaths?: string[]) => {
    try {
      await torrentEngine.downloadTorrent(infoHash, filePaths)
      return { success: true }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  // 失败重试：清掉 aria2 结果记录（保留磁盘数据）后按原来源重新入队
  ipcMain.handle('torrent:retry', async (_event, infoHash: string) => {
    try {
      return { success: true, data: await torrentEngine.retryTorrent(infoHash, { manual: true }) }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  // 重新下载：面向「已完成但文件已丢失」的任务，按原来源重新入队（详情页「重新下载」按钮）
  ipcMain.handle('torrent:redownload', async (_event, infoHash: string) => {
    try {
      return { success: true, data: await torrentEngine.redownload(String(infoHash ?? '')) }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  // 单任务限速：'0' 或空串表示取消限速
  ipcMain.handle('torrent:set-speed-limit', async (_event, infoHash: string, limit: string) => {
    try {
      await torrentEngine.setTaskSpeedLimit(infoHash, String(limit ?? ''))
      return { success: true }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  ipcMain.handle('torrent:move', async (_event, infoHash: string, action: 'top' | 'up' | 'down') => {
    try {
      await torrentEngine.moveTask(infoHash, action)
      return { success: true }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  ipcMain.handle('torrent:pause-all', async () => {
    try {
      return { success: true, data: await torrentEngine.pauseAll() }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  ipcMain.handle('torrent:resume-all', async () => {
    try {
      return { success: true, data: await torrentEngine.resumeAll() }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  // 边下边播：只对 paused/waiting 的任务下发分片优先级（active 任务不再 changeOption，避免重启）
  ipcMain.handle('torrent:prioritize-stream', async (_event, infoHash: string, offsetBytes?: number) => {
    try {
      return { success: true, data: await torrentEngine.prioritizeStream(infoHash, Number(offsetBytes) || 0) }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  // 原子起播准备：一次 RPC 完成「恢复选择 + 分片优先 + unpause」，避免 downloadTorrent/resumeTorrent 竞态
  ipcMain.handle('torrent:prepare-playback', async (_event, infoHash: string, options?: { filePath?: string; offsetBytes?: number }) => {
    try {
      return { success: true, data: await torrentEngine.preparePlayback(String(infoHash ?? ''), { filePath: options?.filePath, offsetBytes: Number(options?.offsetBytes) || 0 }) }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  // 就绪判定：头/尾（moov）/续播窗口是否下载完成，返回缺少区间与进度
  ipcMain.handle('torrent:stream-ready', async (_event, infoHash: string, filePath: string, startOffset?: number) => {
    try {
      return { success: true, data: await torrentEngine.streamReady(String(infoHash ?? ''), String(filePath ?? ''), Number(startOffset) || 0) }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  ipcMain.handle('torrent:peers', async (_event, infoHash: string) => {
    try {
      return { success: true, data: await torrentEngine.taskPeers(infoHash) }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  ipcMain.handle('torrent:trackers', async (_event, infoHash: string) => {
    try {
      return { success: true, data: await torrentEngine.taskTrackers(infoHash) }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  ipcMain.handle('engine:network-status', async () => {
    try {
      return { success: true, data: await torrentEngine.networkStatus() }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  // 兼容播放（B1）：内置播放器解不了的编码，用 ffmpeg 生成可播放副本
  ipcMain.handle('media:compat-plan', async (_event, infoHash: string, filePath: string, audioIndex?: number) => {
    try {
      return { success: true, data: await torrentEngine.compatPlan(infoHash, filePath, Number(audioIndex) || 0) }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  // 媒体信息（详情页 / 播放器）：读 ffprobe 元信息，原始错误只写日志
  ipcMain.handle('media:info', async (_event, infoHash: string, filePath: string) => {
    try {
      return { success: true, data: await torrentEngine.mediaInfo(String(infoHash), String(filePath)) }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  ipcMain.handle('media:compat-start', async (_event, infoHash: string, filePath: string, audioIndex?: number) => {
    try {
      return { success: true, data: await torrentEngine.compatStart(infoHash, filePath, Number(audioIndex) || 0) }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  ipcMain.handle('media:compat-url', (_event, id: string) => {
    try {
      return { success: true, data: torrentEngine.compatUrl(id) }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  ipcMain.handle('media:compat-cancel', (_event, id: string) => {
    torrentEngine.compatCancel(id)
    return { success: true }
  })

  // 批量入队（多链接粘贴 / 多文件拖放）：不等待 metadata，一次返回汇总
  ipcMain.handle('torrent:add-batch', async (_event, inputs: string[]) => {
    try {
      return { success: true, data: await torrentEngine.addTasksBatch(Array.isArray(inputs) ? inputs.map(String) : []) }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  // 任务清单导出：.json 便于再次导入，.txt 一行一个链接便于分享（按用户在保存对话框里选的扩展名决定）
  ipcMain.handle('tasks:export', async () => {
    try {
      if (!mainWindow || mainWindow.isDestroyed()) return { success: false, error: '窗口尚未准备好' }
      const tasks = torrentEngine.exportTaskList()
      const stamp = new Date().toISOString().slice(0, 10)
      const result = await dialog.showSaveDialog(mainWindow, {
        title: '导出任务清单',
        defaultPath: join(app.getPath('downloads'), `btviewer-tasks-${stamp}.json`),
        filters: [{ name: '任务清单（可再次导入）', extensions: ['json'] }, { name: '链接清单（一行一个链接）', extensions: ['txt'] }]
      })
      if (result.canceled || !result.filePath) return { success: false, canceled: true }
      const isText = result.filePath.toLowerCase().endsWith('.txt')
      const body = isText
        ? `# BTViewer 任务清单（一行一个链接）\n${tasks.map((task) => task.source).join('\n')}\n`
        : JSON.stringify({ app: 'BTViewer', version: 1, exportedAt: new Date().toISOString(), tasks }, null, 2)
      writeFileSync(result.filePath, body, 'utf8')
      return { success: true, data: { path: result.filePath, count: tasks.length } }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  // 任务清单导入：兼容本应用导出的 .json 与「一行一个链接」的 .txt；已存在的来源会跳过
  ipcMain.handle('tasks:import', async () => {
    try {
      if (!mainWindow || mainWindow.isDestroyed()) return { success: false, error: '窗口尚未准备好' }
      const result = await dialog.showOpenDialog(mainWindow, {
        title: '导入任务清单',
        properties: ['openFile'],
        filters: [{ name: '任务清单 / 链接清单', extensions: ['json', 'txt'] }]
      })
      if (result.canceled || !result.filePaths.length) return { success: false, canceled: true }
      const file = result.filePaths[0]
      const text = readFileSync(file, 'utf8')
      let sources: string[] = []
      if (file.toLowerCase().endsWith('.json')) {
        const parsed = JSON.parse(text) as { tasks?: Array<{ source?: string }> }
        sources = (parsed.tasks || []).map((task) => String(task.source || ''))
      } else {
        sources = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => !!line && !line.startsWith('#'))
      }
      const summary = await torrentEngine.importTaskList(sources)
      return { success: true, data: summary }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  // 网络类设置（监听端口/DHT/PEX/LPD/加密）改动后需要重启 aria2 才能生效
  ipcMain.handle('engine:restart', async () => {
    try {
      await torrentEngine.restartEngine()
      return { success: true }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  ipcMain.handle('torrent:all-status', async () => torrentEngine.getAllStatuses())

  // 全局统计（C2）：渲染层首次挂载时主动取一次，之后靠推送
  ipcMain.handle('torrent:global-stat', async () => {
    try { return { success: true, data: await torrentEngine.getGlobalStat() } } catch (error) { return { success: false, error: getErrorMessage(error) } }
  })

  // yt-dlp 可用性检测（设置页展示状态与版本）；同时检测 JS 运行时（解 YouTube 签名挑战所需）
  ipcMain.handle('ytdlp:check', async (_event, customPath?: string) => {
    try {
      clearDetectCache()
      const binary = await detectBinary(customPath || undefined, 'yt-dlp', join(app.getPath('userData'), 'bin'))
      const ffmpeg = binary ? await detectBinary(undefined, 'ffmpeg', join(app.getPath('userData'), 'bin')) : null
      const jsRuntime = binary ? await detectJsRuntime(join(app.getPath('userData'), 'bin')) : null
      return { success: true, data: { available: !!binary, path: binary || '', ffmpegAvailable: !!ffmpeg, jsRuntime, capabilities: installCapabilities() } }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  // yt-dlp 自动安装：从官方 Release 下载到 userData/bin，进度实时推送渲染层
  ipcMain.handle('ytdlp:install', async () => {
    try {
      const path = await downloadYtDlp(installDir(), (received, total) => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('ytdlp:install-progress', { received, total })
      })
      clearDetectCache()
      return { success: true, data: path }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  // yt-dlp 自更新（-U，仅 exe 版支持）
  ipcMain.handle('ytdlp:update', async (_event, binaryPath: string) => {
    try { return { success: true, data: await updateYtDlp(String(binaryPath)) } } catch (error) { return { success: false, error: getErrorMessage(error) } }
  })

  // ffmpeg 自动安装：gyan.dev 官方构建解压到 userData/bin，进度实时推送；装完自动重试出错的视频任务
  ipcMain.handle('ffmpeg:install', async () => {
    try {
      const path = await downloadFfmpeg(installDir(), (received, total) => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('ffmpeg:install-progress', { received, total })
      })
      clearDetectCache()
      torrentEngine.retryErroredVideos()
      return { success: true, data: path }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  // deno 自动安装：yt-dlp 解 YouTube 签名挑战所需的 JS 运行时；装完自动重试出错的视频任务
  ipcMain.handle('deno:install', async () => {
    try {
      const path = await downloadDeno(installDir(), (received, total) => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('deno:install-progress', { received, total })
      })
      clearDetectCache()
      torrentEngine.retryErroredVideos()
      return { success: true, data: path }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  // 可选 AI 模型：渲染层在用户确认后才调用安装；下载与校验失败都以错误返回，不留残缺文件
  ipcMain.handle('models:status', () => ({ success: true, data: aiModelStatus() }))
  ipcMain.handle('models:install', async (_event, id: AiModelId) => {
    try {
      await downloadModel(id, (received, total) => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('models:install-progress', { received, total })
      })
      return { success: true, data: aiModelStatus() }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })
  ipcMain.handle('models:remove', (_event, id: AiModelId) => {
    removeModel(id)
    return { success: true, data: aiModelStatus() }
  })

  // 人物合集：分析在渲染层后台进行，主进程负责候选挑选、抽帧与持久化；数据变化后通知页面刷新
  const notifyPeopleChanged = () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('people:changed') }
  ipcMain.handle('people:summary', () => ({ success: true, data: peopleSummary() }))
  ipcMain.handle('people:faces', (_event, personId: string) => ({ success: true, data: peopleFacesOf(String(personId)) }))
  ipcMain.handle('people:video-map', () => ({ success: true, data: peopleVideoMap() }))
  ipcMain.handle('people:next-job', async () => ({ success: true, data: await nextAnalysisJob() }))
  ipcMain.handle('people:frame', async (_event, path: string, t: number) => ({ success: true, data: await extractAnalysisFrame(String(path), Number(t)) }))
  ipcMain.handle('people:submit', (_event, key: string, duration: number, drafts: DetectedFaceDraft[]) => {
    submitAnalysis(String(key), Number(duration), Array.isArray(drafts) ? drafts : [])
    notifyPeopleChanged()
    return { success: true }
  })
  ipcMain.handle('people:rename', (_event, personId: string, name: string) => {
    renamePersonById(String(personId), String(name ?? ''))
    notifyPeopleChanged()
    return { success: true }
  })
  ipcMain.handle('people:merge', (_event, fromIds: string[], toId: string) => {
    mergePersonsInto((Array.isArray(fromIds) ? fromIds : []).map(String), String(toId))
    notifyPeopleChanged()
    return { success: true }
  })
  ipcMain.handle('people:split', (_event, faceIds: string[]) => {
    const personId = splitPersonFaces((Array.isArray(faceIds) ? faceIds : []).map(String))
    notifyPeopleChanged()
    return { success: true, data: personId }
  })
  ipcMain.handle('people:remove', (_event, personIds: string[]) => {
    removePersonsById((Array.isArray(personIds) ? personIds : []).map(String))
    notifyPeopleChanged()
    return { success: true }
  })
  ipcMain.handle('people:clear', () => {
    clearPeopleData()
    notifyPeopleChanged()
    return { success: true }
  })

  ipcMain.handle('torrent:get-stream-url', async (_event, infoHash: string, filePath: string) => {
    return torrentEngine.getStreamUrl(infoHash, filePath)
  })

  ipcMain.handle('torrent:get-subtitle-url', (_event, infoHash: string, filePath: string) => {
    return torrentEngine.getSubtitleUrl(infoHash, filePath)
  })

  // ── 内嵌浏览 + 媒体嗅探（browse-view.ts / media-sniffer.ts） ──────────
  ipcMain.handle('browse:navigate', (_event, input: string) => {
    browseController.navigate(String(input || ''))
    return { success: true }
  })
  ipcMain.handle('browse:back', () => { browseController.back(); return { success: true } })
  ipcMain.handle('browse:forward', () => { browseController.forward(); return { success: true } })
  ipcMain.handle('browse:reload', () => { browseController.reload(); return { success: true } })
  ipcMain.handle('browse:stop', () => { browseController.stop(); return { success: true } })
  ipcMain.handle('browse:set-bounds', (_event, bounds: BrowseBounds) => {
    browseController.setBounds(bounds)
    return { success: true }
  })
  ipcMain.handle('browse:set-visible', (_event, visible: boolean) => {
    browseController.setVisible(visible === true)
    return { success: true }
  })
  ipcMain.handle('browse:clear-sniffed', () => {
    browseController.clearSniffed()
    return { success: true }
  })
  ipcMain.handle('browse:get-state', () => ({ success: true, data: { activeId: browseController.activeTabId(), tabs: browseController.tabList(), list: browseController.sniffList() } }))
  ipcMain.handle('browse:new-tab', (_event, url?: string) => {
    browseController.newTab(typeof url === 'string' && url.trim() ? url : undefined)
    return { success: true }
  })
  ipcMain.handle('browse:close-tab', (_event, id: string) => {
    browseController.closeTab(String(id || ''))
    return { success: true }
  })
  ipcMain.handle('browse:select-tab', (_event, id: string) => {
    browseController.selectTab(String(id || ''))
    return { success: true }
  })
  // 浏览书签（bookmarks.ts）：列表 / 收藏当前页 / 删除
  ipcMain.handle('bookmarks:list', () => ({ success: true, data: listBookmarks() }))
  ipcMain.handle('bookmarks:add', (_event, url: string, title: string) => {
    try { return { success: true, data: addBookmark(String(url || ''), String(title || '')) } } catch (error) { return { success: false, error: getErrorMessage(error) } }
  })
  ipcMain.handle('bookmarks:remove', (_event, id: string) => ({ success: true, data: removeBookmark(String(id || '')) }))
  // 嗅探播放的回源代理：登记远端 URL + 捕获头，返回流服务的 /proxy 地址（token 鉴权与 /stream 一致）
  ipcMain.handle('media:proxy-url', (_event, target: ProxyTarget) => {
    try { return { success: true, data: torrentEngine.getProxyUrl(target) } } catch (error) { return { success: false, error: getErrorMessage(error) } }
  })

  ipcMain.handle('progress:get', (_event, infoHash: string, filePath: string) => {
    return getProgress(infoHash, filePath)
  })

  ipcMain.handle('progress:set', (_event, infoHash: string, filePath: string, position: number, duration: number) => {
    setProgress(infoHash, filePath, position, duration)
  })

  // 点系统通知跳转到对应任务
  ipcMain.handle('clipboard:ignore', (_event, input: string) => {
    clipboardWatcher?.ignore(String(input || ''))
    return { success: true }
  })

  // 轻量更新检查（C7）：只读 GitHub Releases API 并比较版本，不做任何自动下载/安装
  ipcMain.handle('update:check', async () => {
    try {
      const response = await fetch('https://api.github.com/repos/dsjerry/btviewer/releases/latest', {
        headers: { 'user-agent': `BTViewer/${app.getVersion()}`, accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(8000)
      })
      if (!response.ok) return { success: false, error: response.status === 404 ? '仓库还没有发布 Release' : `GitHub 返回 ${response.status}` }
      const release = parseLatestRelease(await response.text())
      if (!release) return { success: false, error: '无法解析 Release 信息' }
      const current = app.getVersion()
      return { success: true, data: { ...release, current, hasUpdate: isNewerVersion(release.version, current) } }
    } catch (error) {
      return { success: false, error: `检查更新失败：${getErrorMessage(error)}` }
    }
  })

  // 运行日志（C5）：只读日志目录里的文件，fileName 必须在列出的清单内
  ipcMain.handle('logs:list', () => ({ success: true, data: listLogFiles() }))
  ipcMain.handle('logs:read', (_event, maxLines?: number, fileName?: string) => {
    try {
      const known = listLogFiles().some((file) => file.name === fileName)
      return { success: true, data: readLogTail(Number(maxLines) || 400, fileName && known ? fileName : undefined) }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  // 一键诊断：版本/引擎/设置/任务概况/最近错误，拼成可复制文本（含脱敏）
  ipcMain.handle('diagnostics:get', async () => {
    try { return { success: true, data: await collectDiagnostics() } } catch (error) { return { success: false, error: getErrorMessage(error) } }
  })

  ipcMain.handle('thumbs:get', (_event, keys: string[]) => {
    try { return { success: true, data: getThumbnails(Array.isArray(keys) ? keys.map(String).slice(0, 200) : []) } } catch (error) { return { success: false, error: getErrorMessage(error) } }
  })

  ipcMain.handle('thumbs:set', (_event, key: string, dataUrl: string) => {
    try { if (typeof key === 'string' && typeof dataUrl === 'string') saveThumbnail(key, dataUrl); return { success: true } } catch (error) { return { success: false, error: getErrorMessage(error) } }
  })

  // 内嵌封面（B7）：媒体文件自带封面时优先用它，比截帧更准也更快；没有则返回 null 由渲染层截帧兜底
  ipcMain.handle('thumbs:cover', async (_event, infoHash: string, filePath: string) => {
    try { return { success: true, data: await torrentEngine.extractCover(infoHash, filePath) } } catch (error) { return { success: false, error: getErrorMessage(error) } }
  })

  // 播放器截图/录制内容落盘：渲染层传 dataURL，弹系统保存对话框后写文件
  ipcMain.handle('media:save', async (_event, defaultName: string, dataUrl: string) => {
    if (!mainWindow || mainWindow.isDestroyed()) return { success: false, error: '窗口尚未准备好' }
    const match = /^data:[^;,]+;base64,([A-Za-z\d+/=]+)$/.exec(typeof dataUrl === 'string' ? dataUrl : '')
    if (!match) return { success: false, error: '数据格式无效' }
    const name = String(defaultName || 'export').replace(/[\\/:*?"<>|]/g, '_')
    const result = await dialog.showSaveDialog(mainWindow, { defaultPath: name })
    if (result.canceled || !result.filePath) return { success: false, canceled: true }
    try { writeFileSync(result.filePath, Buffer.from(match[1], 'base64')); return { success: true, data: result.filePath } } catch (error) { return { success: false, error: getErrorMessage(error) } }
  })

  // 录制：先选保存路径，之后分片流式写入（结构化克隆传输，无 base64 膨胀）
  ipcMain.handle('media:record-begin', async (_event, defaultName: string) => {
    if (!mainWindow || mainWindow.isDestroyed()) return { success: false, error: '窗口尚未准备好' }
    const name = String(defaultName || 'record').replace(/[\\/:*?"<>|]/g, '_')
    const result = await dialog.showSaveDialog(mainWindow, { defaultPath: name, filters: [{ name: 'WebM 视频', extensions: ['webm'] }] })
    if (result.canceled || !result.filePath) return { success: false, canceled: true }
    const id = randomUUID()
    recordHandles.set(id, { stream: createWriteStream(result.filePath), path: result.filePath })
    return { success: true, data: { id, path: result.filePath } }
  })

  ipcMain.handle('media:record-append', (_event, id: string, chunk: Uint8Array) => {
    const handle = recordHandles.get(String(id))
    if (!handle) return { success: false, error: '录制会话不存在' }
    try { handle.stream.write(Buffer.from(chunk)); return { success: true } } catch (error) { return { success: false, error: getErrorMessage(error) } }
  })

  ipcMain.handle('media:record-end', (_event, id: string) => {
    const handle = recordHandles.get(String(id))
    if (!handle) return { success: false, error: '录制会话不存在' }
    handle.stream.end()
    recordHandles.delete(String(id))
    return { success: true, data: handle.path }
  })

  ipcMain.handle('media:record-abort', (_event, id: string) => {
    closeRecordHandle(String(id), true)
    return { success: true }
  })

  ipcMain.handle('dialog:open-file', async () => {    if (!mainWindow || mainWindow.isDestroyed()) {
      return { success: false, error: '窗口尚未准备好' }
    }

    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile'],
      filters: [
        { name: 'Torrent / Metalink Files', extensions: ['torrent', 'metalink', 'meta4'] },
        { name: 'All Files', extensions: ['*'] }
      ]
    })

    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, canceled: true }
    }

    try {
      const status = await torrentEngine.addTask(result.filePaths[0], sendStatus, { wait: false })
      return { success: true, data: status }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  // 导入本地视频进媒体库（引用文件路径，不复制）：对话框多选 → 登记持久化 → 返回完整列表
  ipcMain.handle('local:pick', async () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return { success: false, error: '窗口尚未准备好' }
    }
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: 'Media Files', extensions: ['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'wmv', 'flv', 'ts', 'rmvb', 'mp3', 'flac', 'wav', 'aac', 'ogg', 'm4a', 'wma'] },
        { name: 'All Files', extensions: ['*'] }
      ]
    })
    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, canceled: true }
    }
    try {
      const entries = result.filePaths.map(toLocalMediaEntry).filter((entry): entry is LocalMediaEntry => !!entry)
      if (!entries.length) return { success: false, error: '所选文件中没有可播放的媒体' }
      return { success: true, data: addLocalMediaEntries(entries) }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  // 拖放的本地媒体路径：登记进媒体库并返回完整列表（按路径去重）
  ipcMain.handle('local:add-paths', (_event, paths: string[]) => {
    try {
      const seen = new Set<string>()
      const entries = (Array.isArray(paths) ? paths : [])
        .map(toLocalMediaEntry)
        .filter((entry): entry is LocalMediaEntry => !!entry && !seen.has(entry.path) && !!seen.add(entry.path))
      if (!entries.length) return { success: false, error: '所选文件中没有可播放的媒体' }
      return { success: true, data: addLocalMediaEntries(entries) }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  // 媒体库的本地视频引用列表（missing 现查，供「文件不存在」态展示）
  ipcMain.handle('local:list', () => ({ success: true, data: listLocalMedia() }))

  // 移除引用；deleteFile=true 时连磁盘文件一起删（移入系统回收站），失败返回 error 交给 UI 提示
  ipcMain.handle('local:remove', async (_event, path: string, deleteFile = false) => {
    try {
      return { success: true, data: await removeLocalMedia(String(path), Boolean(deleteFile)) }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  ipcMain.handle('media-collections:list', () => ({ success: true, data: listMediaCollections() }))

  ipcMain.handle('media-collections:create', (_event, name: string) => {
    try { return { success: true, data: createMediaCollection(String(name ?? '')) } }
    catch (error) { return { success: false, error: getErrorMessage(error) } }
  })

  ipcMain.handle('media-collections:rename', (_event, id: string, name: string) => {
    try { return { success: true, data: renameMediaCollection(String(id ?? ''), String(name ?? '')) } }
    catch (error) { return { success: false, error: getErrorMessage(error) } }
  })

  ipcMain.handle('media-collections:remove', (_event, id: string) => {
    try { return { success: true, data: removeMediaCollection(String(id ?? '')) } }
    catch (error) { return { success: false, error: getErrorMessage(error) } }
  })

  ipcMain.handle('media-collections:update-items', (_event, id: string, items: MediaCollectionItem[], action: 'add' | 'remove') => {
    try {
      if (action !== 'add' && action !== 'remove') return { success: false, error: '合集操作无效' }
      return { success: true, data: updateMediaCollectionMembership(String(id ?? ''), Array.isArray(items) ? items : [], action) }
    } catch (error) {
      return { success: false, error: getErrorMessage(error) }
    }
  })

  // 智能合集：规则定义的持久化（匹配由渲染层按当前库内容实时求值）
  ipcMain.handle('smart-collections:list', () => ({ success: true, data: listSmartCollections() }))
  ipcMain.handle('smart-collections:create', (_event, name: string, rules: SmartCollectionRules) => {
    try { return { success: true, data: createSmartCollection(String(name ?? ''), rules) } }
    catch (error) { return { success: false, error: getErrorMessage(error) } }
  })
  ipcMain.handle('smart-collections:rename', (_event, id: string, name: string) => {
    try { return { success: true, data: renameSmartCollection(String(id ?? ''), String(name ?? '')) } }
    catch (error) { return { success: false, error: getErrorMessage(error) } }
  })
  ipcMain.handle('smart-collections:remove', (_event, id: string) => {
    try { return { success: true, data: removeSmartCollection(String(id ?? '')) } }
    catch (error) { return { success: false, error: getErrorMessage(error) } }
  })

  // 容器立体元数据探测：渲染层在立体关闭时调用（文件名提示的补充）
  ipcMain.handle('stereo:probe', async (_event, infoHash: string, filePath: string) => {
    try { return { success: true, data: await torrentEngine.detectStereo(String(infoHash ?? ''), String(filePath ?? '')) } }
    catch (error) { return { success: false, error: getErrorMessage(error) } }
  })

  // 进度条雪碧图：仅已完整下载的文件才生成，返回 sprite:// 地址与格子排布
  ipcMain.handle('sprite:get', async (_event, infoHash: string, filePath: string) => {
    try { return { success: true, data: await torrentEngine.spriteFor(String(infoHash ?? ''), String(filePath ?? '')) } }
    catch (error) { return { success: false, error: getErrorMessage(error) } }
  })

  // 任务历史：完成任务 / 被移除任务的留档查询与清空
  ipcMain.handle('task-history:list', () => ({ success: true, data: listTaskHistory() }))
  ipcMain.handle('task-history:clear', () => {
    try { return { success: true, data: clearTaskHistory() } }
    catch (error) { return { success: false, error: getErrorMessage(error) } }
  })

  // 媒体评分：键为 task:${hash} / local:${path}，星级 1-5（0 = 清除）
  ipcMain.handle('ratings:get', () => ({ success: true, data: listRatings() }))
  ipcMain.handle('ratings:set', (_event, key: string, stars: number) => {
    try { return { success: true, data: setRating(String(key ?? ''), Number(stars ?? 0)) } }
    catch (error) { return { success: false, error: getErrorMessage(error) } }
  })

  // 本地媒体流地址：登记进流服务注册表，返回带 token 的 /local/<id> 地址（与 /stream 同一套鉴权与 Range）
  ipcMain.handle('local:media-url', (_event, localPath: string) => {
    return torrentEngine.getLocalMediaUrl(String(localPath))
  })

  // 本地视频的同目录字幕（srt/vtt），渲染层按匹配度挂载
  ipcMain.handle('local:subtitles', (_event, videoPath: string) => {
    return { success: true, data: torrentEngine.getLocalSubtitles(String(videoPath)) }
  })

  // 在线字幕：搜索/下载/缓存列表。错误以稳定代码返回，渲染层负责翻译
  ipcMain.handle('subtitle:search', async (_event, infoHash: string, filePath: string, query?: string) => {
    try { return { success: true, data: await searchSubtitles(String(infoHash ?? ''), String(filePath ?? ''), typeof query === 'string' ? query : undefined) } }
    catch (error) { return { success: false, error: subtitleErrorCode(error) } }
  })
  ipcMain.handle('subtitle:download', async (_event, infoHash: string, filePath: string, candidate: Parameters<typeof downloadSubtitle>[2]) => {
    try { return { success: true, data: await downloadSubtitle(String(infoHash ?? ''), String(filePath ?? ''), candidate) } }
    catch (error) { return { success: false, error: subtitleErrorCode(error) } }
  })
  ipcMain.handle('subtitle:cached', (_event, infoHash: string, filePath: string) => {
    try { return { success: true, data: cachedSubtitles(String(infoHash ?? ''), String(filePath ?? '')) } }
    catch (error) { return { success: false, error: subtitleErrorCode(error) } }
  })

  ipcMain.handle('dialog:pick-download-dir', async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return { success: false, error: '窗口尚未准备好' }
    const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory', 'createDirectory'] })
    if (result.canceled || result.filePaths.length === 0) return { success: false, canceled: true }
    return { success: true, data: result.filePaths[0] }
  })

  ipcMain.handle('settings:get', () => ({ success: true, data: { ...loadSettings(), downloadDir: torrentEngine.effectiveDownloadDir(), logDir: logger.logDir(), launchOnStartup: loginItemEnabled(), capabilities: platformCapabilities() } }))
  // 自动安装/内置资源的可用性：设置页据此决定显示「一键安装」还是平台说明，避免向用户抛 pip/brew 之类的命令
  ipcMain.handle('installer:capabilities', () => ({ success: true, data: installCapabilities() }))

  ipcMain.handle('settings:set', (_event, patch: Record<string, unknown>) => {
    const next = { ...loadSettings(), ...patch }
    saveSettings(next)
    applyNativeTheme(next.theme)
    if (patch.launchOnStartup !== undefined) {
      applyLoginItem(next.launchOnStartup === true)
      // 系统可能拒绝登记（mac 未签名 / 不在 /Applications）：把「实际是否生效」告诉渲染层，
      // 设置页据此恢复开关状态并提示，而不是显示一个假的「已开启」
      const actual = loginItemEnabled()
      if (next.launchOnStartup === true && !actual) {
        logger.warn('settings', '系统拒绝登记开机自启（macOS 需要已签名并放在 /Applications）')
        next.launchOnStartup = false
        saveSettings(next)
      }
    }
    applyMagnetRegistration(next.registerMagnet === true)
    applyClipboardWatch(next.clipboardWatch === true)
    torrentEngine.configure(engineConfig(next))
    return { success: true, data: { ...next, downloadDir: torrentEngine.effectiveDownloadDir(), logDir: logger.logDir(), launchOnStartup: loginItemEnabled(), capabilities: platformCapabilities() } }
  })

  ipcMain.handle('shell:open-path', async (_event, path: string) => {
    // 只允许打开下载目录和日志目录内的路径，避免渲染层被注入后任意打开文件
    const target = resolve(String(path || ''))
    const allowedRoots = [torrentEngine.effectiveDownloadDir(), logger.logDir()].filter(Boolean).map((root) => resolve(root))
    const allowed = allowedRoots.some((root) => target === root || isUnderRoot(root, target))
    if (!allowed) return { success: false, error: '仅允许打开下载目录或日志目录内的路径' }
    const error = await shell.openPath(target)
    return error ? { success: false, error } : { success: true }
  })

  // 批量检查文件是否存在（详情页判断媒体文件是否被移走）：路径只允许下载目录内，
  // 避免渲染层被注入后探测任意磁盘路径；目录外的路径一律按不存在处理
  ipcMain.handle('fs:paths-exist', async (_event, paths: unknown) => {
    const list = Array.isArray(paths) ? paths.filter((item): item is string => typeof item === 'string').slice(0, 500) : []
    const root = resolve(torrentEngine.effectiveDownloadDir())
    const data = list.map((item) => {
      const target = resolve(item)
      return (target === root || isUnderRoot(root, target)) && existsSync(target)
    })
    return { success: true, data }
  })

  // 在访达中显示：与 shell:open-path 同样的 allowedRoots 限制
  ipcMain.handle('shell:show-item', async (_event, path: string) => {
    const target = resolve(String(path || ''))
    const allowedRoots = [torrentEngine.effectiveDownloadDir(), logger.logDir()].filter(Boolean).map((root) => resolve(root))
    const allowed = allowedRoots.some((root) => target === root || isUnderRoot(root, target))
    if (!allowed) return { success: false, error: '仅允许显示下载目录或日志目录内的路径' }
    shell.showItemInFolder(target)
    return { success: true }
  })

  ipcMain.handle('shell:open-external', async (_event, url: string) => {
    if (!/^https?:\/\//i.test(url)) return { success: false, error: '仅允许打开 http(s) 链接' }
    await shell.openExternal(url)
    return { success: true }
  })
}

async function shutdown() {
  if (isQuitting) return
  isQuitting = true
  // 收尾未完成的录制句柄（半成品文件保留在磁盘，由用户自行处理）
  for (const id of [...recordHandles.keys()]) closeRecordHandle(id, false)
  browseController.destroy()
  await torrentEngine.destroy()
}

// ── 单实例与外部输入（C1）──────────────────────────────────────────
// 待处理的外部输入（双击种子 / 点网页磁力 / 命令行 / Finder「打开方式」）：
// 任务输入逐条投递，媒体文件批量投递（渲染层导入本地库后直接播放），窗口就绪前先排队
const pendingInputs: string[] = []
const pendingMedia: string[] = []
let rendererReady = false

function deliverInputs(inputs: string[]) {
  const tasks = collectLaunchInputs(inputs)
  const media = collectMediaLaunchInputs(inputs)
  if (!tasks.length && !media.length) return
  for (const input of [...tasks, ...media]) logger.info('launch', `收到外部输入：${input.slice(0, 120)}`)
  if (!rendererReady || !mainWindow || mainWindow.isDestroyed()) { pendingInputs.push(...tasks); pendingMedia.push(...media); return }
  showMainWindow()
  for (const input of tasks) mainWindow.webContents.send('app:open-input', input)
  if (media.length) mainWindow.webContents.send('app:open-media', media)
}

function flushPendingInputs() {
  rendererReady = true
  while (pendingInputs.length) {
    const input = pendingInputs.shift()!
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:open-input', input)
  }
  if (pendingMedia.length && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('app:open-media', pendingMedia)
    pendingMedia.length = 0
  }
}

// 磁力协议注册：默认不动系统设置，由用户显式开启（否则会抢掉其它 BT 客户端的默认关联）。
// 开发模式下必须显式带上入口脚本，否则注册出来的是 electron 可执行文件本身。
function applyMagnetRegistration(enabled: boolean) {
  try {
    const devArgs = process.defaultApp && process.argv[1] ? [resolve(process.argv[1])] : []
    if (enabled) app.setAsDefaultProtocolClient('magnet', process.execPath, devArgs)
    else app.removeAsDefaultProtocolClient('magnet', process.execPath, devArgs)
  } catch (error) { logger.warn('launch', `磁力协议注册失败：${getErrorMessage(error)}`) }
}

// ai:// 供渲染层加载 WASM 运行时与模型（打包态 file:// 无法被 fetch）；需在 app ready 前注册为特权协议
protocol.registerSchemesAsPrivileged([
  { scheme: 'ai', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
  { scheme: 'sprite', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }
])

app.whenReady().then(async () => {
  // 命令行诊断输出：打印到 stdout 后退出，不起窗口也不起 aria2（支持让用户直接发回这份文本）
  if (isDiagnosticsRun) {
    // --diagnostics 是给用户复制的 stdout 输出，保留 console；失败时同时写日志
    try { console.log(await collectDiagnostics()) } catch (error) { logger.error('diagnostics', getErrorMessage(error)); console.error(getErrorMessage(error)) }
    app.quit()
    return
  }
  // 没抢到单实例锁的进程直接退出，不做任何启动工作（不起 aria2、不建窗口）
  if (!hasSingleInstanceLock) return
  setupAppMenu()
  protocol.handle('ai', (request) => {
    const url = new URL(request.url)
    const file = resolveAiAsset(url.hostname, decodeURIComponent(url.pathname.slice(1)), { mediapipe: aiRuntimeDir('mediapipe'), ort: aiRuntimeDir('ort'), models: aiModelsDir() })
    return file && existsSync(file) ? net.fetch(pathToFileURL(file).toString()) : new Response('Not Found', { status: 404 })
  })
  // 雪碧图只放行 userData/sprites 下的 <16 位 hex>.jpg，拒绝任何其它路径拼接
  protocol.handle('sprite', (request) => {
    const name = new URL(request.url).hostname
    const file = join(spriteDir(), name)
    return /^[a-f0-9]{16}\.jpg$/.test(name) && existsSync(file) ? net.fetch(pathToFileURL(file).toString()) : new Response('Not Found', { status: 404 })
  })
  // Windows 通知需要与打包配置一致的 AppUserModelID
  app.setAppUserModelId('com.btviewer.app')
  logger.cleanup()
  // 启动时按 LRU 清理雪碧图与在线字幕缓存，避免库变大后无限占盘
  try { pruneSprites(); pruneSubtitles() } catch (error) { logger.warn('launch', `媒体缓存清理失败：${getErrorMessage(error)}`) }
  logger.info('launch', `启动参数：${process.argv.slice(1).join(' ')}`)
  const settings = loadSettings()
  // 下载目录迁移：旧默认在 userData 里，容易被「清缓存」工具扫掉 → 升级到 ~/Downloads/BTViewer
  const settings2 = migrateDownloadDir(settings)
  applyNativeTheme(settings2.theme)
  // 安装包内置的 ffmpeg/ffprobe（macOS）在这里落到 userData/bin：用户装完即可用，不需要任何命令行操作
  const seeded = seedBundledMedia()
  if (seeded.length) logger.info('launch', `已就绪内置媒体工具：${seeded.join(', ')}`)
  applyMagnetRegistration(settings2.registerMagnet === true)
  applyClipboardWatch(settings2.clipboardWatch === true)
  torrentEngine.configure(engineConfig(settings2))
  setupCompleteNotifications()
  // 兼容播放进度：转封装/转码是长任务，进度实时推给渲染层
  torrentEngine.onCompatProgress((event) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('media:compat-progress', event)
  })
  // 全局上下行与任务数：推给渲染层侧边栏，同时刷新托盘提示
  torrentEngine.onGlobalStat(forwardGlobalStat)
  setupIPC()
  try {
    const serverPort = await torrentEngine.startServer()
    logger.info('engine', `媒体流服务已启动，端口 ${serverPort}`)
  } catch (error) {
    logger.error('engine', `媒体流服务启动失败：${getErrorMessage(error)}`)
  }
  await createWindow()
  createTray()
  // 首次启动时命令行里带的种子/磁力（含打包后的文件关联双击）
  deliverInputs(process.argv.slice(1))

  // 点 Dock 图标 / ⌘Tab 切回来：窗口可能已关闭（mac 关闭窗口 = 关窗不退出），重建即可
  app.on('activate', () => { showMainWindow() })
})

// 二次启动（双击种子、点磁力链接、重复点图标）：把输入交给已有实例，然后自己退出
app.on('second-instance', (_event, argv) => {
  showMainWindow()
  deliverInputs(argv.slice(1))
})

// macOS 的协议/文件关联走事件而不是命令行
app.on('open-url', (event, url) => { event.preventDefault(); deliverInputs([url]) })
app.on('open-file', (event, path) => { event.preventDefault(); deliverInputs([path]) })

// 窗口全部关闭：mac 留在 Dock（点图标由 activate 重建窗口），Windows 留在托盘，都只停 aria2/转码、不退出进程。
// 真正退出由托盘「退出」/菜单「退出 ⌘Q」/before-quit 负责。
app.on('window-all-closed', () => {
  void shutdown().finally(() => {
    // Linux/Windows 无托盘（closeToTray 关闭或托盘创建失败）且没有常驻入口时，隐藏窗口会让进程永远驻留；
    // 其它平台仍保留驻留，供托盘/菜单栏再次唤起。
    if (process.platform !== 'darwin' && !tray) app.quit()
  })
})

app.on('before-quit', (event) => {
  if (!isQuitting) {
    event.preventDefault()
    void shutdown().finally(() => app.quit())
  }
})
