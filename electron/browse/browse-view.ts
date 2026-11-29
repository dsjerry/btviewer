// 内嵌浏览视图（WebContentsView）：标签承载、媒体嗅探、bounds/显隐同步的编排层。
// 嗅探判定规则在 media-sniffer（纯函数可单测），这里只做 Electron 生命周期与事件转发。
// 分层约定：WebContentsView 渲染在窗口 DOM 之上——应用弹窗/面板打开时渲染层必须先 browseSetVisible(false)。
// 标签模型：多个 view 共享 persist:browse 会话（嗅探 webRequest 挂在会话级，跨标签累积去重）；
// 只有活动标签被挂进 contentView（后台标签继续加载但不渲染）；标签条状态以 browse:tabs 整表推送。

import { net, session, WebContentsView, type BrowserWindow } from 'electron'
import { randomUUID } from 'crypto'
import { logger } from '../infra/logger'
import { classifySniffedUrl, hlsVariantUris, isSegmentUnder, isSniffableResourceType, sameDirectory, sniffDisplayName, sniffKey, sumHlsDuration } from './media-sniffer'
import { resolveReference } from '../stream/hls-manifest'
import type { BrowseBounds, BrowseTab, SniffKind, SniffedMedia } from '../../src/types'

// 嗅探收录上限：超出淘汰最早条目（与本地媒体注册表同一兜底约定）
const SNIFF_MAX = 200
// 已收录清单的降噪参照上限（防止跨页浏览无限增长）
const MANIFEST_MAX = 50
// 标签数上限：WebContentsView 各自占一份渲染进程内存，防失控
const TAB_MAX = 8
// 嗅探时长解析的清单体积上限（清单都是 KB 级，超限视为异常直接放弃）
const MANIFEST_FETCH_MAX = 4 * 1024 * 1024

