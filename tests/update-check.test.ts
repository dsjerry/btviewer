import { describe, expect, it } from 'vitest'
import { cleanReleaseNotes, isNewerVersion, normalizeVersion, parseLatestRelease, pickMacReleaseAsset, releasePageUrl, resolveUpdateMode } from '../electron/infra/update-check'

describe('normalizeVersion', () => {
  it('去 v 前缀并补足三段', () => {
    expect(normalizeVersion('v1.2.3')).toEqual([1, 2, 3])
    expect(normalizeVersion('1.2')).toEqual([1, 2, 0])
    expect(normalizeVersion('2')).toEqual([2, 0, 0])
  })

  it('预发布与构建后缀不参与比较', () => {
    expect(normalizeVersion('1.0.0-beta.1')).toEqual([1, 0, 0])
    expect(normalizeVersion('1.0.0+build7')).toEqual([1, 0, 0])
  })

  it('非法输入退化为 0', () => {
    expect(normalizeVersion('')).toEqual([0, 0, 0])
    expect(normalizeVersion('abc')).toEqual([0, 0, 0])
  })
})

describe('isNewerVersion', () => {
  it('更高的次版本/修订号算新版本', () => {
    expect(isNewerVersion('1.0.1', '1.0.0')).toBe(true)
    expect(isNewerVersion('1.1.0', '1.0.9')).toBe(true)
    expect(isNewerVersion('v2.0.0', '1.9.9')).toBe(true)
  })

  it('相同或更低不算新版本', () => {
    expect(isNewerVersion('1.0.0', '1.0.0')).toBe(false)
    expect(isNewerVersion('0.9.9', '1.0.0')).toBe(false)
    expect(isNewerVersion('1.0.0-beta.2', '1.0.0')).toBe(false)
  })

  it('位数不同也能比较', () => {
    expect(isNewerVersion('1.2', '1.1.9')).toBe(true)
    expect(isNewerVersion('1.2.0', '1.2')).toBe(false)
  })
})

describe('parseLatestRelease', () => {
  it('解析出可用的 Release 信息', () => {
    const json = JSON.stringify({ tag_name: 'v1.2.0', html_url: 'https://github.com/dsjerry/btviewer/releases/tag/v1.2.0', published_at: '2026-01-01T00:00:00Z', body: ' 修复若干问题 ' })
    expect(parseLatestRelease(json)).toEqual({
      version: '1.2.0',
      url: 'https://github.com/dsjerry/btviewer/releases/tag/v1.2.0',
      publishedAt: '2026-01-01T00:00:00Z',
      notes: '修复若干问题',
      assets: []
    })
  })

  it('缺少 tag_name 或非法 JSON 返回 null', () => {
    expect(parseLatestRelease(JSON.stringify({ message: 'Not Found' }))).toBeNull()
    expect(parseLatestRelease('not json')).toBeNull()
  })

  it('过长的更新说明被截断', () => {
    const release = parseLatestRelease(JSON.stringify({ tag_name: 'v1.0.0', body: 'x'.repeat(2000) }))
    expect(release?.notes.length).toBe(600)
  })

  it('解析下载资源与 sha256 摘要，忽略非法条目', () => {
    const digest = 'a'.repeat(64)
    const json = JSON.stringify({
      tag_name: 'v1.2.0',
      assets: [
        { name: 'BTViewer-1.2.0-mac-arm64.zip', browser_download_url: 'https://example.com/app.zip', size: 123, digest: `sha256:${digest}` },
        { name: 'BTViewer-1.2.0-win-x64.exe', browser_download_url: 'https://example.com/app.exe', size: -1, digest: 'sha256:bad' },
        { name: 'latest.yml' },
        null
      ]
    })
    expect(parseLatestRelease(json)?.assets).toEqual([
      { name: 'BTViewer-1.2.0-mac-arm64.zip', url: 'https://example.com/app.zip', size: 123, sha256: digest },
      { name: 'BTViewer-1.2.0-win-x64.exe', url: 'https://example.com/app.exe', size: 0 }
    ])
  })
})

