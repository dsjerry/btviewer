import React, { useCallback, useEffect, useRef, useState } from 'react'
import videojs from 'video.js'
import type TextTrack from 'video.js/dist/types/tracks/text-track'
import 'video.js/dist/video-js.css'
import { ipc } from '../services/ipc'
import { t } from '../services/i18n'
import { srtToVtt } from '../services/subtitle'
import { episodeLabel, parseEpisode } from '../services/episode'
import { pickAutoSubtitle, rankSubtitles, subtitleLanguage, type SubtitleCandidate as LocalSubtitleCandidate } from '../services/subtitle-match'
import { formatMark, parseMarksStore, skipDecision, updateMarksStore } from '../services/player-extras'
import { spriteCell } from '../services/sprite-preview'
import { cleanSubtitleQuery } from '../services/subtitle-query'
import { formatSize } from '../services/task-meta'
import { MediaInfoDetails } from './MediaInfoPanel'
import { formatDuration, formatResolution, MEDIA_INFO_UNKNOWN } from '../services/media-info'
import { SUBTITLE_ERROR } from '../services/subtitle-errors'
import { stereoCropRect, stereoEqual, stereoFromName, stereoDisplay, STEREO_OFF, type StereoLayout, type StereoMode, type StereoOutput, type StereoProjection } from '../services/stereo3d'
import { StereoGLRenderer, type StereoCamera } from '../services/stereo-gl'
import { seriesKey } from '../services/episode'
// 播放位置 → 字节偏移的换算与主进程共用同一实现（纯函数，无 Node 依赖）
import { byteOffsetFor } from '../../electron/engine/stream-priority'
import type { GestureAction } from '../services/gesture'
import { setPeopleAnalysisPaused } from '../services/people-runtime'
import { playerAccentVars, resolvePlayerColor } from '../services/player-theme'
import type { CompatAudioTrack, MediaInfo, PlaylistEntry, SkipMarks, SpriteMeta, StreamReadyInfo, SubtitleCandidate as OnlineSubtitleCandidate, TorrentFileInfo } from '../types'

type VjsPlayer = ReturnType<typeof videojs>
// video.js 的 d.ts 不完整：漏掉了 .track（运行时存在）以及 TextTrack 的 mode/label，这里补齐类型
type SubtitleTrack = TextTrack & { mode: 'disabled' | 'hidden' | 'showing'; label: string }
type RemoteTrackElement = ReturnType<VjsPlayer['addRemoteTextTrack']> & { track: SubtitleTrack }
// 自定义控制条按钮（截图/录制）的最小接口；video.js 的 d.ts 对自定义组件支持不完整
interface VjsControlButton { controlText: (text: string) => void; addClass: (cls: string) => void; removeClass: (cls: string) => void }
type VjsControlBar = { addChild: (child: unknown, options?: unknown, index?: number) => unknown; children: () => unknown[]; getChild: (name: string) => unknown }
// 3D 菜单（MenuButton/MenuItem）的最小接口：构造项只需 label/selectable，实例需要选中态与点击监听
interface VjsMenuItemLike { on: (event: string, handler: () => void) => unknown; selected: (value: boolean) => void; addClass: (className: string) => void }
type VjsMenuButtonLike = VjsControlButton

interface PlayerProps { infoHash: string; file: TorrentFileInfo; subtitles: TorrentFileInfo[]; playlist: PlaylistEntry[]; dynamicColor?: boolean; onSelectFile: (entry: PlaylistEntry) => void; onBack: () => void }

const MIME: Record<string, string> = {
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.m4v': 'video/mp4', '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg', '.flac': 'audio/flac', '.wav': 'audio/wav', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4'
}
// 控制条 UI 的中文文案（video.js 内置菜单默认是英文）
videojs.addLanguage('zh-CN', { Subtitles: '字幕', Captions: '字幕', 'subtitles off': '关闭字幕', 'captions off': '关闭字幕', off: '关闭', 'Restore Language': '恢复默认语言' })
// 球面拖拽灵敏度：按视场角 1:1 折算后再乘系数。1:1「抓住世界」在宽视野下轻轻一带
// 画面就大幅摆动（全屏宽 = 120°+），0.25× 与常见 VR 播放器的从容手感一致
const STEREO_DRAG_SENSITIVITY = 0.25

function getMime(name: string) { return MIME[name.toLowerCase().slice(name.lastIndexOf('.'))] || 'application/octet-stream' }


// 音量/倍速全局记忆：跨任务、跨集沿用上次的设置
const VOLUME_KEY = 'btviewer-volume'
const RATE_KEY = 'btviewer-rate'
const savedVolume = () => { const value = Number(localStorage.getItem(VOLUME_KEY)); return Number.isFinite(value) && value >= 0 && value <= 1 ? value : 1 }
const savedRate = () => { const value = Number(localStorage.getItem(RATE_KEY)); return [0.5, 0.75, 1, 1.25, 1.5, 2].includes(value) ? value : 1 }

// 进度条雪碧图预览：hover 时在进度条上方显示对应格子与时间（替代 video.js 自带的时间气泡）。
// 触屏不启用；格子图片在首次 hover 时才挂载，避免每次进播放器都拉取整张图
function mountSpritePreview(player: VjsPlayer, meta: SpriteMeta): () => void {
  const bar = player.el().querySelector<HTMLElement>('.vjs-progress-control')
  if (!bar || window.matchMedia('(pointer: coarse)').matches) return () => undefined
  const preview = document.createElement('div')
  preview.className = 'btv-sprite-preview'
  preview.hidden = true
  const frame = document.createElement('div')
  frame.className = 'btv-sprite-frame'
  frame.style.width = `${meta.cellWidth}px`
  frame.style.height = `${meta.cellHeight}px`
  frame.style.backgroundSize = `${meta.columns * meta.cellWidth}px ${meta.rows * meta.cellHeight}px`
  const time = document.createElement('span')
  time.className = 'btv-sprite-time'
  preview.append(frame, time)
  bar.append(preview)
  player.addClass('btv-sprite-on')
  let raf = 0
  let last: PointerEvent | null = null
  const render = () => {
    raf = 0
    if (!last) return
    const rect = bar.getBoundingClientRect()
    if (!rect.width) return
    const ratio = (last.clientX - rect.left) / rect.width
    const cell = spriteCell(meta, ratio)
    if (!frame.style.backgroundImage) frame.style.backgroundImage = `url("${meta.url}")`
    frame.style.backgroundPosition = `${-cell.col * meta.cellWidth}px ${-cell.row * meta.cellHeight}px`
    time.textContent = formatTime(ratio * meta.duration)
    const half = meta.cellWidth / 2
    preview.style.left = `${Math.min(rect.width - half, Math.max(half, last.clientX - rect.left))}px`
    preview.hidden = false
  }
  const move = (event: PointerEvent) => {
    if (event.pointerType === 'touch') return
    last = event
    if (!raf) raf = requestAnimationFrame(render)
  }
  const leave = () => { preview.hidden = true }
  bar.addEventListener('pointermove', move)
  bar.addEventListener('pointerleave', leave)
  return () => {
    cancelAnimationFrame(raf)
    bar.removeEventListener('pointermove', move)
    bar.removeEventListener('pointerleave', leave)
    preview.remove()
    frame.style.backgroundImage = ''
    if (!player.isDisposed()) player.removeClass('btv-sprite-on')
  }
}

function formatTime(seconds: number) {
  const total = Math.max(0, Math.floor(seconds))
  const h = Math.floor(total / 3600)
  const mm = String(Math.floor((total % 3600) / 60)).padStart(2, '0')
  const ss = String(total % 60).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}

// 在线字幕的错误码 → 当前界面语言的文案；未知错误也给一句人话，不把原始异常抛给用户
function subtitleErrorText(code?: string): string {
  switch (code) {
    case SUBTITLE_ERROR.noKey: return t('player.subtitleNoKey')
    case SUBTITLE_ERROR.invalidKey: return t('player.subtitleInvalidKey')
    case SUBTITLE_ERROR.forbidden: return t('player.subtitleForbidden')
    case SUBTITLE_ERROR.quota: return t('player.subtitleQuota')
    case SUBTITLE_ERROR.network: return t('player.subtitleNetwork')
    case SUBTITLE_ERROR.server: return t('player.subtitleServer')
    case SUBTITLE_ERROR.badRequest: return t('player.subtitleBadRequest')
    case SUBTITLE_ERROR.unsupported: return t('player.subtitleUnsupported')
    case SUBTITLE_ERROR.notFound: return t('player.subtitleNotFound')
    case SUBTITLE_ERROR.downloadFailed: return t('player.subtitleDownloadFailed')
    default: return t('player.subtitleUnknown')
  }
}

function formatDownloadCount(count: number): string {
  const value = Math.max(0, Number(count) || 0)
  return value >= 10000 ? `${(value / 1000).toFixed(1)}k` : String(value)
}

type StreamState = 'ready' | 'waiting' | 'failed'

interface LivePlaybackInfo {
  width: number
  height: number
  currentTime: number
  duration: number
  bufferedSeconds: number
  bufferedPercent: number
  droppedFrames?: number
  totalFrames?: number
}
const EMPTY_LIVE_INFO: LivePlaybackInfo = { width: 0, height: 0, currentTime: 0, duration: 0, bufferedSeconds: 0, bufferedPercent: 0 }

// 探测流服务是否已有数据：文件尚未下载到磁盘时返回 404
async function probeStream(url: string, signal: AbortSignal): Promise<StreamState> {
  try {
    const res = await fetch(url, { headers: { Range: 'bytes=0-0' }, signal })
    if (res.status === 200 || res.status === 206) return 'ready'
    if (res.status === 404) return 'waiting'
    return 'failed'
  } catch {
    return signal.aborted ? 'waiting' : 'failed'
  }
}

