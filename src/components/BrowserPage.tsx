import React, { useEffect, useRef, useState } from 'react'
import { ipc } from '../services/ipc'
import { t } from '../services/i18n'
import { formatMediaDuration, hostOfUrl, isYouTubeSniff, sniffKindLabel } from '../services/sniffed-media'
import AppIcon from './AppIcon'
import type { Bookmark, BrowseTab, SniffedMedia } from '../types'

// 工具栏图标沿用侧边栏规格：20 视图框、1.5 描边
const toolIconProps = { width: 16, height: 16, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true } as const

interface BrowserPageProps {
  onPlay: (item: SniffedMedia) => void
  onAddTask: (item: SniffedMedia) => Promise<boolean>
  downloadsOpen: boolean
  onToggleDownloads: () => void
  onBack: () => void
}

// 内嵌浏览页：标签条/工具栏/侧面板是应用 DOM，网页由主进程 WebContentsView 填充视口占位区。
// 分层铁律——WebContentsView 渲染在所有 DOM 之上：视口 div 只做 bounds 上报（不能用 DOM 覆盖网页），
// 侧面板靠「压缩视口宽度」与网页并排展示；下载面板打开时整个视图隐藏。
// 标签条与嗅探列表由主进程整表推送（browse:tabs / browse:sniffed），这里只做展示与操作转发。
const BrowserPage: React.FC<BrowserPageProps> = ({ onPlay, onAddTask, downloadsOpen, onToggleDownloads, onBack }) => {
  const [tabs, setTabs] = useState<BrowseTab[]>([])
  const [activeId, setActiveId] = useState('')
  const [urlInput, setUrlInput] = useState('')
  const [sniffList, setSniffList] = useState<SniffedMedia[]>([])
  const [bookmarks, setBookmarks] = useState<Bookmark[]>([])
  // 右侧面板：嗅探列表 / 书签，二者互斥（都是「压缩视口」式并排，不能同时铺开）
  const [panel, setPanel] = useState<'sniff' | 'bookmarks' | null>(null)
  // 每条嗅探结果的瞬时提示（已复制/已加入下载），超时统一清空
  const [notices, setNotices] = useState<Record<string, string>>({})
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const inputFocusedRef = useRef(false)
  const noticeTimerRef = useRef<number | null>(null)

  const active = tabs.find((tab) => tab.id === activeId) || null

  // 视口 bounds 上报：frameless 窗口下 CSS px = DIP，直传主进程 setBounds；
  // 面板开合改变 flex 布局、侧栏折叠、窗口缩放都会触发 ResizeObserver/resize
  useEffect(() => {
    const element = viewportRef.current
    if (!element) return
    const report = () => {
      const rect = element.getBoundingClientRect()
      void ipc.browseSetBounds({ x: rect.left, y: rect.top, width: rect.width, height: rect.height }).catch(() => undefined)
    }
    report()
    const observer = new ResizeObserver(report)
    observer.observe(element)
    window.addEventListener('resize', report)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', report)
    }
  }, [])

  // 视图显隐：下载面板打开时让位；卸载（切播放器/回首页）时隐藏
  useEffect(() => {
    void ipc.browseSetVisible(!downloadsOpen)
    return () => { void ipc.browseSetVisible(false) }
  }, [downloadsOpen])

  // 状态恢复（切回浏览页）与主进程事件订阅；书签列表随挂载加载
  useEffect(() => {
    void ipc.browseGetState().then((result) => {
      if (!result.success || !result.data) return
      setTabs(result.data.tabs)
      setActiveId(result.data.activeId)
      setSniffList(result.data.list)
      const activeTab = result.data.tabs.find((tab) => tab.id === result.data?.activeId)
      if (!inputFocusedRef.current) setUrlInput(activeTab?.url || '')
    }).catch(() => undefined)
    void ipc.bookmarksList().then((result) => { if (result.success && result.data) setBookmarks(result.data) }).catch(() => undefined)
    const offTabs = ipc.onBrowseTabs((state) => {
      setTabs(state.tabs)
      setActiveId(state.activeId)
      const activeTab = state.tabs.find((tab) => tab.id === state.activeId)
      if (!inputFocusedRef.current) setUrlInput(activeTab?.url || '')
    })
    const offSniff = ipc.onSniffedMedia((list) => setSniffList(list))
    return () => {
      offTabs()
      offSniff()
    }
  }, [])

  useEffect(() => () => { if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current) }, [])

  const submit = (event: React.FormEvent) => {
    event.preventDefault()
    const value = urlInput.trim()
    if (!value) return
    void ipc.browseNavigate(value).catch(() => undefined)
  }

  const addNotice = (url: string, text: string) => {
    setNotices((prev) => ({ ...prev, [url]: text }))
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = window.setTimeout(() => setNotices({}), 2600)
  }

  const handleAdd = async (item: SniffedMedia) => {
    const ok = await onAddTask(item)
    addNotice(item.url, ok ? t('browse.added') : t('browse.addFailed'))
  }

  const handleCopy = async (item: SniffedMedia) => {
    try {
      await navigator.clipboard.writeText(item.url)
      addNotice(item.url, t('browse.copied'))
    } catch { /* 剪贴板不可用时静默 */ }
  }

  // 书签：星标针对活动标签页（URL 去重；标题取页面标题，空则主机名兜底）
  const bookmarked = bookmarks.find((entry) => entry.url === active?.url) || null
  const toggleBookmark = async () => {
    if (!active?.url || !/^https?:\/\//i.test(active.url)) return
    if (bookmarked) {
      const result = await ipc.bookmarksRemove(bookmarked.id).catch(() => null)
      if (result?.success && result.data) setBookmarks(result.data)
      return
    }
    const result = await ipc.bookmarksAdd(active.url, active.title || hostOfUrl(active.url)).catch(() => null)
    if (result?.success && result.data) setBookmarks(result.data)
  }

  const removeBookmark = async (entry: Bookmark) => {
    const result = await ipc.bookmarksRemove(entry.id).catch(() => null)
    if (result?.success && result.data) setBookmarks(result.data)
  }

  // YouTube 直链有时效且验头、DASH 播放器暂不支持：这两类只给下载入口
  const playable = (item: SniffedMedia) => !isYouTubeSniff(item) && item.kind !== 'dash'

  return (
    <div className="browser-page">
      <div className="browser-tabs">
        {tabs.map((tab) => (
          <div
            key={tab.id}
            className={`browser-tab ${tab.id === activeId ? 'is-active' : ''}`}
            onClick={() => void ipc.browseSelectTab(tab.id).catch(() => undefined)}
            title={tab.title || tab.url}
          >
            <span className="browser-tab-title">{tab.loading && <span className="browser-tab-spinner" />}{tab.title || t('browse.tabUntitled')}</span>
            <button
              className="browser-tab-close"
              onClick={(event) => { event.stopPropagation(); void ipc.browseCloseTab(tab.id).catch(() => undefined) }}
              aria-label={t('browse.closeTab')}
            >×</button>
          </div>
        ))}
        <button className="browser-tab-new" onClick={() => void ipc.browseNewTab().catch(() => undefined)} title={t('browse.newTab')} aria-label={t('browse.newTab')}>+</button>
      </div>
      <div className="browser-toolbar">
        <button className="browser-tool" onClick={() => void ipc.browseBack().catch(() => undefined)} title={t('browse.back')} aria-label={t('browse.back')}>
          <svg {...toolIconProps}><path d="M12.5 4.5L7 10l5.5 5.5" /></svg>
        </button>
        <button className="browser-tool" onClick={() => void ipc.browseForward().catch(() => undefined)} title={t('browse.forward')} aria-label={t('browse.forward')}>
          <svg {...toolIconProps}><path d="M7.5 4.5L13 10l-5.5 5.5" /></svg>
        </button>
        <button
          className="browser-tool"
          onClick={() => void (active?.loading ? ipc.browseStop() : ipc.browseReload()).catch(() => undefined)}
          title={active?.loading ? t('browse.stop') : t('browse.reload')}
          aria-label={active?.loading ? t('browse.stop') : t('browse.reload')}
        >
          {active?.loading
            ? <svg {...toolIconProps}><rect x="5.5" y="5.5" width="9" height="9" rx="1.5" /></svg>
            : <svg {...toolIconProps}><path d="M16 10a6 6 0 11-1.8-4.3M16 3.2v3h-3" /></svg>}
        </button>
        <form className="browser-url-form" onSubmit={submit}>
          <input
            className="browser-url"
            value={urlInput}
            onChange={(event) => setUrlInput(event.target.value)}
            onFocus={() => { inputFocusedRef.current = true }}
            onBlur={() => { inputFocusedRef.current = false }}
            placeholder={t('browse.urlPlaceholder')}
            spellCheck={false}
            aria-label={t('browse.urlPlaceholder')}
          />
        </form>
        <button
          className={`browser-tool ${bookmarked ? 'is-bookmarked' : ''}`}
          onClick={() => void toggleBookmark()}
          title={bookmarked ? t('browse.bookmarked') : t('browse.bookmark')}
          aria-label={bookmarked ? t('browse.bookmarked') : t('browse.bookmark')}
          disabled={!active?.url}
        >
          <svg {...toolIconProps} fill={bookmarked ? 'currentColor' : 'none'}><path d="M10 3.5l2 4.2 4.5.6-3.3 3.2.8 4.5L10 13.8l-4 2.2.8-4.5L3.5 8.3l4.5-.6z" /></svg>
        </button>
        <button className="browser-tool" onClick={() => setPanel(panel === 'bookmarks' ? null : 'bookmarks')} title={t('browse.bookmarks')} aria-label={t('browse.bookmarks')}>
          <svg {...toolIconProps}><path d="M5.5 3.5h9v13l-4.5-3-4.5 3z" /></svg>
        </button>
        <button className={`browser-tool ${panel === 'sniff' ? 'is-active' : ''}`} onClick={() => setPanel(panel === 'sniff' ? null : 'sniff')} title={t('browse.sniffTitle')} aria-label={t('browse.sniffTitle')}>
          <svg {...toolIconProps}><circle cx="9" cy="9" r="4.5" /><path d="M12.5 12.5L16.5 16.5" /></svg>
          {sniffList.length > 0 && <span className="browser-sniff-badge">{sniffList.length}</span>}
        </button>
        <button className="browser-tool" onClick={onToggleDownloads} title={t('browse.downloads')} aria-label={t('browse.downloads')}>
          <svg {...toolIconProps}><path d="M10 3v8.5M6.5 8.5L10 12l3.5-3.5M4 15h12" /></svg>
        </button>
        <button className="browser-tool" onClick={onBack} title={t('browse.close')} aria-label={t('browse.close')}>
          <svg {...toolIconProps}><path d="M5 5l10 10M15 5L5 15" /></svg>
        </button>
      </div>
      <div className="browser-body">
        <div className="browser-viewport" ref={viewportRef}>
          {!active?.url && !active?.loading && (
            <div className="browser-start">
              <AppIcon className="browser-start-mark" decorative />
              <p className="browser-start-hint">{t('browse.empty')}</p>
              {bookmarks.length > 0 && (
                <div className="browser-start-links">
                  {bookmarks.slice(0, 8).map((entry) => (
                    <button key={entry.id} className="browser-start-link" onClick={() => void ipc.browseNavigate(entry.url).catch(() => undefined)} title={entry.url}>
                      <span className="browser-bookmark-title">{entry.title || hostOfUrl(entry.url)}</span>
                      <span className="browser-bookmark-host">{hostOfUrl(entry.url)}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
        {panel === 'sniff' && (
          <aside className="browser-sniff-panel" role="dialog" aria-label={t('browse.sniffTitle')}>
            <div className="browser-sniff-head">
              <span className="browser-sniff-title">{t('browse.sniffTitle')}</span>
              {sniffList.length > 0 && <span className="browser-sniff-count">{sniffList.length}</span>}
              <button className="small-button" onClick={() => void ipc.browseClearSniffed().catch(() => undefined)}>{t('browse.clear')}</button>
            </div>
            <p className="browser-sniff-hint">{t('browse.sniffHint')}</p>
            {sniffList.length === 0
              ? <div className="empty-state">{t('browse.sniffEmpty')}</div>
              : (
                <ul className="browser-sniff-list">
                  {sniffList.map((item) => (
                    <li key={item.url} className="browser-sniff-item">
                      <div className="browser-sniff-meta">
                        <span className="browser-sniff-kind">{sniffKindLabel(item.kind)}</span>
                        <span className="browser-sniff-name" title={item.url}>{item.name}</span>
                        {item.duration ? <span className="browser-sniff-duration">{formatMediaDuration(item.duration)}</span> : null}
                      </div>
                      {!playable(item) && <span className="browser-sniff-warning">{isYouTubeSniff(item) ? t('browse.youtubeHint') : t('browse.dashHint')}</span>}
                      {notices[item.url] && <span className="browser-sniff-notice">{notices[item.url]}</span>}
                      <div className="browser-sniff-actions">
                        <button className="small-button" disabled={!playable(item)} onClick={() => onPlay(item)}>{t('browse.play')}</button>
                        <button className="small-button" onClick={() => void handleAdd(item)}>{t('browse.download')}</button>
                        <button className="small-button" onClick={() => void handleCopy(item)}>{t('browse.copy')}</button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
          </aside>
        )}
        {panel === 'bookmarks' && (
          <aside className="browser-sniff-panel" role="dialog" aria-label={t('browse.bookmarks')}>
            <div className="browser-sniff-head">
              <span className="browser-sniff-title">{t('browse.bookmarks')}</span>
              {bookmarks.length > 0 && <span className="browser-sniff-count">{bookmarks.length}</span>}
            </div>
            {bookmarks.length === 0
              ? <div className="empty-state">{t('browse.bookmarksEmpty')}</div>
              : (
                <ul className="browser-sniff-list">
                  {bookmarks.map((entry) => (
                    <li key={entry.id} className="browser-sniff-item">
                      <button className="browser-bookmark-open" onClick={() => { void ipc.browseNavigate(entry.url).catch(() => undefined); setPanel(null) }} title={entry.url}>
                        <span className="browser-bookmark-title">{entry.title || hostOfUrl(entry.url)}</span>
                        <span className="browser-bookmark-host">{hostOfUrl(entry.url)}</span>
                      </button>
                      <div className="browser-sniff-actions">
                        <button className="small-button" onClick={() => void removeBookmark(entry)}>{t('browse.bookmarkRemove')}</button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
          </aside>
        )}
      </div>
    </div>
  )
}

export default BrowserPage
