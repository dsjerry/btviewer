import React, { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { ipc } from './services/ipc'
import { mergeStatusUpdate, sameTorrentList } from './services/torrent-diff'
import { sameLocalList } from './services/local-diff'
import Home from './components/Home'
import DownloadsPanel from './components/DownloadsPanel'
import Settings from './components/Settings'
import ErrorBoundary from './components/ErrorBoundary'
import AppIcon from './components/AppIcon'
import BrowserPage from './components/BrowserPage'
import type { GlobalStat, Language, LocalMediaEntry, PlaylistEntry, SniffedMedia, SpectrumThemeSettings, ThemeMode, TorrentStatus, TorrentFileInfo } from './types'
import { LOCAL_MEDIA_HASH } from './types'
import { applySpectrumTheme, isVideoPlaying, prefersReducedMotion, readBootCache, runThemeTransition } from './services/theme'
import { defaultSpectrumTheme, legacyThemeColor, resetSpectrumTheme, resolveSpectrumSettings } from './services/spectrum-theme'
import { setLanguage as applyLanguage, t } from './services/i18n'
import { formatSpeed, localEntryToFile, LOCAL_MEDIA_FILE_RE } from './services/task-meta'
import { buildPlaylist } from './services/playlist'
import { sniffedMime } from './services/sniffed-media'
import { startPeopleAnalysis } from './services/people-runtime'
import { personFilterKey } from './services/people'
import { PeoplePage } from './components/PeoplePage'
import ThemeQuickPanel from './components/ThemeQuickPanel'

type ViewMode = 'home' | 'player' | 'browser' | 'people' | 'settings'
// 任务列表固定按名称排序；返回新数组避免原地排序改变身份
const sortStatuses = (list: TorrentStatus[]) => [...list].sort((a, b) => a.name.localeCompare(b.name))
// 侧边栏图标统一规格：20 视图框、1.5 描边、圆角连接，颜色跟随 currentColor
const navIconProps = { width: 18, height: 18, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true } as const
// 导航：首页（含媒体库）/ 浏览（内嵌网页嗅探）/ 人物 / 设置；下载收进浮层（DownloadsPanel 自带 FAB）
const navItems: Array<{ key: ViewMode; labelKey: string; icon: React.ReactNode }> = [
  { key: 'home', labelKey: 'nav.home', icon: <svg {...navIconProps}><path d="M3.5 8.5L10 3l6.5 5.5V16a1 1 0 01-1 1h-3.5v-4.5h-4V17H4.5a1 1 0 01-1-1z" /></svg> },
  { key: 'people', labelKey: 'nav.people', icon: <svg {...navIconProps}><circle cx="10" cy="7" r="2.9" /><path d="M4.5 16.5c.9-2.9 3-4.2 5.5-4.2s4.6 1.3 5.5 4.2" /></svg> },
  { key: 'browser', labelKey: 'nav.browse', icon: <svg {...navIconProps}><circle cx="10" cy="10" r="6.5" /><path d="M3.5 10h13M10 3.5c2.6 1.9 2.6 11.1 0 13M10 3.5c-2.6 1.9-2.6 11.1 0 13" /></svg> },
  { key: 'settings', labelKey: 'nav.settings', icon: <svg {...navIconProps}><path d="M3 5.5h14M3 10h14M3 14.5h14" /><circle cx="8" cy="5.5" r="1.8" fill="currentColor" stroke="none" /><circle cx="13" cy="10" r="1.8" fill="currentColor" stroke="none" /><circle cx="7" cy="14.5" r="1.8" fill="currentColor" stroke="none" /></svg> }
]

// 播放器携带 video.js（体积大头），懒加载拆分为独立 chunk，缩短首屏加载
const Player = React.lazy(() => import('./components/Player'))

const App: React.FC = () => {
  const [viewMode, setViewMode] = useState<ViewMode>('home')
  const [torrents, setTorrents] = useState<TorrentStatus[]>([])
  const [selectedHash, setSelectedHash] = useState<string | null>(null)
  const [playingFile, setPlayingFile] = useState<TorrentFileInfo | null>(null)
  // 播放器的来路视图：退出播放时回到进入前的页面（浏览嗅探进来的回「浏览」，其余回首页）
  const [playerOrigin, setPlayerOrigin] = useState<ViewMode>('home')
  // 本地视频库（引用磁盘文件，不经下载任务）：列表持久化在主进程，这里只做缓存
  const [localLibrary, setLocalLibrary] = useState<LocalMediaEntry[]>([])
  // 侧边栏折叠：点击品牌区切换，偏好持久化（与媒体库视图偏好一致）
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('btviewer-sidebar-collapsed') === '1')
  const toggleCollapsed = useCallback(() => setCollapsed((current) => { const next = !current; localStorage.setItem('btviewer-sidebar-collapsed', next ? '1' : '0'); return next }), [])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  // 首页解析中的任务 hash：提升到 App 级，切页后回来可恢复解析视图（任务状态从 torrents 实时派生）
  const [parsingHash, setParsingHash] = useState<string | null>(null)
  // 外观主题：启动时先用首屏缓存避免闪色，再从设置读取；预览状态只改 DOM 不落盘
  const bootCache = useMemo(() => readBootCache(), [])
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => bootCache?.mode ?? 'system')
  const [spectrum, setSpectrum] = useState<SpectrumThemeSettings>(() => bootCache?.spectrum ?? defaultSpectrumTheme())
  const [preview, setPreview] = useState<{ mode?: ThemeMode; spectrum?: SpectrumThemeSettings } | null>(null)
  const [systemDark, setSystemDark] = useState(() => {
    try { return window.matchMedia('(prefers-color-scheme: dark)').matches } catch { return true }
  })
  const effectiveMode = preview?.mode ?? themeMode
  const effectiveSpectrum = preview?.spectrum ?? spectrum
  const resolvedMode: 'light' | 'dark' = effectiveMode === 'system' ? (systemDark ? 'dark' : 'light') : effectiveMode
  // 全局统计（C2）：侧边栏实时上下行；全局限速快速控制
  const [globalStat, setGlobalStat] = useState<GlobalStat | null>(null)
  const [speedLimit, setSpeedLimit] = useState('')
  const [limitOpen, setLimitOpen] = useState(false)
  // 界面语言（C6）：启动时从设置读取；切换后由本组件的重渲染带动整棵子树更新
  const [language, setLanguageState] = useState<Language>('zh')
  useEffect(() => {
    void (async () => {
      try {
        const result = await ipc.getSettings()
        if (!result.success || !result.data) return
        if (result.data.theme === 'light' || result.data.theme === 'dark' || result.data.theme === 'system') setThemeMode(result.data.theme)
        setSpectrum(resolveSpectrumSettings(result.data.themeSpectrum, result.data.themeColor))
        if (result.data.language) { setLanguageState(result.data.language); applyLanguage(result.data.language) }
        setSpeedLimit(result.data.speedLimit && result.data.speedLimit !== '0' ? result.data.speedLimit : '')
      } catch { /* 读不到设置时保持默认 */ }
      const stat = await ipc.getGlobalStat().catch(() => null)
      if (stat?.success && stat.data) setGlobalStat(stat.data)
    })()
  }, [])
  const changeLanguage = useCallback((next: Language) => {
    setLanguageState(next)
    applyLanguage(next)
    void ipc.saveSettings({ language: next }).catch(() => undefined)
  }, [])
  useEffect(() => { try { return ipc.onGlobalStat((stat) => setGlobalStat(stat)) } catch { return () => undefined } }, [])
  // 点系统通知 → 打开下载浮层并展开该任务
  const [focusHash, setFocusHash] = useState<string | null>(null)
  // 下载浮层开合：通知跳转、直链任务入队等都要能主动打开
  const [downloadsOpen, setDownloadsOpen] = useState(false)
  useEffect(() => {
    try { return ipc.onFocusTask((hash) => { setDownloadsOpen(true); setFocusHash(hash) }) } catch { return () => undefined }
  }, [])
  // 剪贴板检测到链接（C4）：只提示，用户确认后才添加
  const [clipboardInput, setClipboardInput] = useState<string | null>(null)
  useEffect(() => { try { return ipc.onClipboardInput((input) => setClipboardInput(input)) } catch { return () => undefined } }, [])
  // 应用内更新：新版本下载完成后在顶部提示，可随时重启安装（退出应用时也会自动安装）
  const [updateReady, setUpdateReady] = useState<string | null>(null)
  const [updateDismissed, setUpdateDismissed] = useState<string | null>(null)
  useEffect(() => {
    try {
      const unsubscribe = ipc.onUpdateStatus((status) => {
        if (status.state === 'downloaded' && status.canInstall) setUpdateReady(status.version || '')
      })
      void ipc.updateStatus().then((result) => {
        if (result.success && result.data?.state === 'downloaded' && result.data.canInstall) setUpdateReady(result.data.version || '')
      }).catch(() => undefined)
      return unsubscribe
    } catch { return () => undefined }
  }, [])
  const installUpdate = useCallback(async () => {
    const result = await ipc.updateInstall().catch(() => null)
    if (!result?.success) setLoadError(result?.error || t('settings.updateFailed'))
  }, [])
  // 原生菜单跳转（macOS 菜单栏「设置…」/「显示主窗口」）：只认已知视图，其余忽略
  useEffect(() => {
    try {
      return ipc.onNavigate((view) => {
        if (navItems.some((item) => item.key === view)) setViewMode(view as ViewMode)
      })
    } catch { return () => undefined }
  }, [])
  // 全局限速：只提交这一个字段，主进程会热应用到 aria2（空值 = 不限速）
  const applySpeedLimit = async (value: string) => {
    setLimitOpen(false)
    const next = value.trim() || '0'
    try {
      const result = await ipc.saveSettings({ speedLimit: next })
      if (!result.success) { setLoadError(result.error || t('app.limitFailed')); return }
      setSpeedLimit(next === '0' ? '' : next)
    } catch (error) { setLoadError(error instanceof Error ? error.message : t('app.limitFailed')) }
  }
  // 人物合集：应用启动时若已开启则恢复后台分析（模型缺失时循环会自行退出）
  useEffect(() => { void ipc.getSettings().then((result) => { if (result.success && result.data?.peopleEnabled) startPeopleAnalysis() }).catch(() => undefined) }, [])
  // 跟随系统亮暗：系统切换时更新 resolvedMode（perMode 与自定义派生色随之刷新）
  useEffect(() => {
    let mq: MediaQueryList
    try { mq = window.matchMedia('(prefers-color-scheme: dark)') } catch { return () => undefined }
    const onChange = () => setSystemDark(mq.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  // 主题应用到 DOM：预览不写首屏缓存，提交/启动时写入
  useLayoutEffect(() => {
    applySpectrumTheme({ mode: effectiveMode, resolved: resolvedMode, spectrum: effectiveSpectrum }, { persistBoot: !preview })
  }, [effectiveMode, resolvedMode, effectiveSpectrum, preview])
  useEffect(() => { setPreview(null) }, [viewMode])
  const previewMode = useCallback((mode: ThemeMode) => setPreview({ mode }), [])
  const previewSpectrum = useCallback((next: SpectrumThemeSettings) => setPreview({ spectrum: next }), [])
  const previewEnd = useCallback(() => setPreview(null), [])
  const commitAppearance = useCallback((nextMode: ThemeMode, nextSpectrum: SpectrumThemeSettings, origin?: { x: number; y: number }) => {
    const update = () => {
      flushSync(() => {
        setThemeMode(nextMode)
        setSpectrum(nextSpectrum)
        setPreview(null)
      })
    }
    runThemeTransition(update, { origin, reducedMotion: prefersReducedMotion(), playing: isVideoPlaying() })
    const nextResolved = nextMode === 'system' ? (systemDark ? 'dark' : 'light') : nextMode
    void ipc.saveSettings({
      theme: nextMode,
      themeColor: legacyThemeColor(nextSpectrum, nextResolved),
      themeSpectrum: nextSpectrum
    }).catch(() => undefined)
  }, [systemDark])
  const commitThemeMode = useCallback((mode: ThemeMode, origin?: { x: number; y: number }) => commitAppearance(mode, spectrum, origin), [commitAppearance, spectrum])
  const commitSpectrum = useCallback((next: SpectrumThemeSettings, origin?: { x: number; y: number }) => commitAppearance(themeMode, next, origin), [commitAppearance, themeMode])
  const resetTheme = useCallback((origin?: { x: number; y: number }) => commitAppearance('system', resetSpectrumTheme(), origin), [commitAppearance])
  // 状态无变化时保持原数组身份，避免每 10 秒轮询触发整树重渲染
  const refreshStatuses = useCallback(async () => {
    try {
      const next = await ipc.getAllStatuses()
      setLoadError(null)
      setTorrents((current) => {
        const sorted = sortStatuses(next)
        return sameTorrentList(current, sorted) ? current : sorted
      })
    } catch (error) { setLoadError(error instanceof Error ? error.message : t('app.offline')) } finally { setLoading(false) }
  }, [])
  useEffect(() => { let unsubscribe: () => void = () => undefined; try { unsubscribe = ipc.onStatusUpdate((status) => setTorrents((current) => mergeStatusUpdate(current, status, sortStatuses))); void refreshStatuses() } catch (error) { setLoadError(error instanceof Error ? error.message : '应用初始化失败'); setLoading(false) }; const timer = window.setInterval(() => void refreshStatuses(), 10000); return () => { unsubscribe(); window.clearInterval(timer) } }, [refreshStatuses])
  const selectedTorrent = useMemo(() => torrents.find((torrent) => torrent.infoHash === selectedHash) ?? null, [selectedHash, torrents])
  // 可挂载到播放器的字幕：Chromium 原生只渲染 VTT（srt 由主进程转换），ass/ssa/sub 暂不支持
  const attachableSubtitles = useMemo(() => selectedTorrent?.files.filter((file) => file.type === 'subtitle' && /\.(srt|vtt)$/i.test(file.name)) ?? [], [selectedTorrent])
  // 外部输入（C1）：双击 .torrent / 点磁力链接 / 二次启动命令行 → 直接进入解析或下载流程
  useEffect(() => {
    try {
      return ipc.onOpenInput((input) => {
        void (async () => {
          try {
            const result = await ipc.addTask(input)
            if (!result.success || !result.data) { setLoadError(result.error || t('app.openInputFailed')); return }
            if ((result.data.type || 'bt') === 'bt') { setParsingHash(result.data.infoHash); setViewMode('home') }
            else { await refreshStatuses(); setDownloadsOpen(true) }
          } catch (error) { setLoadError(error instanceof Error ? error.message : t('app.openInputFailed')) }
        })()
      })
    } catch { return () => undefined }
  }, [refreshStatuses])
  // 剪贴板提示的确认/忽略（C4）：放在 refreshStatuses 之后，避免回调里引用尚未声明的函数
  const acceptClipboardInput = useCallback(async () => {
    const input = clipboardInput
    setClipboardInput(null)
    if (!input) return
    try {
      const result = await ipc.addTask(input)
      if (!result.success || !result.data) { setLoadError(result.error || t('app.clipboardFailed')); return }
      if ((result.data.type || 'bt') === 'bt') { setParsingHash(result.data.infoHash); setViewMode('home') }
      else { await refreshStatuses(); setDownloadsOpen(true) }
    } catch (error) { setLoadError(error instanceof Error ? error.message : t('app.clipboardFailed')) }
  }, [clipboardInput, refreshStatuses])
  const dismissClipboardInput = useCallback(() => {
    // 记到主进程的忽略表里，之后不再提示同一条链接
    if (clipboardInput) void ipc.ignoreClipboardInput(clipboardInput).catch(() => undefined)
    setClipboardInput(null)
  }, [clipboardInput])
  // 播放列表（B4）：同一部剧的可播文件跨任务聚合，按季/集排序；识别不出季集时退化为当前任务内自然排序
  // 本地视频模式：播放列表就是本地库（按名称自然排序）
  const localFiles = useMemo(() => localLibrary.map(localEntryToFile).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })), [localLibrary])
  const localPlaylist = useMemo(() => localFiles.map((file) => ({ infoHash: LOCAL_MEDIA_HASH, file, torrentName: t('app.localPlaylistName') })), [localFiles])
  // 远端嗅探播放没有播放列表（显式给空，避免残留本地库列表被误切集）
  const playlist = playingFile?.remote ? [] : localPlaylist.length ? localPlaylist : buildPlaylist(torrents, selectedTorrent && playingFile ? { infoHash: selectedTorrent.infoHash, file: playingFile, torrentName: selectedTorrent.name } : null)
  const activeCount = torrents.filter((torrent) => torrent.status === 'downloading' || torrent.status === 'connecting').length
  // 解析中任务的实时状态：从全局任务列表派生（onStatusUpdate 推送与轮询都汇入 torrents）
  const parsingTask = useMemo(() => parsingHash ? torrents.find((torrent) => torrent.infoHash === parsingHash) ?? null : null, [parsingHash, torrents])
  // 供稳定回调读取最新任务：回调身份不变，配合子组件 memo 跳过无变化的重渲染
  const selectedTorrentRef = useRef(selectedTorrent); selectedTorrentRef.current = selectedTorrent
  const torrentsRef = useRef(torrents); torrentsRef.current = torrents
  // 打开任务详情：详情视图在首页内（FileList detail 模式），顺带收起下载浮层
  // 人物页点「查看视频」：媒体库在首页挂载时读取 localStorage 中的选中项，因此先写入筛选键再切回首页
  const openPersonInLibrary = useCallback((personId: string) => {
    localStorage.setItem('btviewer-library-collection', personFilterKey(personId))
    setViewMode('home')
  }, [])
  const selectTorrent = useCallback((torrent: TorrentStatus) => { setSelectedHash(torrent.infoHash); setDownloadsOpen(false); setViewMode('home') }, [])
  const added = useCallback((status?: TorrentStatus) => { if (status) setSelectedHash(status.infoHash); void refreshStatuses(); if (status) setViewMode('home'); else setDownloadsOpen(true) }, [refreshStatuses])
  const startPlay = useCallback(async (status: TorrentStatus, file: TorrentFileInfo) => {
    setSelectedHash(status.infoHash)
    setPlayingFile(file)
    setPlayerOrigin('home')
    setViewMode('player')
    setDownloadsOpen(false)
    const result = await ipc.downloadTorrent(status.infoHash, [file.path])
    if (!result.success) setLoadError(result.error || t('app.mediaStartFailed'))
  }, [])
  const playParsedFile = useCallback((status: TorrentStatus, file: TorrentFileInfo) => void startPlay(status, file), [startPlay])
  // 续播入口：稳定的引用，避免子组件的 useMemo/useEffect 依赖它时反复重算
  const resumeTorrent = useCallback((item: TorrentStatus, file: TorrentFileInfo) => { void startPlay(item, file) }, [startPlay])
  // ── 本地视频库 ──────────────────────────────────────────────
  // 列表加载/刷新（导入、移除后主进程都会返回最新列表；切到本地 tab 也会再刷一次 missing 状态）
  const refreshLocalLibrary = useCallback(async () => {
    const result = await ipc.localList().catch(() => null)
    if (result?.success && result.data) {
      const next = result.data
      // 数据没变就保持原数组身份：否则每次刷新都会触发整树重渲染
      setLocalLibrary((current) => sameLocalList(current, next) ? current : next)
    }
  }, [])
  useEffect(() => { void refreshLocalLibrary() }, [refreshLocalLibrary])
  // 对话框导入：只登记进媒体库，不自动播放
  const importLocal = useCallback(async () => {
    try {
      const result = await ipc.pickLocalMedia()
      if (!result.success || !result.data) return
      setLocalLibrary((current) => sameLocalList(current, result.data!) ? current : result.data!)
    } catch (error) { setLoadError(error instanceof Error ? error.message : t('app.localPickFailed')) }
  }, [])
  // 拖放导入并直接播放（PotPlayer 式）：登记进库后播第一个拖入的文件，播放列表 = 整个本地库
  const importAndPlay = useCallback(async (paths: string[]) => {
    try {
      const result = await ipc.addLocalMedia(paths)
      if (!result.success || !result.data) return
      setLocalLibrary((current) => sameLocalList(current, result.data!) ? current : result.data!)
      const dropped = new Set(paths)
      const added = result.data.filter((entry) => dropped.has(entry.path)).map(localEntryToFile).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
      if (!added.length) return
      setSelectedHash(null)
      setPlayingFile(added[0])
      setPlayerOrigin('home')
      setViewMode('player')
      setDownloadsOpen(false)
    } catch (error) { setLoadError(error instanceof Error ? error.message : t('app.localPickFailed')) }
  }, [])
  // Finder「打开方式」/ 双击媒体文件（C1）：主进程收到的媒体路径导入本地库后直接播放
  useEffect(() => {
    try { return ipc.onOpenMedia((paths) => { if (paths.length) void importAndPlay(paths) }) } catch { return () => undefined }
  }, [importAndPlay])
  // 从媒体库点播本地视频
  const playLocalEntry = useCallback((entry: LocalMediaEntry) => {
    setSelectedHash(null)
    setPlayingFile(localEntryToFile(entry))
    setPlayerOrigin('home')
    setViewMode('player')
    setDownloadsOpen(false)
  }, [])
  // ── 浏览嗅探 → 实时播放 / 下载 ──────────────────────────────
  // 播放器接管嗅探流：合成远端文件条目（path 存 URL，进度键 = ('', url)，天然按链接区分）
  const playSniffed = useCallback((item: SniffedMedia) => {
    setSelectedHash(null)
    setPlayingFile({
      name: item.name || item.url,
      path: item.url,
      size: 0,
      completed: 0,
      type: 'video',
      remote: { url: item.url, kind: item.kind, mimeType: sniffedMime(item), referer: item.referer, userAgent: item.userAgent, cookie: item.cookie }
    })
    setPlayerOrigin('browser')
    setDownloadsOpen(false)
    setViewMode('player')
  }, [])
  // 嗅探结果加入下载：classifyInput 已按 hls/直链/网页自动分流（网页走 yt-dlp 探测下载）
  const addSniffedTask = useCallback(async (item: SniffedMedia) => {
    const result = await ipc.addTask(item.url).catch(() => null)
    if (result?.success) await refreshStatuses()
    return !!result?.success
  }, [refreshStatuses])
  // 移除引用：默认只删记录；deleteFile=true 时连磁盘文件一起删（移入回收站），失败要提示
  const removeLocalEntry = useCallback(async (entry: LocalMediaEntry, deleteFile = false) => {
    const result = await ipc.removeLocalMedia(entry.path, deleteFile).catch(() => null)
    if (!result?.success && deleteFile) window.alert(result?.error || t('app.deleteFailed'))
    if (result?.success && result.data) setLocalLibrary((current) => sameLocalList(current, result.data!) ? current : result.data!)
  }, [])
  // 拖放播放（PotPlayer 式）：整组都是媒体文件时直接进播放器；含种子/链接的拖放仍由首页接管
  const onShellDrop = useCallback((event: React.DragEvent) => {
    if (event.defaultPrevented) return
    const paths = Array.from(event.dataTransfer.files).filter((file) => LOCAL_MEDIA_FILE_RE.test(file.name)).map((file) => ipc.getPathForFile(file))
    if (!paths.length) return
    event.preventDefault()
    void importAndPlay(paths)
  }, [importAndPlay])
  const onShellDragOver = (event: React.DragEvent) => {
    // 只对纯媒体拖放接管，避免干扰首页的种子/链接拖放
    if (!event.defaultPrevented && Array.from(event.dataTransfer.files).some((file) => LOCAL_MEDIA_FILE_RE.test(file.name))) event.preventDefault()
  }
  // 播放器内切换（上一集/下一集/连播）：同任务文件间切换，保持任务选中状态
  const switchPlayFile = useCallback(async (file: TorrentFileInfo) => {
    const current = selectedTorrentRef.current
    if (!current) return
    setPlayingFile(file)
    const result = await ipc.downloadTorrent(current.infoHash, [file.path])
    if (!result.success) setLoadError(result.error || t('app.mediaStartFailed'))
  }, [])
  // 播放列表切换（B4）：同一任务内只切文件，跨任务则连任务一起切过去
  const playEntry = useCallback(async (entry: PlaylistEntry) => {
    // 本地视频列表内切换：文件本身就是播放源，无需任务与下载
    if (entry.file.localPath) { setPlayingFile(entry.file); return }
    if (entry.infoHash === selectedTorrentRef.current?.infoHash) return switchPlayFile(entry.file)
    const target = torrentsRef.current.find((torrent) => torrent.infoHash === entry.infoHash)
    if (!target) { setLoadError(t('app.seriesMissing')); return }
    await startPlay(target, entry.file)
  }, [startPlay, switchPlayFile])
  const removeTorrent = useCallback(async (torrent: TorrentStatus, destroy: boolean) => {
    const result = await ipc.removeTorrent(torrent.infoHash, destroy)
    if (!result.success) { setLoadError(result.error || t('app.deleteFailed')); return }
    if (selectedHash === torrent.infoHash) { setSelectedHash(null); setPlayingFile(null) }
    await refreshStatuses()
  }, [selectedHash, refreshStatuses])
  const downloadParsedTask = useCallback(async (status: TorrentStatus, filePaths?: string[]) => { const result = await ipc.downloadTorrent(status.infoHash, filePaths); if (!result.success) { setLoadError(result.error || '开始下载失败'); return }; await refreshStatuses(); setDownloadsOpen(true) }, [refreshStatuses])
  // 首页 = 影院化媒体库（hero/海报行 + FileList 库视图）；设置与播放器仍为独立视图，其余情况一律回落首页
  const content = <ErrorBoundary>{loading ? <div className="page-center"><div className="loading-spinner" /><span>{t('shell.connecting')}</span></div> : viewMode === 'settings' ? <Settings theme={themeMode} effectiveMode={effectiveMode} spectrum={spectrum} effectiveSpectrum={effectiveSpectrum} resolvedMode={resolvedMode} previewTorrent={torrents.find((torrent) => torrent.status === 'downloading' || torrent.status === 'connecting') ?? torrents[0] ?? null} onPreviewMode={previewMode} onPreviewSpectrum={previewSpectrum} onPreviewEnd={previewEnd} onCommitMode={commitThemeMode} onCommitSpectrum={commitSpectrum} onReset={resetTheme} language={language} onLanguageChange={changeLanguage} /> : viewMode === 'people' ? <PeoplePage onOpenPerson={openPersonInLibrary} onOpenSettings={() => setViewMode('settings')} /> : viewMode === 'browser' ? <BrowserPage onPlay={playSniffed} onAddTask={addSniffedTask} downloadsOpen={downloadsOpen} onToggleDownloads={() => setDownloadsOpen((value) => !value)} onBack={() => setViewMode('home')} /> : viewMode === 'player' && playingFile && (selectedTorrent || playingFile.localPath || playingFile.remote) ? <Suspense fallback={<div className="page-center"><div className="loading-spinner" /><span>{t('shell.loadingPlayer')}</span></div>}><Player infoHash={playingFile.localPath ? LOCAL_MEDIA_HASH : selectedTorrent?.infoHash || ''} file={playingFile} subtitles={attachableSubtitles} playlist={playlist} dynamicColor={spectrum.playerDynamicColor} onSelectFile={(entry) => void playEntry(entry)} onBack={() => { setPlayingFile(null); setViewMode(playerOrigin) }} /></Suspense> : <Home parsingTask={parsingTask} onParsingChange={setParsingHash} onTorrentAdded={added} onPlayFile={playParsedFile} onDownload={(status, filePaths) => void downloadParsedTask(status, filePaths)} onQuickDownload={() => { void refreshStatuses(); setDownloadsOpen(true) }} onDropMedia={(paths) => void importAndPlay(paths)} torrents={torrents} selectedTorrent={selectedTorrent} localLibrary={localLibrary} onSelectTorrent={selectTorrent} onResumeTorrent={resumeTorrent} onDetailFilePlay={(file) => { if (selectedTorrent) void startPlay(selectedTorrent, file) }} onRemove={(torrent, destroy) => void removeTorrent(torrent, destroy)} onCloseDetail={() => setSelectedHash(null)} onImportLocal={() => void importLocal()} onPlayLocalFile={playLocalEntry} onRemoveLocal={(entry, deleteFile) => void removeLocalEntry(entry, deleteFile)} onRefreshLocal={refreshLocalLibrary} />}</ErrorBoundary>
  return <div className="app-shell" onDragOver={onShellDragOver} onDrop={onShellDrop}><aside className={`app-sidebar ${collapsed ? 'is-collapsed' : ''}`}><button className="brand" onClick={toggleCollapsed} title={collapsed ? t('shell.expandSidebar') : t('shell.collapseSidebar')} aria-label={collapsed ? t('shell.expandSidebar') : t('shell.collapseSidebar')} aria-expanded={!collapsed}><AppIcon className="brand-mark" decorative /><span className="brand-name">BT<span>Viewer</span></span><span className="brand-toggle" aria-hidden="true">‹</span></button><nav className="main-nav">{navItems.map((item) => <button key={item.key} className={`nav-item ${(viewMode === item.key || (viewMode === 'player' && item.key === 'home')) ? 'is-active' : ''}`} onClick={() => setViewMode(item.key)}><span className="nav-icon">{item.icon}</span><span className="nav-label">{t(item.labelKey)}</span></button>)}</nav><div className="sidebar-bottom"><span className="online-dot" />{!collapsed && (globalStat && (globalStat.downloadSpeed > 0 || globalStat.uploadSpeed > 0) ? <span className="global-speed"><b>↓</b>{formatSpeed(globalStat.downloadSpeed)}<b>↑</b>{formatSpeed(globalStat.uploadSpeed)}</span> : <span>{t('shell.online')}</span>)}<ThemeQuickPanel mode={themeMode} effectiveMode={effectiveMode} spectrum={spectrum} effectiveSpectrum={effectiveSpectrum} resolvedMode={resolvedMode} onPreviewMode={previewMode} onPreviewSpectrum={previewSpectrum} onPreviewEnd={previewEnd} onCommitMode={commitThemeMode} onCommitSpectrum={commitSpectrum} onReset={resetTheme} onOpenSettings={() => setViewMode('settings')} /><button className={`limit-trigger ${speedLimit ? 'is-on' : ''}`} onClick={() => setLimitOpen((value) => !value)} title={t('shell.limitTitle')}>{speedLimit ? `${t('shell.limit')} ${speedLimit}` : t('shell.limit')}</button>{limitOpen && <div className="limit-popover"><div className="limit-popover-head">{t('shell.limitTitle')}<span>{speedLimit ? t('shell.limitCurrent', { value: speedLimit }) : t('shell.limitNone')}</span></div><div className="limit-presets">{[['', t('shell.limitOff')], ['1M', '1M'], ['3M', '3M'], ['5M', '5M'], ['10M', '10M']].map(([value, label]) => <button key={value || 'off'} className={speedLimit === value ? 'is-active' : ''} onClick={() => void applySpeedLimit(value)}>{label}</button>)}</div><small>{t('shell.limitHint')}</small></div>}</div></aside><main className="app-main"><header className="topbar"><div className="window-drag" /><div className="topbar-right"><div className="window-controls no-drag"><button onClick={() => void ipc.minimizeWindow()} aria-label={t('shell.minimize')}><svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M0 5.5h10" stroke="currentColor" strokeWidth="1" /></svg></button><button onClick={() => void ipc.toggleMaximizeWindow()} aria-label={t('shell.maximize')}><svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><rect x="0.5" y="0.5" width="9" height="9" fill="none" stroke="currentColor" strokeWidth="1" /></svg></button><button className="close-control" onClick={() => void ipc.closeWindow()} aria-label={t('shell.close')}><svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M0.5 0.5l9 9M9.5 0.5l-9 9" stroke="currentColor" strokeWidth="1" /></svg></button></div></div></header>{loadError && <div className="error-banner"><span>!</span>{loadError}<button onClick={() => setLoadError(null)}>×</button></div>}{clipboardInput && <div className="clipboard-banner"><span>⎘</span><span className="clipboard-text" title={clipboardInput}>{t('shell.clipboardDetected', { value: clipboardInput })}</span><button className="small-button" onClick={() => void acceptClipboardInput()}>{t('shell.addTask')}</button><button className="banner-dismiss" onClick={dismissClipboardInput} aria-label={t('shell.dismiss')}>×</button></div>}{updateReady && updateReady !== updateDismissed && <div className="update-banner"><span>◉</span><span>{t('shell.updateReady', { version: updateReady })}</span><button className="small-button primary" onClick={() => void installUpdate()}>{t('shell.restartUpdate')}</button><button className="banner-dismiss" onClick={() => setUpdateDismissed(updateReady)} aria-label={t('shell.dismiss')}>×</button></div>}<section className="content-area">{content}</section></main><DownloadsPanel torrents={torrents} onRefresh={refreshStatuses} onSelect={selectTorrent} focusHash={focusHash} onFocusHandled={() => setFocusHash(null)} open={downloadsOpen} onOpenChange={setDownloadsOpen} globalStat={globalStat} activeCount={activeCount} visible={viewMode !== 'player' && viewMode !== 'browser'} /></div>
}
export default App