// UA 清洗：去掉应用名与 Electron 标记。不少站点（尤其视频站）对非浏览器 UA 返回降级页或直接 403
function cleanUserAgent(raw: string): string {
  return raw
    .replace(/\s+[\w-]+\/[\w.-]+(?=\s+Chrome\/)/, '')
    .replace(/\s+Electron\/[\d.]+/i, '')
    .trim()
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class BrowseController {
  private window: BrowserWindow | null = null
  private session: Electron.Session | null = null
  private userAgent = ''
  // 标签的视图允许为 null（空白标签）：只有真正导航后才创建 WebContentsView（零成本待机）
  private tabs = new Map<string, WebContentsView | null>()
  private tabMeta = new Map<string, { title: string }>()
  private webContentsToTab = new Map<number, string>()
  private activeId = ''
  // 最近一次上报的视口 bounds 与显隐：标签延迟创建，创建时要立即套用
  private bounds: BrowseBounds | null = null
  private visible = false
  // 已推送的嗅探结果（key = sniffKey(url)）；manifests 承担分片/变体清单降噪
  private sniffed = new Map<string, SniffedMedia>()
  private manifests: string[] = []
  private pending = new Set<string>()
  // 嗅探条目的归属（sniffKey → 发现它的标签 id）：关标签时回收该标签发现的结果
  private itemTabs = new Map<string, string>()

  // 主窗口就绪后挂载；标签按需创建，不占启动时间
  attach(window: BrowserWindow) {
    this.window = window
    const active = this.tabs.get(this.activeId)
    if (active && !window.isDestroyed()) window.contentView.addChildView(active)
  }

  navigate(input: string) {
    const url = this.normalizeUrl(input)
    if (!url) return
    if (!this.activeId) this.newTab()
    const view = this.ensureActiveView()
    if (!view) return
    void view.webContents.loadURL(url).catch((error) => logger.warn('browse', `导航失败：${getErrorMessage(error)}`))
  }

  // 新建标签（windowOpenHandler 的弹窗转标签也走这里）。不带 url 时只登记元信息（空白标签，
  // 不创建渲染视图）；带 url 时立即创建视图加载。返回标签 id。
  newTab(url?: string): string {
    if (this.tabs.size >= TAB_MAX) {
      logger.warn('browse', `标签数已达上限 ${TAB_MAX}，忽略新建`)
      return this.activeId
    }
    const id = randomUUID()
    this.tabs.set(id, null)
    this.tabMeta.set(id, { title: '' })
    this.selectTab(id)
    const normalized = url ? this.normalizeUrl(url) : ''
    if (normalized) {
      const view = this.ensureActiveView()
      if (view) void view.webContents.loadURL(normalized).catch((error) => logger.warn('browse', `导航失败：${getErrorMessage(error)}`))
    }
    return id
  }

  closeTab(id: string) {
    if (!this.tabs.has(id)) return
    const view = this.tabs.get(id)
    this.tabs.delete(id)
    this.tabMeta.delete(id)
    for (const [wcId, tabId] of this.webContentsToTab) if (tabId === id) this.webContentsToTab.delete(wcId)
    if (view) {
      if (this.window && !this.window.isDestroyed()) { try { this.window.contentView.removeChildView(view) } catch { /* 已移除 */ } }
      try { view.webContents.close() } catch { /* 已销毁 */ }
    }
    if (this.activeId === id) {
      this.activeId = ''
      const next = [...this.tabs.keys()].pop()
      if (next) this.selectTab(next)
    }
    // 回收被关标签发现的嗅探结果：列表只保留仍然存活的标签发现的媒体（清空按钮仍可全量清理）。
    // 播放中的流不受影响——/proxy 回源目标独立于标签注册，关掉来源页不中断播放
    const dropped: string[] = []
    for (const [key, ownerId] of this.itemTabs) {
      if (ownerId === id) { dropped.push(key); this.itemTabs.delete(key) }
    }
    if (dropped.length) {
      for (const key of dropped) this.sniffed.delete(key)
      this.manifests = this.manifests.filter((manifest) => this.sniffed.has(sniffKey(manifest)))
      this.send('browse:sniffed', this.sniffList())
    }
    // 浏览器式行为：关掉最后一个标签自动补一个空白标签，浏览页永远有可用标签
    if (!this.tabs.size) this.newTab()
    this.pushTabs()
  }

  selectTab(id: string) {
    if (!this.tabs.has(id) || this.activeId === id) return
    const previous = this.tabs.get(this.activeId)
    if (previous && this.window && !this.window.isDestroyed()) { try { this.window.contentView.removeChildView(previous) } catch { /* 已移除 */ } }
    this.activeId = id
    // 空白标签没有视图：不创建（起始页由渲染层 DOM 呈现），首次导航时才真正建视图
    const view = this.tabs.get(id)
    if (view && this.window && !this.window.isDestroyed()) this.window.contentView.addChildView(view)
    if (view) {
      if (this.bounds && this.bounds.width > 0 && this.bounds.height > 0) {
        view.setBounds({ x: Math.round(this.bounds.x), y: Math.round(this.bounds.y), width: Math.round(this.bounds.width), height: Math.round(this.bounds.height) })
      }
      view.setVisible(this.visible)
    }
    this.pushTabs()
  }

  back() { const view = this.activeView(); if (view?.webContents.navigationHistory.canGoBack()) view.webContents.navigationHistory.goBack() }
  forward() { const view = this.activeView(); if (view?.webContents.navigationHistory.canGoForward()) view.webContents.navigationHistory.goForward() }
  reload() { this.activeView()?.webContents.reload() }
  stop() { this.activeView()?.webContents.stop() }
  currentUrl() { return this.activeView()?.webContents.getURL() || '' }
  sniffList() { return [...this.sniffed.values()] }
  activeTabId() { return this.activeId }
  tabList(): BrowseTab[] {
    return [...this.tabs.entries()].map(([id, view]) => {
      const meta = this.tabMeta.get(id)
      return { id, url: view?.webContents.getURL() || '', title: meta?.title || '', loading: view?.webContents.isLoading() || false }
    })
  }

  clearSniffed() {
    this.sniffed.clear()
    this.itemTabs.clear()
    this.manifests = []
    this.send('browse:sniffed', [])
  }

  setBounds(bounds: BrowseBounds) {
    this.bounds = bounds
    if (!this.activeView()) return
    if (bounds.width <= 0 || bounds.height <= 0) { this.activeView()?.setVisible(false); return }
    this.activeView()?.setBounds({ x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height) })
  }

  setVisible(visible: boolean) {
    // 首次进入浏览页（或标签被清空后再进入）：默认建一个空白标签，与浏览器行为对齐
    if (visible && !this.tabs.size) this.newTab()
    this.visible = visible
    this.activeView()?.setVisible(visible)
  }

  destroy() {
    for (const view of this.tabs.values()) {
      if (!view) continue
      if (this.window && !this.window.isDestroyed()) { try { this.window.contentView.removeChildView(view) } catch { /* 已移除 */ } }
      try { view.webContents.close() } catch { /* 已销毁 */ }
    }
    this.tabs.clear()
    this.tabMeta.clear()
    this.webContentsToTab.clear()
    this.activeId = ''
    this.window = null
    this.session = null
    this.sniffed.clear()
    this.pending.clear()
    this.itemTabs.clear()
    this.manifests = []
    this.bounds = null
  }

  private activeView(): WebContentsView | null {
    return this.tabs.get(this.activeId) || null
  }

  // 活动标签的真实视图：空白标签在此刻才创建（首次导航），创建后立即套用 bounds 与显隐
  private ensureActiveView(): WebContentsView | null {
    if (!this.activeId) return null
    const existing = this.tabs.get(this.activeId)
    if (existing) return existing
    const view = this.createTabView(this.activeId)
    this.tabs.set(this.activeId, view)
    if (this.window && !this.window.isDestroyed()) this.window.contentView.addChildView(view)
    if (this.bounds && this.bounds.width > 0 && this.bounds.height > 0) {
      view.setBounds({ x: Math.round(this.bounds.x), y: Math.round(this.bounds.y), width: Math.round(this.bounds.width), height: Math.round(this.bounds.height) })
    }
    view.setVisible(this.visible)
    return view
  }

  // 标签视图：会话全局只初始化一次（UA/权限/嗅探监听都挂在会话上，跨标签共享）
  private createTabView(id: string): WebContentsView {
    const ses = this.ensureSession()
    const view = new WebContentsView({ webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, session: ses } })
    view.setBackgroundColor('#000000')
    // 新窗口/弹窗转应用内新标签（target=_blank 链接与 window.open 都落到这里）
    view.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) this.newTab(url)
      return { action: 'deny' }
    })
    view.webContents.on('did-navigate', () => this.touchTab(id))
    view.webContents.on('did-navigate-in-page', () => this.touchTab(id))
    view.webContents.on('did-start-loading', () => this.touchTab(id))
    view.webContents.on('did-stop-loading', () => this.touchTab(id))
    view.webContents.on('page-title-updated', (_event, title) => this.touchTab(id, title))
    this.webContentsToTab.set(view.webContents.id, id)
    return view
  }

  private ensureSession(): Electron.Session {
    if (this.session) return this.session
    // 独立持久分区：登录态/Cookie 与主应用隔离且跨会话保留（嗅探带 Cookie 的站必需）
    const ses = session.fromPartition('persist:browse')
    const userAgent = cleanUserAgent(ses.getUserAgent())
    ses.setUserAgent(userAgent)
    this.userAgent = userAgent
    // 内嵌页面的权限请求（摄像头/定位/通知…）一律拒绝：嗅探播放场景用不到
    ses.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false))
    // 只监听 http(s)：清单/分片请求都是普通 GET，onResponseStarted 在响应头到达即触发（长连媒体流也不会漏）
    ses.webRequest.onResponseStarted({ urls: ['http://*/*', 'https://*/*'] }, (details) => this.inspect(details))
    this.session = ses
    logger.info('browse', `浏览会话已创建（UA：${userAgent}）`)
    return ses
  }

  // 标签状态变化：url/loading 现读 webContents（tabList 现取），只有标题需要缓存
  private touchTab(id: string, title?: string) {
    if (!this.tabs.has(id)) return
    if (title !== undefined) {
      const meta = this.tabMeta.get(id)
      if (meta) meta.title = title
    }
    this.pushTabs()
  }

  private pushTabs() {
    this.send('browse:tabs', { tabs: this.tabList(), activeId: this.activeId })
  }

  // 无协议输入按 https 网址处理；其它协议（ftp:/file:）不进内嵌浏览，返回空串由调用方忽略
  private normalizeUrl(input: string): string {
    const value = input.trim()
    if (!value) return ''
    if (/^https?:\/\//i.test(value)) return value
    if (/^[a-z][a-z\d+.-]*:/i.test(value)) return ''
    return `https://${value}`
  }

  // webRequest 回调：资源类型过滤 → 分类 → 去重/降噪 → 异步补 Cookie → 整表推送
  private inspect(details: { url: string; resourceType: string; referrer?: string; responseHeaders?: Record<string, string[]> }) {
    if (!isSniffableResourceType(details.resourceType)) return
    const url = details.url.trim()
    const contentType = details.responseHeaders?.['content-type']?.[0]
    const kind = classifySniffedUrl(url, contentType)
    if (kind === 'unknown') return
    // 降噪：直链是已收录清单同源目录内的分片 → 忽略；清单是已收录清单同目录的变体 → 忽略
    if (kind === 'direct' && this.manifests.some((manifest) => isSegmentUnder(url, manifest))) return
    if ((kind === 'hls' || kind === 'dash') && this.manifests.some((manifest) => sameDirectory(url, manifest))) return
    const key = sniffKey(url)
    if (this.sniffed.has(key) || this.pending.has(key)) return
    this.pending.add(key)
    const wcId = (details as { webContentsId?: number }).webContentsId
    void this.enqueue(url, kind, details.referrer || '', contentType, wcId)
  }

  private async enqueue(url: string, kind: SniffKind, referrer: string, contentType: string | undefined, webContentsId?: number) {
    try {
      // 播放时经 /proxy 回填的头：Referer 用媒体请求自带的 referrer，Cookie 取该 URL 域下的会话 Cookie
      let cookie: string | undefined
      try {
        const list = await this.session?.cookies.get({ url })
        cookie = list?.length ? list.map((item) => `${item.name}=${item.value}`).join('; ') : undefined
      } catch { /* Cookie 取不到不影响收录 */ }
      // 溯源页面：请求归属的标签（webContentsId 反查），取不到回退活动标签
      const tabId = webContentsId !== undefined ? this.webContentsToTab.get(webContentsId) : undefined
      // 发现它的标签已被关闭（嗅探异步补 Cookie 期间关页）：丢弃，不收录孤儿结果
      if (tabId && !this.tabs.has(tabId)) return
      const pageUrl = this.tabs.get(tabId || this.activeId)?.webContents.getURL() || ''
      const item: SniffedMedia = {
        url,
        kind,
        name: sniffDisplayName(url, kind),
        contentType,
        referer: referrer || undefined,
        userAgent: this.userAgent || undefined,
        cookie,
        pageUrl,
        at: Date.now()
      }
      if (this.sniffed.size >= SNIFF_MAX) {
        const oldest = this.sniffed.keys().next().value
        if (oldest) { this.sniffed.delete(oldest); this.itemTabs.delete(oldest) }
      }
      this.sniffed.set(sniffKey(url), item)
      if (tabId) this.itemTabs.set(sniffKey(url), tabId)
      if (kind === 'hls' || kind === 'dash') {
        this.manifests.push(url)
        if (this.manifests.length > MANIFEST_MAX) this.manifests.shift()
      }
      this.send('browse:sniffed', this.sniffList())
      // HLS 清单异步补时长（嗅探列表展示用；失败静默，不影响收录）
      if (kind === 'hls') void this.resolveHlsDuration(item)
    } finally {
      this.pending.delete(sniffKey(url))
    }
  }

  // HLS 时长：先按媒体清单算 EXTINF 累加；主清单则取前两个变体引用再拉一层
  private async resolveHlsDuration(item: SniffedMedia) {
    let duration = await this.fetchManifestDuration(item.url, item)
    if (duration === null) {
      const master = await this.fetchText(item.url, item)
      if (!master) return
      for (const reference of hlsVariantUris(master).slice(0, 2)) {
        const resolved = resolveReference(reference, item.url)
        if (!resolved) continue
        duration = await this.fetchManifestDuration(resolved, item)
        if (duration !== null) break
      }
    }
    if (duration === null || !Number.isFinite(duration) || duration <= 0) return
    const current = this.sniffed.get(sniffKey(item.url))
    if (!current) return
    current.duration = Math.round(duration)
    this.send('browse:sniffed', this.sniffList())
  }

  private async fetchManifestDuration(url: string, item: SniffedMedia): Promise<number | null> {
    const text = await this.fetchText(url, item)
    return text ? sumHlsDuration(text) : null
  }

  // 带嗅探捕获的头拉文本（签名 CDN 需要同样的 Referer/UA/Cookie 才能取到清单）
  private fetchText(url: string, item: SniffedMedia, timeoutMs = 8000): Promise<string | null> {
    return new Promise((resolve) => {
      const headers: Record<string, string> = {}
      if (item.referer) headers.referer = item.referer
      if (item.userAgent) headers['user-agent'] = item.userAgent
      let cookieHost: string
      try { cookieHost = new URL(url).host } catch { resolve(null); return }
      if (item.cookie && cookieHost === this.cookieHostOf(item.url)) headers.cookie = item.cookie
      let client: ReturnType<typeof net.request>
      try { client = net.request({ method: 'GET', url }) } catch { resolve(null); return }
      const timer = setTimeout(() => { try { client.abort() } catch { /* 已结束 */ } }, timeoutMs)
      const done = (value: string | null) => { clearTimeout(timer); resolve(value) }
      const chunks: Buffer[] = []
      let bytes = 0
      client.on('response', (upstream) => {
        if ((upstream.statusCode || 0) !== 200) { try { client.abort() } catch { /* 已结束 */ }; done(null); return }
        upstream.on('data', (chunk: Buffer) => {
          bytes += chunk.length
          if (bytes > MANIFEST_FETCH_MAX) { try { client.abort() } catch { /* 已结束 */ }; done(null); return }
          chunks.push(Buffer.from(chunk))
        })
        upstream.on('end', () => done(Buffer.concat(chunks).toString('utf8')))
        upstream.on('error', () => done(null))
      })
      client.on('error', () => done(null))
      client.end()
    })
  }

  private cookieHostOf(url: string): string {
    try { return new URL(url).host } catch { return '' }
  }

  private send(channel: string, payload: unknown) {
    if (this.window && !this.window.isDestroyed()) this.window.webContents.send(channel, payload)
  }
}

export const browseController = new BrowseController()
