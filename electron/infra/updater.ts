// 应用内更新：打包版通过 electron-updater 检查、自动下载并在重启/退出时安装；
// macOS 未使用 Developer ID 签名时 Squirrel.Mac 会拒绝安装，因此改为直接下载 zip 解压，
// 由 Shell 脚本在应用退出后替换 .app 并可选重新打开（仍校验 GitHub API 给出的 sha256）。
import { app, net, shell } from 'electron'
import { execFile, spawn, spawnSync } from 'child_process'
import { createHash } from 'crypto'
import { accessSync, constants, mkdirSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { open as openFile } from 'fs/promises'
import { dirname, join } from 'path'
import { autoUpdater } from 'electron-updater'
import { logger } from './logger'
import {
  cleanReleaseNotes,
  isNewerVersion,
  parseLatestRelease,
  pickMacReleaseAsset,
  releasePageUrl,
  resolveUpdateMode,
  type ReleaseInfo,
  type UpdateDelivery
} from './update-check'
import type { UpdateStatus } from '../../src/services/ipc'

const RELEASES_API = 'https://api.github.com/repos/dsjerry/btviewer/releases/latest'

let initialized = false
let delivery: UpdateDelivery = 'releases-page'
let sender: ((status: UpdateStatus) => void) | null = null
let status: UpdateStatus = { state: 'idle', current: '' }
let checkPromise: Promise<UpdateStatus> | null = null
let macPrepared: { version: string; sourceApp: string; workDir: string } | null = null
let installScheduled = false

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function macBundlePath(): string | null {
  if (process.platform !== 'darwin') return null
  const exeDir = dirname(process.execPath)
  if (!exeDir.endsWith('/Contents/MacOS')) return null
  const bundle = dirname(dirname(exeDir))
  return bundle.endsWith('.app') ? bundle : null
}

function isMacDeveloperIdSigned(): boolean {
  if (process.platform !== 'darwin') return false
  const bundle = macBundlePath()
  if (!bundle) return false
  try {
    const result = spawnSync('codesign', ['-dv', '--verbose=4', bundle], { encoding: 'utf8' })
    const output = `${result.stdout || ''}\n${result.stderr || ''}`
    return /^Authority=Developer ID Application/m.test(output)
  } catch { return false }
}

function canReplaceMacApp(): boolean {
  const bundle = macBundlePath()
  if (!bundle) return false
  try {
    accessSync(dirname(bundle), constants.W_OK)
    return true
  } catch { return false }
}

function patchStatus(patch: Partial<UpdateStatus>): UpdateStatus {
  status = { ...status, ...patch, current: app.getVersion() }
  sender?.(status)
  return status
}

function resetStatusFields() {
  return {
    version: undefined,
    notes: undefined,
    url: undefined,
    percent: undefined,
    transferred: undefined,
    total: undefined,
    bytesPerSecond: undefined,
    message: undefined,
    manual: false,
    canInstall: false
  }
}

function reportError(error: unknown): void {
  const message = errorMessage(error)
  logger.error('updater', message)
  patchStatus({ state: 'error', message, percent: undefined, transferred: undefined, bytesPerSecond: undefined, canInstall: false })
}

function runFile(file: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    execFile(file, args, { encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${file} 执行失败：${(stderr || error.message).trim()}`))
      else resolvePromise({ stdout, stderr })
    })
  })
}

function setupElectronUpdater(): void {
  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.logger = {
    info: (message?: unknown) => logger.info('updater', String(message ?? '')),
    warn: (message?: unknown) => logger.warn('updater', String(message ?? '')),
    error: (message?: unknown) => logger.error('updater', String(message ?? '')),
    debug: (message: string) => logger.info('updater', message)
  }
  autoUpdater.on('checking-for-update', () => {
    patchStatus({ state: 'checking', ...resetStatusFields() })
  })
  autoUpdater.on('update-available', (info) => {
    patchStatus({
      state: 'available',
      ...resetStatusFields(),
      version: info.version,
      notes: cleanReleaseNotes(info.releaseNotes),
      url: releasePageUrl(info.version)
    })
  })
  autoUpdater.on('update-not-available', (info) => {
    patchStatus({
      state: 'not-available',
      ...resetStatusFields(),
      version: info?.version
    })
  })
  autoUpdater.on('download-progress', (progress) => {
    patchStatus({
      state: 'downloading',
      percent: Math.max(0, Math.min(100, Math.round(progress.percent))),
      transferred: progress.transferred,
      total: progress.total,
      bytesPerSecond: progress.bytesPerSecond
    })
  })
  autoUpdater.on('update-downloaded', (info) => {
    patchStatus({
      state: 'downloaded',
      ...resetStatusFields(),
      version: info.version,
      notes: cleanReleaseNotes(info.releaseNotes),
      url: releasePageUrl(info.version),
      percent: 100,
      canInstall: true
    })
  })
  autoUpdater.on('error', (error) => {
    reportError(error)
  })
}

export function initUpdater(sendStatus: (status: UpdateStatus) => void): void {
  if (initialized) {
    sender = sendStatus
    return
  }
  initialized = true
  sender = sendStatus
  status = { state: 'idle', current: app.getVersion() }
  delivery = resolveUpdateMode({
    isPackaged: app.isPackaged,
    platform: process.platform,
    appImage: process.env.APPIMAGE,
    macDeveloperIdSigned: app.isPackaged && isMacDeveloperIdSigned()
  })
  logger.info('updater', `更新通道：${delivery}`)
  if (delivery === 'electron-updater') setupElectronUpdater()
  if (delivery === 'mac-replace') {
    // 与 electron-updater 的 autoInstallOnAppQuit 对齐：下载完成后正常退出也会静默替换，不重新拉起应用。
    app.on('will-quit', () => {
      if (!macPrepared || installScheduled || status.state !== 'downloaded' || !status.canInstall) return
      try {
        scheduleMacInstall(false)
      } catch (error) {
        logger.error('updater', `退出时安排安装失败：${errorMessage(error)}`)
      }
    })
  }
}

export function getUpdateStatus(): UpdateStatus {
  return status
}

async function fetchLatestRelease(): Promise<ReleaseInfo> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 8000)
  try {
    const response = await net.fetch(RELEASES_API, {
      headers: { 'user-agent': `BTViewer/${app.getVersion()}`, accept: 'application/vnd.github+json' },
      signal: controller.signal,
      redirect: 'follow'
    })
    if (!response.ok) {
      throw new Error(response.status === 404 ? '仓库还没有发布 Release' : `GitHub 返回 ${response.status}`)
    }
    const release = parseLatestRelease(await response.text())
    if (!release) throw new Error('无法解析 Release 信息')
    return release
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw new Error('检查更新超时', { cause: error })
    throw new Error(`检查更新失败：${errorMessage(error)}`, { cause: error })
  } finally {
    clearTimeout(timer)
  }
}

async function checkWithAutoUpdater(): Promise<UpdateStatus> {
  patchStatus({ state: 'checking', ...resetStatusFields() })
  try {
    const result = await autoUpdater.checkForUpdates()
    if (!result) {
      // 更新器判定当前运行方式不可用（例如 Linux 非 AppImage 运行方式）→ 退回 GitHub Release 检查
      delivery = 'releases-page'
      return checkFromGitHub()
    }
    return status
  } catch (error) {
    if (status.state !== 'error') reportError(error)
    throw error
  }
}

async function checkFromGitHub(): Promise<UpdateStatus> {
  patchStatus({ state: 'checking', ...resetStatusFields() })
  try {
    const release = await fetchLatestRelease()
    const current = app.getVersion()
    if (!isNewerVersion(release.version, current)) {
      patchStatus({
        state: 'not-available',
        ...resetStatusFields(),
        url: release.url || releasePageUrl(release.version)
      })
      return status
    }
    const manual = delivery !== 'mac-replace'
    patchStatus({
      state: 'available',
      ...resetStatusFields(),
      version: release.version,
      notes: release.notes,
      url: release.url || releasePageUrl(release.version),
      manual
    })
    if (!manual) void downloadMacRelease(release)
    return status
  } catch (error) {
    if (status.state !== 'error') reportError(error)
    throw error
  }
}

async function downloadMacRelease(release: ReleaseInfo): Promise<void> {
  const installable = canReplaceMacApp()
  const ext: 'zip' | 'dmg' = installable ? 'zip' : 'dmg'
  const asset = pickMacReleaseAsset(release.assets, process.arch, ext)
  if (!asset) {
    patchStatus({ state: 'available', manual: true })
    logger.warn('updater', `Release ${release.version} 缺少适用于 ${process.arch} 的 .${ext} 安装包`)
    return
  }
  const updatesRoot = join(app.getPath('userData'), 'updates')
  const workDir = join(updatesRoot, release.version.replace(/[^\w.-]/g, '_'))
  const filePath = join(workDir, asset.name.replace(/[^\w.-]/g, '_'))
  try {
    rmSync(updatesRoot, { recursive: true, force: true })
    mkdirSync(workDir, { recursive: true })
    patchStatus({
      state: 'downloading',
      version: release.version,
      notes: release.notes,
      url: release.url || releasePageUrl(release.version),
      percent: 0,
      transferred: 0,
      total: asset.size,
      bytesPerSecond: 0,
      message: undefined,
      manual: false,
      canInstall: false
    })
    const response = await net.fetch(asset.url, {
      redirect: 'follow',
      headers: { 'user-agent': `BTViewer/${app.getVersion()}` }
    })
    if (!response.ok) throw new Error(`下载更新失败：GitHub 返回 ${response.status}`)
    const reader = response.body?.getReader()
    if (!reader) throw new Error('下载更新失败：响应内容为空')
    const total = asset.size || Number(response.headers.get('content-length')) || 0
    const hash = createHash('sha256')
    let transferred = 0
    let lastEmit = 0
    const startedAt = Date.now()
    const handle = await openFile(filePath, 'w')
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value || !value.byteLength) continue
        transferred += value.byteLength
        hash.update(value)
        await handle.write(value, 0, value.byteLength, null)
        const now = Date.now()
        if (now - lastEmit >= 120) {
          lastEmit = now
          patchStatus({
            state: 'downloading',
            percent: total ? Math.min(99, Math.round((transferred / total) * 100)) : undefined,
            transferred,
            total,
            bytesPerSecond: transferred / Math.max(0.001, (now - startedAt) / 1000)
          })
        }
      }
    } finally {
      await handle.close()
    }
    if (asset.sha256 && hash.digest('hex') !== asset.sha256) {
      throw new Error('更新包校验失败，请重试')
    }
    if (!installable) {
      patchStatus({
        state: 'downloaded',
        percent: 100,
        transferred,
        total: total || transferred,
        bytesPerSecond: undefined,
        canInstall: false,
        manual: true,
        message: undefined
      })
      const openError = await shell.openPath(filePath)
      if (openError) {
        shell.showItemInFolder(filePath)
        logger.warn('updater', `无法打开下载的安装包：${openError}`)
      }
      return
    }
    const extractDir = join(workDir, 'extracted')
    mkdirSync(extractDir, { recursive: true })
    await runFile('/usr/bin/ditto', ['-x', '-k', filePath, extractDir])
    try { rmSync(filePath, { force: true }) } catch { /* 解压后删掉 zip，脚本退出时清理其余目录 */ }
    const appName = readdirSync(extractDir).find((name) => name.endsWith('.app'))
    if (!appName) throw new Error('更新包内容异常：未找到应用')
    const sourceApp = join(extractDir, appName)
    const plist = join(sourceApp, 'Contents', 'Info.plist')
    const plistVersion = (await runFile('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', plist])).stdout.trim()
    if (plistVersion && plistVersion !== release.version) throw new Error(`更新包版本不匹配：${plistVersion}`)
    macPrepared = { version: release.version, sourceApp, workDir }
    installScheduled = false
    patchStatus({
      state: 'downloaded',
      percent: 100,
      transferred,
      total: total || transferred,
      bytesPerSecond: undefined,
      canInstall: true,
      manual: false,
      message: undefined
    })
    logger.info('updater', `macOS 更新 ${release.version} 已下载并解压，等待重启安装`)
  } catch (error) {
    try { rmSync(workDir, { recursive: true, force: true }) } catch { /* ignore */ }
    reportError(error)
  }
}

function scheduleMacInstall(relaunch: boolean): void {
  if (!macPrepared) throw new Error('更新尚未下载完成')
  if (installScheduled) return
  const bundle = macBundlePath()
  if (!bundle) throw new Error('无法定位当前应用位置')
  const scriptPath = join(macPrepared.workDir, 'install-update.sh')
  const script = `#!/bin/sh
PID="$1"
TARGET="$2"
SOURCE="$3"
WORKDIR="$4"
RELAUNCH="$5"
while kill -0 "$PID" 2>/dev/null; do sleep 0.25; done
sleep 0.5
STAGED="\${TARGET}.updating-$$"
BACKUP="\${TARGET}.old-$$"
rm -rf "$STAGED" "$BACKUP"
if ! /usr/bin/ditto "$SOURCE" "$STAGED"; then
  rm -rf "$STAGED"
  [ "$RELAUNCH" = "1" ] && /usr/bin/open "$TARGET"
  exit 1
fi
if [ -e "$TARGET" ]; then
  mv "$TARGET" "$BACKUP" || { rm -rf "$STAGED"; [ "$RELAUNCH" = "1" ] && /usr/bin/open "$TARGET"; exit 1; }
fi
if ! mv "$STAGED" "$TARGET"; then
  [ -e "$BACKUP" ] && mv "$BACKUP" "$TARGET"
  [ "$RELAUNCH" = "1" ] && /usr/bin/open "$TARGET"
  exit 1
fi
rm -rf "$BACKUP"
/usr/bin/xattr -dr com.apple.quarantine "$TARGET" 2>/dev/null
rm -rf "$WORKDIR"
[ "$RELAUNCH" = "1" ] && /usr/bin/open "$TARGET"
exit 0
`
  writeFileSync(scriptPath, script, { mode: 0o700 })
  const child = spawn('/bin/sh', [scriptPath, String(process.pid), bundle, macPrepared.sourceApp, macPrepared.workDir, relaunch ? '1' : '0'], {
    detached: true,
    stdio: 'ignore'
  })
  child.unref()
  installScheduled = true
  logger.info('updater', `已安排 macOS 更新安装（${relaunch ? '重启并安装' : '退出时安装'}）`)
}

export function installUpdate(): void {
  if (delivery === 'electron-updater') {
    if (status.state !== 'downloaded' || !status.canInstall) throw new Error('更新尚未下载完成')
    autoUpdater.quitAndInstall(true, true)
    return
  }
  if (delivery === 'mac-replace') {
    if (!macPrepared || status.state !== 'downloaded' || !status.canInstall) throw new Error('更新尚未下载完成')
    scheduleMacInstall(true)
    app.quit()
    return
  }
  throw new Error('当前运行方式不支持应用内自动安装，请前往 Releases 页面下载')
}

export async function checkForUpdates(): Promise<UpdateStatus> {
  if (!initialized) throw new Error('更新模块尚未初始化')
  if (status.state === 'downloading' || (status.state === 'downloaded' && status.canInstall)) return status
  if (checkPromise) return checkPromise
  const run = (async () => (delivery === 'electron-updater' ? checkWithAutoUpdater() : checkFromGitHub()))()
  checkPromise = run.finally(() => { checkPromise = null })
  return checkPromise
}