describe('pickMacReleaseAsset', () => {
  const assets = [
    { name: 'BTViewer-1.2.0-mac-arm64.dmg', url: 'dmg-arm', size: 1 },
    { name: 'BTViewer-1.2.0-mac-arm64.zip', url: 'zip-arm', size: 1 },
    { name: 'BTViewer-1.2.0-mac-x64.zip', url: 'zip-x64', size: 1 },
    { name: 'BTViewer-1.2.0-mac-universal.dmg', url: 'dmg-universal', size: 1 }
  ]

  it('优先匹配当前架构与后缀', () => {
    expect(pickMacReleaseAsset(assets, 'arm64', 'zip')?.url).toBe('zip-arm')
    expect(pickMacReleaseAsset(assets, 'x64', 'zip')?.url).toBe('zip-x64')
    expect(pickMacReleaseAsset(assets, 'arm64', 'dmg')?.url).toBe('dmg-arm')
  })

  it('缺少精确架构时回退 universal', () => {
    expect(pickMacReleaseAsset(assets, 'x64', 'dmg')?.url).toBe('dmg-universal')
    expect(pickMacReleaseAsset([], 'arm64', 'zip')).toBeNull()
  })
})

describe('cleanReleaseNotes', () => {
  it('去掉 HTML 标签与实体，保留多行摘要', () => {
    expect(cleanReleaseNotes('<p>修复&nbsp;<b>崩溃</b></p><ul><li>改进 &amp; 优化</li></ul>')).toBe('修复 崩溃\n改进 & 优化')
  })

  it('支持 [{ version, note }] 数组并截断', () => {
    expect(cleanReleaseNotes([{ version: '1.0.0', note: '<p>第一条</p>' }, { note: '第二条' }])).toBe('第一条\n第二条')
    expect(cleanReleaseNotes('x'.repeat(1000)).length).toBe(600)
    expect(cleanReleaseNotes(undefined)).toBe('')
  })
})

describe('resolveUpdateMode', () => {
  it('开发态走 Releases 页面', () => {
    expect(resolveUpdateMode({ isPackaged: false, platform: 'darwin' })).toBe('releases-page')
    expect(resolveUpdateMode({ isPackaged: false, platform: 'win32' })).toBe('releases-page')
  })

  it('Windows 与 Linux AppImage 走 electron-updater', () => {
    expect(resolveUpdateMode({ isPackaged: true, platform: 'win32' })).toBe('electron-updater')
    expect(resolveUpdateMode({ isPackaged: true, platform: 'linux', appImage: '/tmp/BTViewer.AppImage' })).toBe('electron-updater')
  })

  it('Linux deb 走 Releases 页面', () => {
    expect(resolveUpdateMode({ isPackaged: true, platform: 'linux' })).toBe('releases-page')
  })

  it('macOS 只有 Developer ID 签名才走 electron-updater，否则用 zip 替换', () => {
    expect(resolveUpdateMode({ isPackaged: true, platform: 'darwin', macDeveloperIdSigned: true })).toBe('electron-updater')
    expect(resolveUpdateMode({ isPackaged: true, platform: 'darwin', macDeveloperIdSigned: false })).toBe('mac-replace')
  })
})

describe('releasePageUrl', () => {
  it('按版本号生成 tag 链接，空版本回退 latest', () => {
    expect(releasePageUrl('1.8.1')).toBe('https://github.com/dsjerry/btviewer/releases/tag/v1.8.1')
    expect(releasePageUrl('v1.8.1')).toBe('https://github.com/dsjerry/btviewer/releases/tag/v1.8.1')
    expect(releasePageUrl('')).toBe('https://github.com/dsjerry/btviewer/releases/latest')
  })
})