const Player: React.FC<PlayerProps> = ({ infoHash, file, subtitles, playlist, dynamicColor = false, onSelectFile, onBack }) => {
  const containerRef = useRef<HTMLDivElement>(null)
  const playerRef = useRef<VjsPlayer | null>(null)
  const controlsCleanupRef = useRef<(() => void) | null>(null)
  const [controlsHidden, setControlsHidden] = useState(false)
  const [dynamicAccent, setDynamicAccent] = useState<string | null>(null)
  const trackElementsRef = useRef<RemoteTrackElement[]>([])
  const lastSaveRef = useRef(0)
  const [playerReady, setPlayerReady] = useState(0)
  const [loading, setLoading] = useState(true)
  const [statusText, setStatusText] = useState(t('player.preparing'))
  // 等待起播超过一定时间后给出兼容播放 / 返回媒体库出口（B6）
  const [waitingLong, setWaitingLong] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [resumeNotice, setResumeNotice] = useState<string | null>(null)
  const [subtitleItems, setSubtitleItems] = useState<Array<LocalSubtitleCandidate & { url: string }>>([])
  const [autoPlay, setAutoPlay] = useState(() => localStorage.getItem('btviewer-autoplay') !== 'off')
  const subtitleInputRef = useRef<HTMLInputElement>(null)
  const localSubtitleUrlsRef = useRef<string[]>([])
  // 新加载的本地字幕默认直接显示：挂载轨的副作用读取该名字优先匹配
  const pendingLocalSubtitleRef = useRef<string | null>(null)

  // 字幕面板（B5）：轨道切换、字号/位置/背景、延迟
  const [subtitleOpen, setSubtitleOpen] = useState(false)
  // 在线字幕（1.6）：本地/在线分段、搜索词与结果、下载状态
  const [subtitleTab, setSubtitleTab] = useState<'local' | 'online'>('local')
  const [onlineQuery, setOnlineQuery] = useState(() => cleanSubtitleQuery(file.name).title)
  const [onlineCandidates, setOnlineCandidates] = useState<OnlineSubtitleCandidate[]>([])
  const [onlineCached, setOnlineCached] = useState<OnlineSubtitleCandidate[]>([])
  const [onlineLoading, setOnlineLoading] = useState(false)
  const [onlineDownloading, setOnlineDownloading] = useState<string | null>(null)
  const [onlineSearched, setOnlineSearched] = useState(false)
  const [onlineError, setOnlineError] = useState<string | null>(null)
  // 请求代次：切集/切文件后丢弃上一部还在路上的搜索结果
  const onlineRequestRef = useRef(0)
  const [activeTrack, setActiveTrack] = useState(-1)
  const [cueDelay, setCueDelay] = useState(0)
  const cueDelayRef = useRef(0)
  const [cueStyle, setCueStyle] = useState(() => ({
    scale: Number(localStorage.getItem('btviewer-cue-scale')) || 1,
    bottom: Number(localStorage.getItem('btviewer-cue-bottom')) || 8,
    bg: Number(localStorage.getItem('btviewer-cue-bg')) || 45
  }))
  // 播放器增强（B6）：片头片尾标记（按剧集记忆）、自动跳过、快捷键帮助、画中画
  const [extrasOpen, setExtrasOpen] = useState(false)
  const [skipEnabled, setSkipEnabled] = useState(() => localStorage.getItem('btviewer-skip-enabled') !== 'off')
  const [marksStore, setMarksStore] = useState<Record<string, SkipMarks>>(() => parseMarksStore(localStorage.getItem('btviewer-skip-marks')))
  const skipEnabledRef = useRef(skipEnabled); skipEnabledRef.current = skipEnabled
  const marksRef = useRef(marksStore); marksRef.current = marksStore
  const lastSkipRef = useRef<{ action: string; at: number }>({ action: '', at: 0 })
  // 封面/缩略图动态取色（默认关闭）：失败或无图时回退 null，由当前主题色接管
  useEffect(() => {
    let active = true
    if (!dynamicColor) { setDynamicAccent(null); return () => { active = false } }
    setDynamicAccent(null)
    void resolvePlayerColor(infoHash, file.path).then((hex) => {
      if (active) setDynamicAccent(hex)
    }).catch(() => { if (active) setDynamicAccent(null) })
    return () => { active = false }
  }, [dynamicColor, infoHash, file.path])
  // 统一的提示条出口：播放器事件回调里也要用，所以在状态声明后就定义
  const pushToast = (text: string) => {
    setToast(text)
    window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3500)
  }
  const seriesKeyOf = (name: string) => seriesKey(name) || name.toLowerCase()
  const showMarks = marksStore[seriesKeyOf(file.name)] || {}
  // 截屏与片段录制
  const [toast, setToast] = useState<string | null>(null)
  const [recording, setRecording] = useState(false)
  const [recordSeconds, setRecordSeconds] = useState(0)
  const toastTimerRef = useRef(0)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const recordSessionRef = useRef<string | null>(null)
  const recordTimerRef = useRef(0)
  // 兼容播放（B1）：内置播放器解不了的编码，用 ffmpeg 生成可播放副本
  const [compat, setCompat] = useState<{ id: string | null; phase: 'idle' | 'preparing' | 'running' | 'error'; percent: number; message: string; container: 'mp4' | 'webm' }>({ id: null, phase: 'idle', percent: 0, message: '', container: 'mp4' })
  const compatRef = useRef(compat); compatRef.current = compat
  // 3D 视角：SBS/TB 封装可切单眼/红蓝合并/球面 VR180。
  // 记忆只对「文件名同样带 3D 提示」的片源生效——普通视频绝不自动套用上一场的
  // 单眼裁剪/球面渲染（否则内容被裁半幅，看起来像画面偏向一侧且显示不全）；
  // 布局（SBS/TB）是片源封装属性，跟随当前文件的提示，输出/投影尊重用户上次选择。
  const [stereo, setStereo] = useState<StereoMode>(() => {
    const hinted = stereoFromName(file.name)
    try {
      const saved = localStorage.getItem('btviewer-stereo')
      if (saved && hinted) {
        const parsed = JSON.parse(saved) as StereoMode
        if (parsed && (parsed.layout === 'off' || parsed.layout === 'sbs' || parsed.layout === 'tb') && (parsed.output === 'left' || parsed.output === 'right' || parsed.output === 'anaglyph' || parsed.output === 'dual')) {
          if (parsed.layout === 'off') return STEREO_OFF
          return { ...parsed, layout: hinted.layout, projection: parsed.projection === 'sphere' ? 'sphere' : 'flat' }
        }
      }
    } catch { /* 忽略损坏存储 */ }
    return hinted || STEREO_OFF
  })
  const stereoRef = useRef(stereo); stereoRef.current = stereo
  const changeStereo = (next: StereoMode) => { setStereo(next); localStorage.setItem('btviewer-stereo', JSON.stringify(next)) }
  // 3D 菜单选项标签：布局信息由分组标题承载（平面·左右并排 / 平面·上下排列 / 球面 VR180），
  // 条目只写输出方式；球面「左眼」按用途命名为全景视角（单眼拖拽的 VR 体验），头显分屏给 VR 头显
  const stereoItemLabel = (mode: StereoMode) => {
    if (mode.layout === 'off') return t('player.stereoOff')
    if (mode.output === 'anaglyph') return t('player.stereoAnaglyph')
    if (mode.output === 'dual') return t('player.stereoHmd')
    if (mode.output === 'right') return t('player.stereoRightEye')
    if (mode.projection === 'sphere') return t('player.stereoPanorama')
    return t('player.stereoLeftEye')
  }
  const stereoGroupLabel = (layout: 'sbs' | 'tb' | 'sphere') => {
    if (layout === 'sphere') return t('player.stereoSphere')
    return `${t('player.stereoFlat')} · ${t(layout === 'sbs' ? 'player.stereoSbs' : 'player.stereoTb')}`
  }
  const stereoMenuRef = useRef<VjsMenuButtonLike | null>(null)
  // 条目与模式的对应关系（null = 分组标题行，不参与选中态同步）
  const stereoEntriesRef = useRef<Array<{ item: VjsMenuItemLike; mode: StereoMode | null }>>([])
  const stereoSelectRef = useRef<(mode: StereoMode) => void>(() => undefined)
  stereoSelectRef.current = changeStereo
  // 红蓝合并/球面渲染：画布盖在 <video> 上逐帧合成；视差与球面视角在拖拽中调整
  const anaglyphCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const anaglyphRendererRef = useRef<StereoGLRenderer | null>(null)
  const parallaxRef = useRef(0)
  const cameraRef = useRef<StereoCamera>({ yaw: 0, pitch: 0, fov: 90 })

  // 播完连播需要读取最新值：列表/回调随任务状态刷新重建，用 ref 提供给一次性注册的事件
  const playlistRef = useRef(playlist); playlistRef.current = playlist
  const fileRef = useRef(file); fileRef.current = file
  const onSelectFileRef = useRef(onSelectFile); onSelectFileRef.current = onSelectFile
  const autoPlayRef = useRef(autoPlay); autoPlayRef.current = autoPlay

  const currentIndex = playlist.findIndex((item) => item.infoHash === infoHash && item.file.path === file.path)
  const playIndex = (index: number) => { const target = playlist[index]; if (target) onSelectFile(target) }
  // 剧集标签（B4）：播放列表跨任务聚合时用来显示「S01E02 · 3 / 24」
  const episodeTag = parseEpisode(file.name)
  const nextEntry = currentIndex >= 0 ? playlist[currentIndex + 1] : undefined
  const toggleAutoPlay = () => setAutoPlay((value) => { localStorage.setItem('btviewer-autoplay', value ? 'off' : 'on'); return !value })

  // 任务状态每秒刷新会让 files 数组身份不断变化，用路径签名避免重复请求字幕 URL
  const subtitleKey = subtitles.map((item) => item.path).join('\n')

  // 组件卸载时释放本地字幕的 blob URL 与计时器
  useEffect(() => () => {
    for (const url of localSubtitleUrlsRef.current) URL.revokeObjectURL(url)
    window.clearTimeout(toastTimerRef.current)
    window.clearInterval(recordTimerRef.current)
  }, [])

  useEffect(() => {
    let active = true
    // 本地视频的字幕由下方效果单独扫描同目录文件
    if (file.localPath) return
    void (async () => {
      // 先按「属于当前视频」的程度排序（同名 > 同集 > 整季包 > 其它），再取 URL
      const ranked = rankSubtitles(file.name, subtitles)
      const items: Array<LocalSubtitleCandidate & { url: string }> = []
      for (const candidate of ranked) {
        try { items.push({ ...candidate, url: await ipc.getSubtitleUrl(infoHash, candidate.path) }) } catch { /* 单个字幕不可用不影响其它 */ }
      }
      if (active) setSubtitleItems((current) => [...current.filter((item) => item.path.startsWith('online:')), ...items])
    })()
    return () => { active = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [infoHash, subtitleKey, file.name])

  // 本地视频：扫描同目录的可挂载字幕（srt/vtt），与视频名的匹配度决定顺序与自动选中
  useEffect(() => {
    const localPath = file.localPath
    if (!localPath) return
    let active = true
    void (async () => {
      const result = await ipc.getLocalSubtitles(localPath).catch(() => null)
      const files = result?.success && result.data ? result.data : []
      const ranked = rankSubtitles(file.name, files)
      const items: Array<LocalSubtitleCandidate & { url: string }> = []
      for (const candidate of ranked) {
        try { items.push({ ...candidate, url: await ipc.getLocalMediaUrl(candidate.path) }) } catch { /* 单个字幕不可用不影响其它 */ }
      }
      if (active) setSubtitleItems((current) => [...current.filter((item) => item.path.startsWith('online:')), ...items])
    })()
    return () => { active = false }
  }, [infoHash, file.localPath, file.name])

  // 切换视频：重置在线字幕的搜索词/结果，避免把上一部的候选带过来
  useEffect(() => {
    onlineRequestRef.current += 1
    setOnlineQuery(cleanSubtitleQuery(file.name).title)
    setOnlineCandidates([])
    setOnlineCached([])
    setOnlineLoading(false)
    setOnlineDownloading(null)
    setOnlineSearched(false)
    setOnlineError(null)
    setSubtitleTab('local')
    setSubtitleItems([])
    setActiveTrack(-1)
    pendingLocalSubtitleRef.current = null
  }, [file.name, file.path])

  // 第二次播放同一视频：自动挂载最近下载的字幕（缓存命中，不联网），保证「已下载字幕自动选中」
  useEffect(() => {
    if (file.remote) return
    let active = true
    const path = file.path
    void (async () => {
      const cached = await ipc.subtitleCached(infoHash, path).catch(() => null)
      const candidate = cached?.success && cached.data?.[0]
      if (!active || !candidate) return
      const result = await ipc.subtitleDownload(infoHash, path, candidate).catch(() => null)
      if (!active || fileRef.current.path !== path || !result?.success || !result.data) return
      const { text, ext, candidate: saved } = result.data
      const vtt = ext === 'vtt' ? text : srtToVtt(text)
      const url = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' }))
      localSubtitleUrlsRef.current.push(url)
      const baseName = saved.release.replace(/\.[^.]+$/, '') || `subtitle-${saved.id}`
      const name = `${baseName} [OpenSubtitles ${saved.language.toUpperCase()}]`
      pendingLocalSubtitleRef.current = name
      setSubtitleItems((items) => [
        { name, path: `online:${saved.id}`, url, language: saved.language.toUpperCase(), score: 100 },
        ...items.filter((item) => item.path !== `online:${saved.id}`)
      ])
      setOnlineCached((items) => items.some((item) => item.id === saved.id) ? items : [{ ...saved, downloaded: true }, ...items])
    })()
    return () => { active = false }
  }, [infoHash, file.path, file.remote])

  // 打开在线分段时列出已下载字幕：只读本地缓存，不联网（未配 Key 也能看到已缓存条目）
  useEffect(() => {
    if (!subtitleOpen || subtitleTab !== 'online' || file.remote) return
    let active = true
    void ipc.subtitleCached(infoHash, file.path).then((result) => {
      if (active && result.success && result.data) setOnlineCached(result.data)
    }).catch(() => undefined)
    return () => { active = false }
  }, [subtitleOpen, subtitleTab, infoHash, file.path, file.remote])

  // 字幕轨挂载：等播放器与字幕 URL 都就绪后执行；按匹配度自动选中首选（本地加载的字幕优先）
  useEffect(() => {
    const player = playerRef.current
    if (!playerReady || !player || player.isDisposed() || !subtitleItems.length) return
    const added: RemoteTrackElement[] = []
    // 排序已由 rankSubtitles 给出：本地加载的字幕优先，其次第一条匹配度足够的
    const pendingName = pendingLocalSubtitleRef.current?.toLowerCase()
    const auto = pendingName ? subtitleItems.findIndex((item) => item.name.toLowerCase() === pendingName) : (() => {
      const best = pickAutoSubtitle(subtitleItems)
      return best ? subtitleItems.findIndex((item) => item.path === best.path) : -1
    })()
    subtitleItems.forEach((item, index) => {
      // manualCleanup=true：重试重新挂源时视频轨道被清理，字幕轨需要保留并手动移除
      const element = player.addRemoteTextTrack({ kind: 'subtitles', srclang: 'zh', label: item.language ? `${item.language} · ${item.name}` : item.name, src: item.url }, true) as RemoteTrackElement
      added.push(element)
      if (index === auto) element.track.mode = 'showing'
    })
    pendingLocalSubtitleRef.current = null
    trackElementsRef.current = added
    setActiveTrack(auto)
    // 轨内容异步加载，稍后再套用延迟
    if (cueDelayRef.current) window.setTimeout(() => applyCueDelay(cueDelayRef.current), 600)
    return () => {
      trackElementsRef.current = []
      if (player.isDisposed()) return
      for (const element of added) { try { player.removeRemoteTextTrack(element) } catch { /* 销毁竞争时忽略 */ } }
    }
  }, [playerReady, subtitleItems, file.name])

  // 本地字幕：读取 srt/vtt 文本（srt 转成 vtt），blob URL 走与远端字幕相同的挂载通道
  const loadLocalSubtitle = (files: FileList | null) => {
    const chosen = files?.[0]
    if (!chosen) return
    void (async () => {
      try {
        const text = await chosen.text()
        const vtt = /\.srt$/i.test(chosen.name) ? srtToVtt(text) : text
        const url = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' }))
        localSubtitleUrlsRef.current.push(url)
        const name = chosen.name.replace(/\.[^.]+$/, '')
        pendingLocalSubtitleRef.current = name
        // 本地字幕排在首位并标记为满分匹配，自动选中逻辑会优先用它
        setSubtitleItems((items) => [{ name, path: `local:${name}`, url, language: subtitleLanguage(chosen.name), score: 100 }, ...items.filter((item) => item.name !== name)])
      } catch { /* 读取失败静默忽略 */ }
    })()
  }

  // 在线字幕：搜索。搜索词默认取文件名清洗结果，用户可改；结果由主进程排序后返回
  const searchOnlineSubtitles = async () => {
    if (file.remote || onlineLoading) return
    const query = onlineQuery.trim()
    if (!query) return
    const requestId = ++onlineRequestRef.current
    setOnlineLoading(true)
    setOnlineError(null)
    setOnlineSearched(true)
    setOnlineCandidates([])
    try {
      const result = await ipc.subtitleSearch(infoHash, file.path, query)
      if (requestId !== onlineRequestRef.current) return
      if (!result.success || !result.data) { setOnlineError(result.error || SUBTITLE_ERROR.unknown); return }
      setOnlineCandidates(result.data.candidates)
      setOnlineCached(result.data.cached)
      setOnlineQuery(result.data.query)
    } catch {
      setOnlineError(SUBTITLE_ERROR.network)
    } finally {
      setOnlineLoading(false)
    }
  }

  // 在线字幕：下载 → 转 VTT → 走本地字幕同一条 blob 挂载通道，并自动选中
  const downloadOnlineSubtitle = async (candidate: OnlineSubtitleCandidate) => {
    if (file.remote || onlineDownloading) return
    if (/^(ass|ssa|sub)$/i.test(candidate.format)) { pushToast(t('player.subtitleUnsupported')); return }
    const path = file.path
    setOnlineDownloading(candidate.id)
    setOnlineError(null)
    try {
      const result = await ipc.subtitleDownload(infoHash, path, candidate)
      // 下载期间切了集：不要把这个字幕挂到下一部视频上
      if (fileRef.current.path !== path) return
      if (!result.success || !result.data) { setOnlineError(result.error || SUBTITLE_ERROR.downloadFailed); return }
      const { text, ext, candidate: saved } = result.data
      const vtt = ext === 'vtt' ? text : srtToVtt(text)
      const url = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' }))
      localSubtitleUrlsRef.current.push(url)
      const baseName = saved.release.replace(/\.[^.]+$/, '') || `subtitle-${saved.id}`
      const name = `${baseName} [OpenSubtitles ${saved.language.toUpperCase()}]`
      pendingLocalSubtitleRef.current = name
      setSubtitleItems((items) => [
        { name, path: `online:${saved.id}`, url, language: saved.language.toUpperCase(), score: 100 },
        ...items.filter((item) => item.path !== `online:${saved.id}`)
      ])
      setOnlineCached((items) => [{ ...saved, downloaded: true }, ...items.filter((item) => item.id !== saved.id)])
      setOnlineCandidates((items) => items.filter((item) => item.id !== saved.id))
      pushToast(t('player.subtitleLoaded'))
      setSubtitleTab('local')
    } catch {
      setOnlineError(SUBTITLE_ERROR.network)
    } finally {
      setOnlineDownloading(null)
    }
  }

  const showToast = (text: string | null) => {
    window.clearTimeout(toastTimerRef.current)
    setToast(text)
    if (text) toastTimerRef.current = window.setTimeout(() => setToast(null), 3500)
  }

  const videoElement = () => (containerRef.current?.querySelector('video') ?? null) as HTMLVideoElement | null

  // ── 3D 视角 ────────────────────────────────────────────────
  // 单眼：CSS object-view-box 裁剪 + 画幅切到单眼比例；红蓝合并：WebGL 画布接管渲染（拖拽可微调视差）。
  // 在 loadedmetadata 与设置变化时应用（兼容播放换源后会再次触发 loadedmetadata）
  const stopStereoGl = () => {
    anaglyphRendererRef.current?.dispose()
    anaglyphRendererRef.current = null
    anaglyphCanvasRef.current?.remove()
    anaglyphCanvasRef.current = null
  }

  // 球面视野限制：VR180 只有前方半球有画面，yaw/pitch 收在 fov 覆盖范围内，防拖出黑边
  const clampCamera = (camera: StereoCamera): StereoCamera => {
    const fov = Math.min(120, Math.max(30, camera.fov))
    const limit = Math.max(5, 90 - fov / 2)
    return { fov, yaw: Math.max(-limit, Math.min(limit, camera.yaw)), pitch: Math.max(-limit, Math.min(limit, camera.pitch)) }
  }
  const pushCamera = () => {
    anaglyphRendererRef.current?.setMode({ projection: 'sphere', layout: stereoRef.current.layout === 'tb' ? 'tb' : 'sbs', output: stereoRef.current.output, camera: cameraRef.current })
    // 暂停/缓冲时没有新帧回调，拖拽与缩放必须手动重绘
    anaglyphRendererRef.current?.render()
  }

  // 拖拽语义随投影切换：球面 = 旋转视角（画面跟手，滚轮缩放，双击复位）；
  // 平面红蓝 = 水平微调视差（对齐不准的片源），拖一整屏宽约 ±10%
  const onStereoPointerDown = (event: PointerEvent) => {
    const canvas = anaglyphCanvasRef.current
    if (!canvas) return
    const startX = event.clientX
    const startY = event.clientY
    try { canvas.setPointerCapture(event.pointerId) } catch { /* 指针已释放时忽略 */ }
    if (stereoRef.current.projection === 'sphere') {
      const startCamera = cameraRef.current
      const move = (moveEvent: PointerEvent) => {
        // 按实际视场角折算每像素角度再乘灵敏度系数：水平用水平视场角（全景宽幅下大于垂直），
        // 分屏时每个视角只占一半宽度
        const fov = cameraRef.current.fov
        const boxAspect = canvas.clientWidth > 0 && canvas.clientHeight > 0 ? canvas.clientWidth / canvas.clientHeight : 16 / 9
        const viewAspect = boxAspect / (stereoRef.current.output === 'dual' ? 2 : 1)
        const degPerPxX = STEREO_DRAG_SENSITIVITY * (2 * Math.atan(Math.tan((fov / 2) * Math.PI / 180) * viewAspect) * 180 / Math.PI) / Math.max(1, canvas.clientWidth)
        const degPerPxY = STEREO_DRAG_SENSITIVITY * fov / Math.max(1, canvas.clientHeight)
        cameraRef.current = clampCamera({ fov, yaw: startCamera.yaw - (moveEvent.clientX - startX) * degPerPxX, pitch: startCamera.pitch + (moveEvent.clientY - startY) * degPerPxY })
        pushCamera()
      }
      const finish = () => {
        canvas.removeEventListener('pointermove', move)
        canvas.removeEventListener('pointerup', finish)
        canvas.removeEventListener('pointercancel', finish)
      }
      canvas.addEventListener('pointermove', move)
      canvas.addEventListener('pointerup', finish)
      canvas.addEventListener('pointercancel', finish)
      return
    }
    const start = parallaxRef.current
    const move = (moveEvent: PointerEvent) => {
      const next = Math.max(-0.1, Math.min(0.1, start + (moveEvent.clientX - startX) / canvas.clientWidth * 0.2))
      parallaxRef.current = next
      anaglyphRendererRef.current?.setMode({ projection: 'flat', layout: stereoRef.current.layout === 'tb' ? 'tb' : 'sbs', parallax: next })
      anaglyphRendererRef.current?.render()
    }
    const finish = () => {
      canvas.removeEventListener('pointermove', move)
      canvas.removeEventListener('pointerup', finish)
      canvas.removeEventListener('pointercancel', finish)
      showToast(t('player.parallax', { value: `${Math.round(parallaxRef.current * 1000) / 10}%` }))
    }
    canvas.addEventListener('pointermove', move)
    canvas.addEventListener('pointerup', finish)
    canvas.addEventListener('pointercancel', finish)
  }
  const onStereoDblClick = () => {
    if (stereoRef.current.projection === 'sphere') {
      cameraRef.current = { yaw: 0, pitch: 0, fov: 90 }
      pushCamera()
      showToast(t('player.cameraReset'))
      return
    }
    parallaxRef.current = 0
    anaglyphRendererRef.current?.setMode({ projection: 'flat', layout: stereoRef.current.layout === 'tb' ? 'tb' : 'sbs', parallax: 0 })
    anaglyphRendererRef.current?.render()
    showToast(t('player.parallaxReset'))
  }
  const onStereoWheel = (event: WheelEvent) => {
    if (stereoRef.current.projection !== 'sphere') return
    event.preventDefault()
    cameraRef.current = clampCamera({ ...cameraRef.current, fov: cameraRef.current.fov * (event.deltaY > 0 ? 1.1 : 1 / 1.1) })
    pushCamera()
  }
  // 画布监听只注册一次，但经 ref 委托到最新 handler：热更新/重渲染后拖拽始终走当前代码
  const stereoPointerDownRef = useRef(onStereoPointerDown); stereoPointerDownRef.current = onStereoPointerDown
  const stereoDblClickRef = useRef(onStereoDblClick); stereoDblClickRef.current = onStereoDblClick
  const stereoWheelRef = useRef(onStereoWheel); stereoWheelRef.current = onStereoWheel

  const startStereoGl = (video: HTMLVideoElement, mode: StereoMode) => {
    const parent = video.parentNode
    if (!parent) return
    // 兼容播放换源后 <video> 节点被替换：画布要跟着重挂
    if (anaglyphCanvasRef.current && anaglyphCanvasRef.current.parentNode !== parent) stopStereoGl()
    let canvas = anaglyphCanvasRef.current
    if (!canvas) {
      canvas = document.createElement('canvas')
      canvas.className = mode.projection === 'sphere' ? 'anaglyph-canvas sphere-canvas' : 'anaglyph-canvas'
      canvas.addEventListener('pointerdown', (event) => stereoPointerDownRef.current(event))
      canvas.addEventListener('dblclick', () => stereoDblClickRef.current())
      canvas.addEventListener('wheel', (event) => stereoWheelRef.current(event), { passive: false })
      video.after(canvas)
      anaglyphCanvasRef.current = canvas
      try {
        anaglyphRendererRef.current = new StereoGLRenderer(canvas)
        // 上下文丢失/首帧绘制出错：摘掉画布回退原画面并提示，避免黑屏盖住视频
        anaglyphRendererRef.current.onFailure = () => { stopStereoGl(); showToast(t('player.anaglyphUnsupported')) }
      } catch {
        stopStereoGl()
        showToast(t('player.anaglyphUnsupported'))
        return
      }
    }
    // 投影切换不重挂画布，只更新类名（光标语义随拖拽行为变化）
    canvas.className = mode.projection === 'sphere' ? 'anaglyph-canvas sphere-canvas' : 'anaglyph-canvas'
    anaglyphRendererRef.current?.setMode({
      projection: mode.projection,
      layout: mode.layout === 'tb' ? 'tb' : 'sbs',
      output: mode.output,
      parallax: parallaxRef.current,
      camera: cameraRef.current
    })
    anaglyphRendererRef.current?.start(video)
    // 暂停状态下切模式也要立刻出画面（rVFC 要等下一帧才触发）
    anaglyphRendererRef.current?.render()
  }

  const applyStereo = () => {
    const player = playerRef.current
    const video = videoElement()
    if (!player || player.isDisposed() || !video || !video.videoWidth) return
    const style = video.style as CSSStyleDeclaration & { objectViewBox: string }
    const mode = stereoRef.current
    const display = mode.layout === 'off' ? null : stereoDisplay(mode, video.videoWidth, video.videoHeight)
    // 播放器盒子固定为容器大小（fill 模式），画幅由 3D 渲染器/裁剪自行控制：
    // 非 3D 播放视频内容 contain 加黑边（不再随容器拉伸变形）；3D 模式保持 fill，
    // 挤压封装的单眼裁剪依赖它拉伸回整帧比例；竖屏片源不可能是挤压的左右/上下封装，
    // 即使误命中 3D 提示也必须保持 contain，否则会被横向拉伸
    video.style.objectFit = display && video.videoWidth >= video.videoHeight ? 'fill' : 'contain'
    if (!display) {
      stopStereoGl()
      style.objectViewBox = ''
      return
    }
    if (display.kind === 'crop') {
      stopStereoGl()
      style.objectViewBox = display.viewBox
      return
    }
    style.objectViewBox = ''
    startStereoGl(video, mode)
  }
  const applyStereoRef = useRef(applyStereo)
  applyStereoRef.current = applyStereo
  useEffect(() => { applyStereoRef.current() }, [stereo, playerReady])

  // 容器立体元数据探测（文件名提示的补充）：立体关闭且未命中文件名提示时，读 ffprobe 的
  // stereo_mode / spherical 标记自动预选 VR180/SBS/TB；用户手动切换或记忆不受影响，
  // 部分下载的文件探测可能失败（moov 缺失），失败保持现状
  useEffect(() => {
    let active = true
    void (async () => {
      try {
        const detected = await ipc.stereoProbe(infoHash, file.path)
        if (!active || !detected) return
        setStereo((current) => current.layout === 'off' ? detected : current)
      } catch { /* 探测失败保持现状 */ }
    })()
    return () => { active = false }
  }, [infoHash, file.path])

  const stamp = () => {
    const now = new Date()
    const pad = (value: number) => String(value).padStart(2, '0')
    return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  }

  // 截屏：当前帧画到 canvas 导出 PNG，走系统保存对话框
  const snapshot = async () => {
    const video = videoElement()
    if (!video || !video.videoWidth) { showToast(t('player.noFrame')); return }
    try {
      const canvas = document.createElement('canvas')
      // 3D 视角开启时，截图只取当前单眼画面
      const crop = stereoCropRect(stereoRef.current, video.videoWidth, video.videoHeight)
      canvas.width = crop ? crop.width : video.videoWidth
      canvas.height = crop ? crop.height : video.videoHeight
      const context = canvas.getContext('2d')
      if (crop) context?.drawImage(video, crop.left, crop.top, crop.width, crop.height, 0, 0, crop.width, crop.height)
      else context?.drawImage(video, 0, 0)
      const result = await ipc.saveMediaFile(`${file.name.replace(/\.[^.]+$/, '')}_${stamp()}.png`, canvas.toDataURL('image/png'))
      showToast(result.success ? t('player.snapshotSaved', { path: result.data ?? '' }) : result.canceled ? null : result.error || t('player.snapshotFailed'))
    } catch { showToast(t('player.snapshotNotReady')) }
  }

  // 片段录制：开始前先选保存路径，录制中分片流式写盘（内存不随时长增长）；
  // captureStream 只取媒体本身，不含控制条
  const stopRecording = () => { if (recorderRef.current?.state === 'recording') recorderRef.current.stop() }

  const startRecording = async () => {
    const video = videoElement()
    // TS 的 DOM 类型库还没有 captureStream，运行时 Chromium 一直支持
    const capture = (video as (HTMLVideoElement & { captureStream?: () => MediaStream }) | null)?.captureStream?.bind(video)
    if (!video || !video.videoWidth || typeof capture !== 'function') { showToast(t('player.recordUnsupported')); return }
    const begin = await ipc.recordBegin(`${file.name.replace(/\.[^.]+$/, '')}_${stamp()}.webm`)
    if (!begin.success || !begin.data) { showToast(begin.canceled ? null : begin.error || t('player.recordBeginFailed')); return }
    const session = begin.data
    const mimeType = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'].find((type) => MediaRecorder.isTypeSupported(type))
    const recorder = new MediaRecorder(capture(), mimeType ? { mimeType, videoBitsPerSecond: 6_000_000 } : undefined)
    recorder.ondataavailable = (event) => {
      if (!event.data.size) return
      void event.data.arrayBuffer().then((buffer) => ipc.recordAppend(session.id, new Uint8Array(buffer))).catch(() => undefined)
    }
    recorder.onstop = () => {
      window.clearInterval(recordTimerRef.current)
      setRecording(false)
      recorderRef.current = null
      recordSessionRef.current = null
      void ipc.recordEnd(session.id).then((result) => showToast(result.success ? t('player.recordSaved', { path: result.data ?? '' }) : result.error || t('player.recordSaveFailed'))).catch(() => showToast(t('player.recordSaveFailed')))
    }
    recorder.start(1000)
    recorderRef.current = recorder
    recordSessionRef.current = session.id
    setRecordSeconds(0)
    setRecording(true)
    recordTimerRef.current = window.setInterval(() => setRecordSeconds((value) => value + 1), 1000)
  }

  // 截图/录制按钮已移出控制条，改为播放器右缘悬浮工具（stage JSX 直接渲染，随 recording 状态切换样式）

  // 3D 菜单状态同步：当前模式在菜单里打勾，开启（非关闭）时按钮点亮
  useEffect(() => {
    stereoEntriesRef.current.forEach(({ item, mode }) => {
      if (mode) { try { item.selected(stereoEqual(mode, stereo)) } catch { /* 组件已销毁 */ } }
    })
    const button = stereoMenuRef.current
    if (!button) return
    if (stereo.layout === 'off') button.removeClass('vjs-btv-stereo-on')
    else button.addClass('vjs-btv-stereo-on')
  }, [stereo, playerReady])

  useEffect(() => {
    let active = true
    const controller = new AbortController()
    const WAITING_TEXT = t('player.waitingData')

    const saveProgress = () => {
      const current = playerRef.current
      if (!current || current.isDisposed()) return
      const position = current.currentTime() ?? 0
      const duration = current.duration() ?? 0
      if (!Number.isFinite(position) || position < 1) return
      // 看完（≥98%）即清除记录，下次从头播放
      if (duration > 0 && position >= duration * 0.98) { void ipc.setProgress(infoHash, file.path, 0, 0); return }
      void ipc.setProgress(infoHash, file.path, position, duration)
    }

    // 就绪进度文案（B6）：显示已下载百分比与缺失字节，等待久了附带说明
    const readinessText = (info: StreamReadyInfo, waitedMs: number) => {
      const percent = info.fileLength > 0
        ? Math.min(100, Math.round((info.fileCompleted / info.fileLength) * 100))
        : info.totalPieces > 0 ? Math.round((info.downloadedPieces / info.totalPieces) * 100) : 0
      const missingBytes = info.complete ? 0 : info.missing.reduce((sum, range) => sum + Math.max(0, range.end - range.start + 1), 0)
      const progressText = t('player.waitingProgress', { percent, missing: formatSize(missingBytes) })
      return waitedMs >= 8000 ? `${progressText} · ${t('player.waitingDataLong', { seconds: Math.floor(waitedMs / 1000) })}` : progressText
    }

    const attach = (streamUrl: string) => {
      if (!active || !containerRef.current) return
      const element = document.createElement('video')
      element.className = 'video-js vjs-big-play-centered'
      element.setAttribute('playsinline', '')
      // 流服务带 CORS 头：声明 anonymous 后 canvas 不被污染，截屏/录制才能拿到画面
      element.setAttribute('crossorigin', 'anonymous')
      containerRef.current.replaceChildren(element)
      const source = { src: streamUrl, type: file.remote?.mimeType || getMime(file.name) }
      // playbackRates 会让 video.js 在控制条自动挂上倍速菜单按钮；
      // fill（而非 fluid）：播放器盒子固定为容器大小，fluid 会按片源宽高比注入 padding-top
      // 把控制条顶出可视区（3D 全景 1:1 / 竖幅片源必现）
      const player = videojs(element, { controls: true, autoplay: false, preload: 'auto', fill: true, responsive: true, language: 'zh-CN', playbackRates: [0.5, 0.75, 1, 1.25, 1.5, 2], sources: [source] })
      playerRef.current = player
      setControlsHidden(false)
      controlsCleanupRef.current?.()
      const syncControlsHidden = () => {
        if (player.isDisposed()) return
        const fullscreen = !!document.fullscreenElement || (typeof player.isFullscreen === 'function' && player.isFullscreen())
        const inactive = (typeof player.userActive === 'function' && player.userActive() === false) || player.hasClass('vjs-user-inactive')
        setControlsHidden(!!fullscreen && inactive)
      }
      player.on('userinactive', syncControlsHidden)
      player.on('useractive', syncControlsHidden)
      player.on('fullscreenchange', syncControlsHidden)
      document.addEventListener('fullscreenchange', syncControlsHidden)
      controlsCleanupRef.current = () => { document.removeEventListener('fullscreenchange', syncControlsHidden) }
      let lastVolumeSave = 0
      // 音量/倍速变化时持久化（拖动音量条会密集触发，做节流）
      player.on('volumechange', () => { const now = Date.now(); if (now - lastVolumeSave < 400) return; lastVolumeSave = now; localStorage.setItem(VOLUME_KEY, String(player.volume() ?? 1)) })
      player.on('ratechange', () => { if (!player.isDisposed()) localStorage.setItem(RATE_KEY, String(player.playbackRate() ?? 1)) })
      // 字幕按钮融入控制条（插在全屏按钮前），随控制条一起自动隐藏；截图/录制在右缘悬浮工具
      try {
        const VjsButton = videojs.getComponent('Button') as unknown as new (player: VjsPlayer, options?: { onClick?: () => void }) => VjsControlButton
        class BtvControlButton extends VjsButton {
          handleClick() { (this as unknown as { options_: { onClick?: () => void } }).options_.onClick?.() }
        }
        const bar = (player as unknown as { controlBar: VjsControlBar }).controlBar
        const addBeforeFullscreen = (button: unknown) => {
          const index = bar.children().indexOf(bar.getChild('fullscreenToggle'))
          bar.addChild(button, undefined, index < 0 ? bar.children().length : index)
        }
        // CC：video.js 内置字幕菜单，自动列出所有字幕轨（含后加载的本地字幕）
        const SubsCapsButton = videojs.getComponent('SubsCapsButton') as unknown as (new (player: VjsPlayer) => VjsControlButton) | undefined
        if (SubsCapsButton) addBeforeFullscreen(new SubsCapsButton(player))
        if (file.type !== 'audio') {
          const loadSubButton = new BtvControlButton(player, { onClick: () => subtitleInputRef.current?.click() })
          loadSubButton.controlText(t('player.loadSubtitleTitle'))
          loadSubButton.addClass('vjs-btv-loadsub')
          addBeforeFullscreen(loadSubButton)
        }
        // 3D 视角菜单：按封装方式分组（关 / 平面·左右并排 / 平面·上下排列 / 球面 VR180 各输出），
        // 点开直接选择，不再逐次循环；分组标题行（vjs-menu-title）仅作视觉分隔、不可选
        const VjsMenuButton = videojs.getComponent('MenuButton') as unknown as (new (player: VjsPlayer, options?: { title?: string; controlText?: string }) => VjsMenuButtonLike) | undefined
        const VjsMenuItem = videojs.getComponent('MenuItem') as unknown as (new (player: VjsPlayer, options?: { label?: string; selectable?: boolean; selected?: boolean }) => VjsMenuItemLike) | undefined
        if (VjsMenuButton && VjsMenuItem) {
          const items: VjsMenuItemLike[] = []
          const entries: Array<{ item: VjsMenuItemLike; mode: StereoMode | null }> = []
          const makeItem = (mode: StereoMode) => {
            const item = new VjsMenuItem(player, { label: stereoItemLabel(mode), selectable: true, selected: stereoEqual(mode, stereoRef.current) })
            item.on('click', () => stereoSelectRef.current(mode))
            item.addClass('vjs-btv-stereo-item')
            items.push(item)
            entries.push({ item, mode })
          }
          const makeGroup = (label: string) => {
            const title = new VjsMenuItem(player, { label, selectable: false })
            title.addClass('vjs-menu-title')
            title.addClass('vjs-btv-stereo-group')
            items.push(title)
            entries.push({ item: title, mode: null })
          }
          class BtvStereoMenuButton extends VjsMenuButton {
            createItems() {
              makeItem(STEREO_OFF)
              makeGroup(stereoGroupLabel('sbs'))
              makeItem({ layout: 'sbs', output: 'anaglyph', projection: 'flat' })
              makeItem({ layout: 'sbs', output: 'left', projection: 'flat' })
              makeItem({ layout: 'sbs', output: 'right', projection: 'flat' })
              makeItem({ layout: 'sbs', output: 'dual', projection: 'flat' })
              makeGroup(stereoGroupLabel('tb'))
              makeItem({ layout: 'tb', output: 'anaglyph', projection: 'flat' })
              makeItem({ layout: 'tb', output: 'left', projection: 'flat' })
              makeItem({ layout: 'tb', output: 'right', projection: 'flat' })
              makeItem({ layout: 'tb', output: 'dual', projection: 'flat' })
              makeGroup(stereoGroupLabel('sphere'))
              makeItem({ layout: 'sbs', output: 'anaglyph', projection: 'sphere' })
              makeItem({ layout: 'sbs', output: 'left', projection: 'sphere' })
              makeItem({ layout: 'sbs', output: 'right', projection: 'sphere' })
              makeItem({ layout: 'sbs', output: 'dual', projection: 'sphere' })
              stereoEntriesRef.current = entries
              return items
            }
          }
          const stereoMenu = new BtvStereoMenuButton(player, { title: t('player.stereoSection'), controlText: t('player.stereoSection') })
          // 分组标题只是视觉分隔：摘掉 Video.js 给它们挂的“点击收起菜单”监听，点标题不会误关菜单
          const menuApi = stereoMenu as unknown as { menu?: { removeEventListenerForItem?: (item: unknown) => void } }
          for (const entry of entries) {
            if (!entry.mode) menuApi.menu?.removeEventListenerForItem?.(entry.item)
          }
          stereoMenu.addClass('vjs-btv-stereo')
          stereoMenuRef.current = stereoMenu
          addBeforeFullscreen(stereoMenu)
        }
        // 画中画：浏览器不支持时按钮不出现
        if (document.pictureInPictureEnabled) {
          const pipButton = new BtvControlButton(player, { onClick: () => void togglePictureInPicture() })
          pipButton.controlText(t('player.shortcutPip'))
          pipButton.addClass('vjs-btv-pip')
          addBeforeFullscreen(pipButton)
        }
      } catch { /* 控制条结构变化时按钮缺失不影响播放 */ }
      // 播放失败要区分两件事，否则「数据还没下载」会被误报成「格式不支持」：
      //   · 流服务仍返回 404 → 文件还没落盘，继续等（MKV 等容器同样适用，不能一上来就判死）
      //   · 流服务已经 200/206 但 Chromium 仍报错 → 才是真的容器/编码不支持
      let recovering = false
      player.on('error', () => {
        if (!active || recovering) return
        recovering = true
        void (async () => {
          let shouldReload = false
          try {
            // 远端在线播放没有「等数据落盘」的概念：出错即给准确文案（分片过期 / 编码不支持 / 源站拦截），
            // 不能套用下载任务的「探测到 ready → 编码不支持」判定——清单 URL 恒为 200，分片错误会被误判
            if (fileRef.current.remote) {
              const state = await probeStream(streamUrl, controller.signal)
              if (!active) return
              setLoading(false)
              setError(t(state === 'ready' ? 'player.remotePlaybackError' : 'player.remoteStreamError'))
              return
            }
            // 下载任务：用主进程 streamReady（头/尾/续播窗口）判定，不再拿 bytes=0-0 当解码失败依据
            if (!file.localPath) {
              const currentFile = fileRef.current
              const duration = player.isDisposed() ? 0 : player.duration() ?? 0
              const readReady = async () => {
                const offset = byteOffsetFor(player.isDisposed() ? 0 : player.currentTime() ?? 0, duration, currentFile.size || 0)
                const result = await ipc.streamReady(infoHash, currentFile.path, offset).catch(() => null)
                return result?.success && result.data ? result.data : null
              }
              const initial = await readReady()
              if (!active) return
              // 错误发生时请求区间已就绪（头/尾/续播窗口 + 当前位置都已下载）：是真的解码问题
              if (initial?.ready) {
                setLoading(false)
                setError(t('player.unsupportedCodec'))
                return
              }
              const deadline = Date.now() + 300_000
              while (active && Date.now() < deadline) {
                setStatusText(WAITING_TEXT)
                setLoading(true)
                await new Promise((resolve) => setTimeout(resolve, 3000))
                if (!active) return
                const readiness = await readReady()
                if (!active) return
                if (!readiness) continue
                setStatusText(readinessText(readiness, 0))
                if (readiness.ready) { shouldReload = true; break }
              }
              if (shouldReload) return
              if (active) { setLoading(false); setError(t('player.waitTimeout')) }
              return
            }
            // 本地媒体总在磁盘上：出错即容器/编码不支持
            const state = await probeStream(streamUrl, controller.signal)
            if (!active) return
            setLoading(false)
            setError(t(state === 'ready' ? 'player.unsupportedCodec' : 'player.streamError'))
          } finally {
            recovering = false
            // 只有「等到数据就绪」才重新挂载重试；已经 setError 时不再 reload（避免反复触发 error）
            if (shouldReload && active && !player.isDisposed()) {
              setLoading(false)
              player.src(source)
              player.load()
            }
          }
        })()
      })
      // 观看进度：节流保存 + 暂停时保存，元数据就绪后恢复上次位置
      player.on('timeupdate', () => { const now = Date.now(); if (now - lastSaveRef.current < 5000) return; lastSaveRef.current = now; saveProgress() })
      // 片头/片尾自动跳过（B6）：标记按剧集记忆，同剧各集共用；同一次跳过 3 秒内不重复触发
      player.on('timeupdate', () => {
        const key = seriesKeyOf(fileRef.current.name)
        const decision = skipDecision(player.currentTime() ?? 0, player.duration() ?? 0, marksRef.current[key] || {}, skipEnabledRef.current)
        if (!decision) return
        const guard = lastSkipRef.current
        if (guard.action === decision.action && Date.now() - guard.at < 3000) return
        lastSkipRef.current = { action: decision.action, at: Date.now() }
        if (decision.action === 'intro') { player.currentTime(decision.target); pushToast(decision.label); return }
        // 片尾：能连播就切下一集，否则退到片尾前 0.5 秒
        const list = playlistRef.current
        const index = list.findIndex((item) => item.infoHash === infoHash && item.file.path === fileRef.current.path)
        if (autoPlayRef.current && index >= 0 && index < list.length - 1) onSelectFileRef.current(list[index + 1])
        else player.currentTime(Math.max(0, decision.target - 0.5))
      })
      player.on('pause', saveProgress)
      // 注意：不再在 seeked 时调用 prioritizeStream——aria2 对 ACTIVE 任务的 changeOption(bt-prioritize-piece)
      // 会 pause+重启整个 BT 任务（叠加 check-integrity 即全量重哈希），净负面收益。
      player.one('loadedmetadata', () => {
        if (!active) return
        // 先恢复全局音量/倍速记忆，再处理续播定位
        if (!player.isDisposed()) { player.volume(savedVolume()); player.playbackRate(savedRate()) }
        void (async () => {
          const progress = await ipc.getProgress(infoHash, file.path).catch(() => null)
          if (!active || !progress || player.isDisposed()) return
          const duration = player.duration() ?? progress.duration
          if (progress.position >= 5 && (!duration || progress.position < duration * 0.98)) {
            player.currentTime(progress.position)
            setResumeNotice(`已从 ${formatTime(progress.position)} 继续播放`)
            window.setTimeout(() => setResumeNotice(null), 3000)
          }
        })()
      })
      // 3D 视角：元数据就绪后应用裁剪与画幅（兼容播放换源后会再次触发）
      player.on('loadedmetadata', () => { if (active) applyStereoRef.current() })
      // 进度条雪碧图：元数据就绪后延后 3 秒再取图（抽帧较重）；未完整下载的文件返回空，只保留时间条
      player.one('loadedmetadata', () => {
        window.setTimeout(() => {
          if (!active || player.isDisposed()) return
          void ipc.spriteGet(infoHash, file.path).then((result) => {
            if (!active || player.isDisposed() || !result.success || !result.data) return
            player.one('dispose', mountSpritePreview(player, result.data))
          }).catch(() => undefined)
        }, 3000)
      })
      // 播完自动连播：切到播放列表中的下一个媒体（新文件未就绪时由探测重试逻辑接管）
      player.on('ended', () => {
        if (!active || !autoPlayRef.current) return
        const list = playlistRef.current
        const index = list.findIndex((item) => item.infoHash === infoHash && item.file.path === fileRef.current.path)
        if (index >= 0 && index < list.length - 1) onSelectFileRef.current(list[index + 1])
      })
      setPlayerReady((value) => value + 1)
      setLoading(false)
    }

    const init = async () => {
      try {
        // 远端嗅探源走 /proxy 回源（回填嗅探到的 Referer/UA/Cookie，同源保住截图/录制）；
        // 本地媒体走 /local 注册路由；下载任务走 /stream（同一套 token 与 Range 行为）
        let streamUrl: string
        if (file.remote) {
          const result = await ipc.getProxyUrl(file.remote)
          if (!result.success || !result.data) throw new Error(result.error || t('player.remoteStreamError'))
          streamUrl = result.data
        } else {
          streamUrl = file.localPath ? await ipc.getLocalMediaUrl(file.localPath) : await ipc.getStreamUrl(infoHash, file.path)
        }
        if (!active) return
        const isDownloadTask = !file.localPath && !file.remote
        // 播放前必须确保任务真的在下载：媒体库里的任务可能处于「未开始/已暂停」状态。
        // preparePlayback 一次原子完成「播放文件并入选择集（并集）+ 分片优先 + unpause」，
        // 且任务仍处于 paused/waiting 时合并下发 changeOption，不会触发 BT 任务重启/重哈希。
        // 续播位置对应的字节偏移：一并纳入 priority 与就绪判定（否则续播点未下载时会被误判成格式不支持）
        let resumeOffset = 0
        if (isDownloadTask) {
          const saved = await ipc.getProgress(infoHash, file.path).catch(() => null)
          if (saved && saved.duration > 0 && saved.position >= 5 && saved.position < saved.duration * 0.98) {
            resumeOffset = byteOffsetFor(saved.position, saved.duration, fileRef.current.size || 0)
          }
          const prepared = await ipc.preparePlayback(infoHash, { filePath: file.path, offsetBytes: resumeOffset }).catch(() => null)
          if (!active) return
          if (prepared && !prepared.success) throw new Error(prepared.error || t('player.initFailed'))
        }
        if (file.remote) {
          // 远端源无需等待下载：单次探活（Range 0-0），失败给专属文案（源站校验 Referer / 链接过期）
          const state = await probeStream(streamUrl, controller.signal)
          if (!active) return
          if (state !== 'ready') { setLoading(false); setError(t('player.remoteStreamError')); return }
          setStatusText(t('player.preparing'))
          attach(streamUrl)
          return
        }
        // 边下边播：用主进程 streamReady 判定头/尾（moov）/续播窗口是否就绪，并显示进度；
        // 就绪后挂载播放器（避免一次 404 就报错，也避免尾部 moov 未下载时误判格式不支持）。
        let waitedMs = 0
        const deadline = Date.now() + 600_000
        for (;;) {
          if (!active) return
          if (isDownloadTask) {
            const result = await ipc.streamReady(infoHash, file.path, resumeOffset).catch(() => null)
            if (!active) return
            if (result?.success && result.data) {
              const readiness = result.data
              if (readiness.ready) break
              // 等了一段时间仍未就绪：每 10 秒重新确保任务在跑/选择与优先仍生效
              if (waitedMs > 0 && waitedMs % 10000 === 0) await ipc.preparePlayback(infoHash, { filePath: file.path, offsetBytes: resumeOffset }).catch(() => null)
              setStatusText(readinessText(readiness, waitedMs))
            } else if (result && !result.success) {
              setLoading(false); setError(result.error || t('player.streamError')); return
            } else {
              // IPC 异常时退回 HTTP 探活，不让临时故障卡住起播
              const state = await probeStream(streamUrl, controller.signal)
              if (!active) return
              if (state === 'ready') break
              if (state === 'failed') { setLoading(false); setError(t('player.streamError')); return }
              setStatusText(waitedMs >= 8000 ? t('player.waitingDataLong', { seconds: Math.floor(waitedMs / 1000) }) : WAITING_TEXT)
            }
          } else {
            const state = await probeStream(streamUrl, controller.signal)
            if (!active) return
            if (state === 'ready') break
            if (state === 'failed') { setLoading(false); setError(t('player.streamError')); return }
            setStatusText(waitedMs >= 8000 ? t('player.waitingDataLong', { seconds: Math.floor(waitedMs / 1000) }) : WAITING_TEXT)
          }
          setWaitingLong(waitedMs >= 20000)
          if (Date.now() > deadline) { setLoading(false); setError(t('player.waitTimeout')); return }
          waitedMs += 2000
          await new Promise((resolve) => setTimeout(resolve, 2000))
        }
        if (!active) return
        setWaitingLong(false)
        setStatusText(t('player.preparing'))
        attach(streamUrl)
      } catch (reason) {
        if (active) { setLoading(false); setError(reason instanceof Error ? reason.message : t('player.initFailed')) }
      }
    }
    void init()
    return () => {
      active = false
      controller.abort()
      try { saveProgress() } catch { /* 播放器已不可用 */ }
      // 切集/返回时若还在录制：中止本次录制并删除半成品文件（跨文件的录制没有意义）
      try { const recorder = recorderRef.current; if (recorder && recorder.state === 'recording') { recorder.onstop = null; recorder.stop() } } catch { /* 忽略 */ }
      recorderRef.current = null
      window.clearInterval(recordTimerRef.current)
      setRecording(false)
      if (recordSessionRef.current) { void ipc.recordAbort(recordSessionRef.current).catch(() => undefined); recordSessionRef.current = null }
      controlsCleanupRef.current?.()
      controlsCleanupRef.current = null
      stereoMenuRef.current = null
      stereoEntriesRef.current = []
      // 合并渲染的画布随旧 .video-js 一起被移除，这里释放 WebGL 资源
      anaglyphRendererRef.current?.dispose()
      anaglyphRendererRef.current = null
      anaglyphCanvasRef.current = null
      playerRef.current?.dispose()
      playerRef.current = null
    }
  }, [infoHash, file.path, file.name, file.localPath, file.remote, file.type])

  // 兼容播放：转码完成后把播放器源换成 /compat/<id>（同一套 Range 流服务，可拖动）
  const loadCompatSource = useCallback(async (id: string) => {
    const result = await ipc.compatUrl(id).catch(() => null)
    if (!result?.success || !result.data) {
      setCompat((prev) => ({ ...prev, phase: 'error', percent: 0, message: result?.error || t('player.noCompatUrl') }))
      return
    }
    const container = compatRef.current.container
    setCompat((prev) => ({ ...prev, phase: 'idle', percent: 100 }))
    setLoading(false)
    const player = playerRef.current
    if (player && !player.isDisposed()) {
      player.src({ src: result.data, type: container === 'webm' ? 'video/webm' : 'video/mp4' })
      player.load()
      void player.play()?.catch(() => undefined)
    }
    setToast(t('player.compatSwitched'))
    window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3500)
  }, [])

  useEffect(() => {
    try {
      return ipc.onCompatProgress((event) => {
        const current = compatRef.current
        if (!current.id || current.id !== event.id) return
        if (event.phase === 'running') setCompat((prev) => ({ ...prev, phase: 'running', percent: event.percent }))
        else if (event.phase === 'done') void loadCompatSource(event.id)
        else setCompat((prev) => ({ ...prev, phase: 'error', percent: 0, message: event.message || t('player.transcodeFailed') }))
      })
    } catch { return () => undefined }
  }, [loadCompatSource])

  // 先分析（编码/原因/体积）让用户确认，再真正开跑；不会在没有 ffmpeg 时静默失败
  const startCompatPlayback = async () => {
    setToast(null)
    const plan = await ipc.compatPlan(infoHash, file.path, audioIndex).catch(() => null)
    if (!plan?.success || !plan.data) {
      setCompat({ id: null, phase: 'error', percent: 0, message: plan?.error || t('player.analyzeFailed'), container: 'mp4' })
      return
    }
    const { available, mode, reason, sizeBytes, audioTracks: probed } = plan.data
    if (probed?.length) setAudioTracks(probed)
    if (!available) {
      setCompat({ id: null, phase: 'error', percent: 0, message: reason, container: 'mp4' })
      return
    }
    const modeText = mode === 'copy' ? t('player.modeCopy') : mode === 'audio' ? t('player.modeAudio') : t('player.modeVideo')
    const sizeText = sizeBytes ? `${(sizeBytes / 1024 ** 3).toFixed(2)} GB` : t('player.unknownSize')
    if (!window.confirm(`兼容播放：${reason}\n方式：${modeText}\n将在下载目录的 .btviewer-compat 下生成约 ${sizeText} 的临时副本（可随时删除）。\n\n继续？`)) return
    setCompat({ id: null, phase: 'preparing', percent: 0, message: t('player.startingFfmpeg', { mode: modeText }), container: 'mp4' })
    const started = await ipc.compatStart(infoHash, file.path, audioIndex).catch(() => null)
    if (!started?.success || !started.data) {
      setCompat({ id: null, phase: 'error', percent: 0, message: started?.error || t('player.compatStartFailed'), container: 'mp4' })
      return
    }
    setError(null)
    setCompat({ id: started.data.id, phase: 'running', percent: 0, message: modeText, container: started.data.container })
  }

  const cancelCompatPlayback = () => {
    const id = compatRef.current.id
    if (id) void ipc.compatCancel(id).catch(() => undefined)
    setCompat({ id: null, phase: 'idle', percent: 0, message: '', container: 'mp4' })
  }

  // ── 字幕面板（B5）────────────────────────────────────────────
  // 字幕延迟：直接平移 cue 时间轴（Chromium 的 VTTCue 允许写 startTime/endTime，原始时间记在 cue 上）
  const applyCueDelay = (offset: number) => {
    const player = playerRef.current
    if (!player || player.isDisposed()) return
    const tracks = player.textTracks() as unknown as ArrayLike<{ cues: unknown } | undefined>
    for (let i = 0; i < tracks.length; i++) {
      const cues = tracks[i]?.cues as Array<{ startTime: number; endTime: number } & { __origin?: [number, number] }> | null | undefined
      if (!cues) continue
      for (const cue of Array.from(cues)) {
        if (!cue.__origin) cue.__origin = [cue.startTime, cue.endTime]
        const [start, end] = cue.__origin
        cue.startTime = Math.max(0, start + offset)
        cue.endTime = Math.max(0.05, end + offset)
      }
    }
  }

  const changeDelay = (delta: number) => {
    const next = Math.round(Math.max(-30, Math.min(30, cueDelayRef.current + delta)) * 10) / 10
    cueDelayRef.current = next
    setCueDelay(next)
    applyCueDelay(next)
  }

  const showTrack = (index: number) => {
    const player = playerRef.current
    if (player && !player.isDisposed()) {
      trackElementsRef.current.forEach((element, i) => { try { element.track.mode = i === index ? 'showing' : 'disabled' } catch { /* 轨已被移除 */ } })
    }
    setActiveTrack(index)
    if (cueDelayRef.current) window.setTimeout(() => applyCueDelay(cueDelayRef.current), 60)
  }

  // 样式通过 CSS 变量作用在 .player-stage 上：::cue 与 video.js 自绘 cue 都读同一组变量
  const updateCueStyle = (patch: Partial<{ scale: number; bottom: number; bg: number }>) => {
    setCueStyle((current) => {
      const next = { ...current, ...patch }
      localStorage.setItem('btviewer-cue-scale', String(next.scale))
      localStorage.setItem('btviewer-cue-bottom', String(next.bottom))
      localStorage.setItem('btviewer-cue-bg', String(next.bg))
      return next
    })
  }

  // ── 片头片尾与画中画（B6）──────────────────────────────────────
  const saveMarks = (key: string, marks: SkipMarks) => {
    setMarksStore((current) => {
      const next = updateMarksStore(current, key, marks)
      localStorage.setItem('btviewer-skip-marks', JSON.stringify(next))
      return next
    })
  }

  // 标记以「当前播放位置」为准：片头结束＝现在跳过片头；片尾开始＝现在开始跳过
  const markCurrent = (kind: 'intro' | 'outro') => {
    const player = playerRef.current
    if (!player || player.isDisposed()) return
    const position = Math.round(player.currentTime() ?? 0)
    if (position < 1) { pushToast(t('player.markFirst')); return }
    const key = seriesKeyOf(fileRef.current.name)
    const current = marksRef.current[key] || {}
    const next = kind === 'intro' ? { ...current, introEnd: position } : { ...current, outroStart: position }
    const clean = updateMarksStore({ [key]: current }, key, next)[key] || {}
    saveMarks(key, clean)
    pushToast(kind === 'intro' ? `片头结束已标记在 ${formatMark(position)}` : `片尾开始已标记在 ${formatMark(position)}（同剧各集共用）`)
  }

  const clearMarks = () => { saveMarks(seriesKeyOf(fileRef.current.name), {}); pushToast(t('player.marksCleared')) }

  const toggleSkip = () => {
    setSkipEnabled((value) => {
      localStorage.setItem('btviewer-skip-enabled', value ? 'off' : 'on')
      return !value
    })
  }

  const togglePictureInPicture = async () => {
    const video = containerRef.current?.querySelector('video')
    if (!video) return
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture()
      else await video.requestPictureInPicture()
    } catch { /* 无用户手势或系统不支持时忽略 */ }
  }

  // 快捷键（B6）：p 画中画 / i 标记片头结束 / o 标记片尾开始 / ? 帮助。
  // 回调经 ref 转发，保证监听只注册一次也能拿到最新的状态与闭包。
  const markCurrentRef = useRef(markCurrent); markCurrentRef.current = markCurrent
  const pipRef = useRef(togglePictureInPicture); pipRef.current = togglePictureInPicture
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
      if (event.ctrlKey || event.metaKey || event.altKey) return
      const key = event.key.toLowerCase()
      if (key === 'p') { event.preventDefault(); void pipRef.current() }
      else if (key === 'i') { event.preventDefault(); markCurrentRef.current('intro') }
      else if (key === 'o') { event.preventDefault(); markCurrentRef.current('outro') }
      else if (event.key === '?') { event.preventDefault(); setExtrasOpen((value) => !value) }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // 播放页内暂停人物合集的后台分析，避免与视频解码争抢 CPU
  useEffect(() => { setPeopleAnalysisPaused(true); return () => setPeopleAnalysisPaused(false) }, [])

  // 手势控制（MediaPipe 可选）：仅在播放页、且设置里开启时运行摄像头；离开播放页即释放
  const [gestureActive, setGestureActive] = useState(false)
  const gestureActionRef = useRef<(action: GestureAction) => void>(() => undefined)
  gestureActionRef.current = (action) => {
    const player = playerRef.current
    if (!player || player.isDisposed()) return
    const position = player.currentTime() ?? 0
    const duration = player.duration() || Infinity
    if (action === 'toggle-play') {
      const resume = player.paused()
      if (resume) void player.play()?.catch(() => undefined)
      else player.pause()
      pushToast(t(resume ? 'gesture.play' : 'gesture.pause'))
    } else if (action === 'toggle-mute') {
      const unmute = player.muted()
      player.muted(!unmute)
      pushToast(t(unmute ? 'gesture.unmute' : 'gesture.mute'))
    } else {
      const forward = action === 'seek-forward'
      player.currentTime(forward ? Math.min(duration, position + 5) : Math.max(0, position - 5))
      pushToast(t(forward ? 'gesture.forward' : 'gesture.backward'))
    }
  }
  useEffect(() => {
    let cancelled = false
    let controller: { stop: () => void } | null = null
    void (async () => {
      const settings = await ipc.getSettings().catch(() => null)
      if (cancelled || !settings?.success || !settings.data?.gestureEnabled) return
      try {
        const { startGestureControl } = await import('../services/hand-tracker')
        const started = await startGestureControl((action) => gestureActionRef.current(action))
        if (cancelled) started.stop()
        else { controller = started; setGestureActive(true) }
      } catch (error) {
        if (!cancelled) pushToast(`${t('gesture.failed')}（${error instanceof Error ? error.message : String(error)}）`)
      }
    })()
    return () => { cancelled = true; controller?.stop(); setGestureActive(false) }
  }, [])

  // 媒体信息面板（信息按钮）：静态元信息按需请求 + 实时播放状态（打开期间每秒采样，关闭即清定时器）
  const [infoOpen, setInfoOpen] = useState(false)
  const [mediaInfoState, setMediaInfoState] = useState<{ status: 'idle' | 'loading' | 'ready' | 'error'; info: MediaInfo | null; error: string }>({ status: 'idle', info: null, error: '' })
  const [infoReload, setInfoReload] = useState(0)
  const [liveInfo, setLiveInfo] = useState<LivePlaybackInfo>(EMPTY_LIVE_INFO)
  // 纯音频（文件类型或探测结果无视频流）不显示分辨率/帧数等视频项
  const infoIsAudioOnly = file.type === 'audio' || (mediaInfoState.info ? !mediaInfoState.info.video : false)
  // 头部三个浮层互斥：同时只保留一个，避免定位重叠
  const toggleInfo = () => setInfoOpen((value) => { const next = !value; if (next) { setSubtitleOpen(false); setExtrasOpen(false) } return next })
  const toggleSubtitle = () => setSubtitleOpen((value) => { const next = !value; if (next) { setExtrasOpen(false); setInfoOpen(false) } return next })
  const toggleExtras = () => setExtrasOpen((value) => { const next = !value; if (next) { setSubtitleOpen(false); setInfoOpen(false) } return next })

  useEffect(() => {
    if (!infoOpen) { setMediaInfoState({ status: 'idle', info: null, error: '' }); return }
    if (file.remote) { setMediaInfoState({ status: 'ready', info: null, error: '' }); return }
    let active = true
    setMediaInfoState({ status: 'loading', info: null, error: '' })
    void ipc.mediaInfo(infoHash, file.localPath || file.path).then((result) => {
      if (!active) return
      if (result.success && result.data) setMediaInfoState({ status: 'ready', info: result.data, error: '' })
      else setMediaInfoState({ status: 'error', info: null, error: result.error || t('player.infoError') })
    }).catch(() => {
      if (active) setMediaInfoState({ status: 'error', info: null, error: t('player.infoError') })
    })
    return () => { active = false }
  }, [infoOpen, infoHash, file.path, file.localPath, file.remote, infoReload])

  useEffect(() => {
    if (!infoOpen) return
    setLiveInfo(EMPTY_LIVE_INFO)
    const sample = () => {
      const video = videoElement()
      if (!video) return
      const duration = Number.isFinite(video.duration) ? video.duration : 0
      let bufferedSeconds = 0
      for (let i = 0; i < video.buffered.length; i++) {
        const start = video.buffered.start(i)
        const end = video.buffered.end(i)
        if (Number.isFinite(start) && Number.isFinite(end) && end > start) bufferedSeconds += end - start
      }
      const quality = typeof video.getVideoPlaybackQuality === 'function' ? video.getVideoPlaybackQuality() : null
      setLiveInfo({
        width: video.videoWidth || 0,
        height: video.videoHeight || 0,
        currentTime: Number.isFinite(video.currentTime) ? video.currentTime : 0,
        duration,
        bufferedSeconds,
        bufferedPercent: duration > 0 ? Math.min(100, Math.round((bufferedSeconds / duration) * 100)) : 0,
        droppedFrames: quality ? quality.droppedVideoFrames : undefined,
        totalFrames: quality ? quality.totalVideoFrames : undefined
      })
    }
    sample()
    const timer = window.setInterval(sample, 1000)
    return () => { window.clearInterval(timer) }
  }, [infoOpen, file.path, playerReady])

  // 多音轨（B6）：Chromium 不暴露 audioTracks，切轨只能走兼容转码——这里检测并在转码时指定保留哪条
  const [audioTracks, setAudioTracks] = useState<CompatAudioTrack[]>([])
  const [audioIndex, setAudioIndex] = useState(0)
  const [probingAudio, setProbingAudio] = useState(false)
  const trackLabel = (track: CompatAudioTrack, index: number) => {
    const parts = [`${index + 1}. ${track.codec.toUpperCase()}`]
    if (track.language) parts.push(track.language)
    if (track.title) parts.push(track.title)
    if (track.channels) parts.push(`${track.channels}ch`)
    return parts.join(' · ')
  }
  const probeAudioTracks = async () => {
    setProbingAudio(true)
    try {
      const result = await ipc.compatPlan(infoHash, file.path, 0).catch(() => null)
      if (!result?.success || !result.data) { pushToast(result?.error || t('player.audioReadFailed')); return }
      setAudioTracks(result.data.audioTracks || [])
      setAudioIndex(0)
      if ((result.data.audioTracks || []).length <= 1) pushToast(t('player.singleAudio'))
    } finally { setProbingAudio(false) }
  }

  // 在线字幕候选行：整行可点，ASS/SSA 直接提示不支持换 SRT
  const renderOnlineCandidate = (candidate: OnlineSubtitleCandidate, cached = false) => {
    const unsupported = /^(ass|ssa|sub)$/i.test(candidate.format)
    const busy = onlineDownloading === candidate.id
    return (
      <button key={candidate.id} type="button" className={`subtitle-online-row ${cached ? 'is-cached' : ''} ${unsupported ? 'is-unsupported' : ''}`} onClick={() => void downloadOnlineSubtitle(candidate)} disabled={busy} title={unsupported ? t('player.subtitleUnsupported') : candidate.release}>
        <span className="subtitle-online-release">{candidate.release}</span>
        <span className="subtitle-online-meta">
          <span>{candidate.language.toUpperCase()}</span>
          <span>·</span>
          <span>OpenSubtitles</span>
          <span>·</span>
          <span>{t('player.subtitleDownloadsCount', { count: formatDownloadCount(candidate.downloads) })}</span>
          <span className="subtitle-online-format">{candidate.format.toUpperCase()}</span>
          {cached && <span className="subtitle-online-badge">{t('player.subtitleDownloaded')}</span>}
          {busy && <span className="subtitle-online-badge">{t('player.subtitleDownloading')}</span>}
        </span>
      </button>
    )
  }

  const playerThemeStyle = dynamicAccent ? playerAccentVars(dynamicAccent) as React.CSSProperties : undefined
  return <div className={`player-page ${controlsHidden ? 'is-controls-hidden' : ''}`} style={playerThemeStyle} data-dynamic-color={dynamicColor ? (dynamicAccent ? 'active' : 'fallback') : 'off'}><header className="player-header"><button className="back-link" onClick={onBack}>{t('player.back')}</button><div className="player-heading"><span className={`file-icon ${file.type}`}>{file.type === 'audio' ? '♫' : '▶'}</span><div><h2>{file.name}</h2><p>{file.type === 'audio' ? t('player.audioPlayback') : t('player.videoPlayback')}</p></div></div>{gestureActive && <span className="gesture-help"><span className="gesture-badge" tabIndex={0}>● {t('player.gestureBadge')}</span><span className="gesture-help-tooltip" role="tooltip"><strong>{t('player.gestureHelpTitle')}</strong><ul><li>{t('player.gestureHelpPalm')}</li><li>{t('player.gestureHelpPoint')}</li><li>{t('player.gestureHelpFist')}</li></ul><small>{t('player.gestureBadgeTitle')}</small></span></span>}{playlist.length > 1 && <div className="playlist-controls"><button className="playlist-button" disabled={currentIndex <= 0} onClick={() => playIndex(currentIndex - 1)} title={t('player.prevEpisode')}>⏮</button>{episodeTag && <span className="playlist-episode">{episodeLabel(episodeTag)}</span>}<span className="playlist-index">{currentIndex + 1} / {playlist.length}</span><button className="playlist-button" disabled={currentIndex < 0 || currentIndex >= playlist.length - 1} onClick={() => playIndex(currentIndex + 1)} title={nextEntry ? `下一集：${nextEntry.torrentName}${episodeLabel(parseEpisode(nextEntry.file.name)) ? ` · ${episodeLabel(parseEpisode(nextEntry.file.name))}` : ''}` : '下一集'}>⏭</button><button className={`playlist-button autoplay-toggle ${autoPlay ? 'is-on' : ''}`} onClick={toggleAutoPlay} title={t('player.autoplayTitle')}>{t('player.autoplay')}{autoPlay ? t('player.on') : t('player.off')}</button></div>}<button className={`playlist-button subtitle-trigger ${subtitleOpen || activeTrack >= 0 ? 'is-on' : ''}`} onClick={toggleSubtitle} title={t('player.subtitleTitle')}>{t('player.subtitle')}{activeTrack >= 0 ? ' ●' : ''}</button><button className={`playlist-button subtitle-trigger ${extrasOpen ? 'is-on' : ''}`} onClick={toggleExtras} title={t('player.extrasTitle')}>{t('player.extras')}</button><button className={`playlist-button subtitle-trigger ${infoOpen ? 'is-on' : ''}`} onClick={toggleInfo} title={t('player.infoTitle')}>{t('player.info')}</button>{!file.remote && <button className="playlist-button compat-trigger" onClick={() => void startCompatPlayback()} disabled={compat.phase === 'preparing' || compat.phase === 'running'} title={t('player.compatTitle')}>⇄ 兼容播放</button>}{extrasOpen && <div className="subtitle-panel extras-panel">
  <div className="subtitle-panel-head"><span>{t('player.settings')}</span><button className="subtitle-close" onClick={() => setExtrasOpen(false)} aria-label={t('player.closeSettings')}>×</button></div>
  <div className="extras-section">
    <div className="extras-title">{t('player.marks')}<span className="extras-note">{t('player.marksNote')}</span></div>
    <div className="extras-marks">
      <span>{t('player.introEnd')} <b>{showMarks.introEnd !== undefined ? formatMark(showMarks.introEnd) : t('player.unmarked')}</b></span>
      <span>{t('player.outroStart')} <b>{showMarks.outroStart !== undefined ? formatMark(showMarks.outroStart) : '未标记'}</b></span>
    </div>
    <div className="subtitle-actions"><button className="small-button" onClick={() => markCurrent('intro')}>{t('player.markIntro')}</button><button className="small-button" onClick={() => markCurrent('outro')}>{t('player.markOutro')}</button></div>
    <label className="settings-check extras-check"><input type="checkbox" checked={skipEnabled} onChange={toggleSkip} />{t('player.skipEnabled')}</label>
    {(showMarks.introEnd !== undefined || showMarks.outroStart !== undefined) && <div className="subtitle-actions"><button className="small-button" onClick={clearMarks}>{t('player.clearMarks')}</button></div>}
  </div>
  <div className="extras-section">
    <div className="extras-title">{t('player.pictureSection')}</div>
    <div className="subtitle-actions"><button className="small-button" onClick={() => void togglePictureInPicture()} disabled={!document.pictureInPictureEnabled}>{document.pictureInPictureElement ? t('player.pipExit') : t('player.pip')}</button><span className="subtitle-hint">{document.pictureInPictureEnabled ? t('player.pipHint') : t('player.pipUnsupported')}</span></div>
    <div className="subtitle-actions"><button className="small-button" onClick={() => void probeAudioTracks()} disabled={probingAudio}>{probingAudio ? t('player.probing') : t('player.probeAudio')}</button><span className="subtitle-hint">{t('player.audioHint')}</span></div>
    {audioTracks.length > 1 && <div className="audio-tracks">
      {audioTracks.map((track, index) => (
        <button key={`${track.index}-${index}`} className={`subtitle-track ${audioIndex === index ? 'is-active' : ''}`} onClick={() => setAudioIndex(index)} title={trackLabel(track, index)}>
          <span className="subtitle-track-name">{trackLabel(track, index)}</span>
        </button>
      ))}
    </div>}
  </div>
  <div className="extras-section">
    <div className="extras-title">{t('player.stereoSection')}</div>
    <div className="subtitle-actions">
      {(['off', 'sbs', 'tb'] as StereoLayout[]).map((layout) => (
        <button key={layout} className={`small-button stereo-choice ${stereo.layout === layout ? 'is-active' : ''}`} onClick={() => changeStereo({ ...stereo, layout })}>{t(layout === 'off' ? 'player.stereoOff' : layout === 'sbs' ? 'player.stereoSbs' : 'player.stereoTb')}</button>
      ))}
    </div>
    {stereo.layout !== 'off' && <div className="subtitle-actions">
      {(['anaglyph', 'left', 'right', 'dual'] as StereoOutput[]).map((output) => (
        <button key={output} className={`small-button stereo-choice ${stereo.output === output ? 'is-active' : ''}`} onClick={() => changeStereo({ ...stereo, output })}>{t(output === 'anaglyph' ? 'player.stereoAnaglyph' : output === 'dual' ? 'player.stereoDual' : output === 'left' ? 'player.stereoLeftEye' : 'player.stereoRightEye')}</button>
      ))}
    </div>}
    {stereo.layout !== 'off' && <div className="subtitle-actions">
      {(['flat', 'sphere'] as StereoProjection[]).map((projection) => (
        <button key={projection} className={`small-button stereo-choice ${stereo.projection === projection ? 'is-active' : ''}`} onClick={() => changeStereo({ ...stereo, projection })}>{t(projection === 'sphere' ? 'player.stereoSphere' : 'player.stereoFlat')}</button>
      ))}
      <span className="subtitle-hint">{t('player.stereoHint')}</span>
    </div>}
  </div>
  <div className="extras-section">
    <div className="extras-title">{t('player.shortcuts')}</div>
    <div className="shortcut-list">
      <span><kbd>Space</kbd>{t('player.shortcutPlay')}</span>
      <span><kbd>←</kbd><kbd>→</kbd>{t('player.shortcutSeek')}</span>
      <span><kbd>↑</kbd><kbd>↓</kbd>{t('player.shortcutVolume')}</span>
      <span><kbd>M</kbd>{t('player.shortcutMute')}<kbd>F</kbd>{t('player.shortcutFullscreen')}</span>
      <span><kbd>P</kbd>{t('player.shortcutPip')}<kbd>?</kbd>{t('player.shortcutPanel')}</span>
      <span><kbd>I</kbd>标记片头结束<kbd>O</kbd>标记片尾开始</span>
    </div>
  </div>
</div>}{infoOpen && <div className="subtitle-panel info-panel">
  <div className="subtitle-panel-head">
    <span>{t('player.infoTitle')}</span>
    <button className="subtitle-close" onClick={() => setInfoOpen(false)} aria-label={t('info.close')}>×</button>
  </div>
  <div className="extras-section">
    <div className="extras-title">{t('player.infoLive')}</div>
    {!infoIsAudioOnly && <div className="media-info-row"><span className="media-info-label">{t('player.infoResolution')}</span><span className="media-info-value">{formatResolution(liveInfo.width, liveInfo.height) || MEDIA_INFO_UNKNOWN}</span></div>}
    <div className="media-info-row"><span className="media-info-label">{t('player.infoPlaybackTime')}</span><span className="media-info-value">{formatDuration(liveInfo.currentTime)} / {liveInfo.duration > 0 ? formatDuration(liveInfo.duration) : MEDIA_INFO_UNKNOWN}</span></div>
    <div className="media-info-row"><span className="media-info-label">{t('player.infoBuffered')}</span><span className="media-info-value">{liveInfo.bufferedSeconds.toFixed(1)} s · {liveInfo.bufferedPercent}%</span></div>
    {!infoIsAudioOnly && liveInfo.totalFrames !== undefined && <div className="media-info-row"><span className="media-info-label">{t('player.infoFrames')}</span><span className="media-info-value">{liveInfo.droppedFrames ?? 0} / {liveInfo.totalFrames}</span></div>}
  </div>
  <div className="extras-section">
    <div className="extras-title">{t('player.infoStatic')}</div>
    {file.remote
      ? <p className="subtitle-empty">{t('player.infoRemote')}</p>
      : mediaInfoState.status === 'loading'
        ? <p className="subtitle-empty">{t('player.infoLoading')}</p>
        : mediaInfoState.status === 'error'
          ? <div className="info-panel-error"><span>{mediaInfoState.error || t('player.infoError')}</span><button type="button" className="small-button" onClick={() => setInfoReload((value) => value + 1)}>{t('player.infoRetry')}</button></div>
          : mediaInfoState.status === 'ready' && mediaInfoState.info
            ? <MediaInfoDetails info={mediaInfoState.info} fileName={file.name} fileSize={file.size} />
            : null}
  </div>
  {audioTracks.length > 0 && !mediaInfoState.info?.audioTracks.length && <div className="extras-section">
    <div className="extras-title">{t('player.infoAudioTracks')}</div>
    {audioTracks.map((track, index) => <div key={`${track.index}-${index}`} className="media-info-track-title">{trackLabel(track, index)}</div>)}
  </div>}
</div>}{subtitleOpen && <div className="subtitle-panel">
  <div className="subtitle-panel-head">
    <span>{t('player.subtitle')}</span>
    <button className="subtitle-close" onClick={() => setSubtitleOpen(false)} aria-label={t('player.closeSubtitlePanel')}>×</button>
  </div>
  {!file.remote && <div className="subtitle-tabs" role="tablist">
    <button type="button" role="tab" aria-selected={subtitleTab === 'local'} className={`subtitle-tab ${subtitleTab === 'local' ? 'is-active' : ''}`} onClick={() => setSubtitleTab('local')}>{t('player.subtitleLocal')}</button>
    <button type="button" role="tab" aria-selected={subtitleTab === 'online'} className={`subtitle-tab ${subtitleTab === 'online' ? 'is-active' : ''}`} onClick={() => setSubtitleTab('online')}>{t('player.subtitleOnline')}</button>
  </div>}
  {!file.remote && subtitleTab === 'online' ? (
    <div className="subtitle-online">
      <div className="subtitle-search-row">
        <input type="text" value={onlineQuery} onChange={(event) => setOnlineQuery(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') void searchOnlineSubtitles() }} placeholder={t('player.subtitleSearchPlaceholder')} aria-label={t('player.subtitleSearchPlaceholder')} spellCheck={false} />
        <button type="button" className="small-button" onClick={() => void searchOnlineSubtitles()} disabled={onlineLoading || !onlineQuery.trim()}>{onlineLoading ? t('player.subtitleSearching') : t('player.subtitleSearch')}</button>
      </div>
      <p className="subtitle-hint">{t('player.subtitleOnlineHint')}</p>
      {onlineError && <p className="subtitle-online-error">{subtitleErrorText(onlineError)}</p>}
      {onlineCached.length > 0 && <div className="subtitle-online-group">
        <div className="subtitle-online-title">{t('player.subtitleCachedTitle')}</div>
        {onlineCached.map((candidate) => renderOnlineCandidate(candidate, true))}
      </div>}
      {onlineCandidates.length > 0 && <div className="subtitle-online-group">
        <div className="subtitle-online-title">{t('player.subtitleResultsTitle')}</div>
        {onlineCandidates.map((candidate) => renderOnlineCandidate(candidate))}
      </div>}
      {!onlineLoading && !onlineError && !onlineCached.length && !onlineCandidates.length && onlineSearched && <p className="subtitle-empty">{t('player.subtitleNoResults')}</p>}
    </div>
  ) : (
    <>
      <div className="subtitle-tracks">
        <button className={`subtitle-track ${activeTrack < 0 ? 'is-active' : ''}`} onClick={() => showTrack(-1)}>{t('player.subtitleOff')}</button>
        {subtitleItems.map((item, index) => (
          <button key={item.path} className={`subtitle-track ${activeTrack === index ? 'is-active' : ''}`} onClick={() => showTrack(index)} title={item.name}>
            <span className="subtitle-track-name">{item.name}</span>
            {item.language && <span className="subtitle-track-lang">{item.language}</span>}
          </button>
        ))}
        {!subtitleItems.length && <span className="subtitle-empty">{t('player.subtitleEmpty')}</span>}
      </div>
      <div className="subtitle-actions"><button className="small-button" onClick={() => subtitleInputRef.current?.click()}>{t('player.loadSubtitle')}</button><span className="subtitle-hint">{t('player.subtitleFormats')}</span></div>
      <div className="subtitle-setting"><label>{t('player.delay')}</label><div className="subtitle-delay"><button onClick={() => changeDelay(-0.5)}>−0.5s</button><span>{cueDelay > 0 ? '+' : ''}{cueDelay.toFixed(1)}s</span><button onClick={() => changeDelay(0.5)}>+0.5s</button><button onClick={() => changeDelay(-cueDelay)}>{t('player.reset')}</button></div></div>
      <div className="subtitle-setting"><label>{t('player.fontSize')}</label><input type="range" min={0.6} max={2} step={0.1} value={cueStyle.scale} onChange={(event) => updateCueStyle({ scale: Number(event.target.value) })} /><span>{Math.round(cueStyle.scale * 100)}%</span></div>
      <div className="subtitle-setting"><label>{t('player.position')}</label><input type="range" min={0} max={30} step={1} value={cueStyle.bottom} onChange={(event) => updateCueStyle({ bottom: Number(event.target.value) })} /><span>{cueStyle.bottom}%</span></div>
      <div className="subtitle-setting"><label>{t('player.background')}</label><input type="range" min={0} max={90} step={5} value={cueStyle.bg} onChange={(event) => updateCueStyle({ bg: Number(event.target.value) })} /><span>{cueStyle.bg}%</span></div>
    </>
  )}
</div>}</header><input ref={subtitleInputRef} type="file" accept=".srt,.vtt,text/vtt" hidden onChange={(event) => { loadLocalSubtitle(event.target.files); event.target.value = '' }} /><div className="player-stage" style={{ '--cue-scale': cueStyle.scale, '--cue-bottom': `${cueStyle.bottom}%`, '--cue-bg': `rgba(0,0,0,${cueStyle.bg / 100})` } as React.CSSProperties}><div ref={containerRef} className="player-container" />{!loading && !error && <div className="player-side-tools"><button type="button" className="side-tool" onClick={() => void snapshot()} title={t('player.snapshotTitle')} aria-label={t('player.snapshotTitle')}><svg width="17" height="17" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 5.2c0-.66.54-1.2 1.2-1.2h1.9l1-1.5h4.8l1 1.5h1.9c.66 0 1.2.54 1.2 1.2v6.6a1.2 1.2 0 01-1.2 1.2H3.2A1.2 1.2 0 012 11.8z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" /><circle cx="8" cy="8.4" r="2.3" fill="none" stroke="currentColor" strokeWidth="1.4" /></svg></button><button type="button" className={`side-tool ${recording ? 'is-recording' : ''}`} onClick={() => (recording ? stopRecording() : void startRecording())} title={recording ? t('player.recordStop') : t('player.recordStart')} aria-label={recording ? t('player.recordStop') : t('player.recordStart')}>{recording ? <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><rect x="3.5" y="3.5" width="9" height="9" rx="2" fill="currentColor" /></svg> : <svg width="17" height="17" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.1" fill="none" stroke="currentColor" strokeWidth="1.5" /><circle cx="8" cy="8" r="2.6" fill="currentColor" /></svg>}</button></div>}{loading && compat.phase !== 'running' && compat.phase !== 'preparing' && <div className="player-overlay"><div className="loading-spinner" /><span>{statusText}</span>{waitingLong && <div className="player-error-actions"><button className="secondary-action" onClick={() => void startCompatPlayback()}>{t('player.compatButton')}</button><button className="secondary-action" onClick={onBack}>{t('player.backToLibrary')}</button></div>}</div>}{(compat.phase === 'preparing' || compat.phase === 'running') && <div className="player-overlay"><div className="loading-spinner" /><span>{compat.phase === 'preparing' ? t('player.compatPreparing') : t('player.compatRunning', { percent: compat.percent })}</span><small className="compat-reason">{compat.message}</small><button className="secondary-action" onClick={cancelCompatPlayback}>{t('player.cancel')}</button></div>}{error && compat.phase !== 'running' && compat.phase !== 'preparing' && <div className="player-overlay player-error"><span>{error}</span><div className="player-error-actions"><button className="secondary-action" onClick={() => void startCompatPlayback()}>{t('player.compatButton')}</button><button className="secondary-action" onClick={onBack}>{t('player.backToLibrary')}</button></div></div>}{compat.phase === 'error' && <div className="player-overlay player-error"><span>{compat.message}</span><div className="player-error-actions"><button className="secondary-action" onClick={() => setCompat((prev) => ({ ...prev, phase: 'idle' }))}>{t('player.close')}</button></div></div>}{!loading && !error && (resumeNotice || toast) && <div className="resume-toast">{toast || resumeNotice}</div>}{recording && <div className="record-badge"><span />REC {formatTime(recordSeconds)}</div>}</div></div>
}
export default Player
