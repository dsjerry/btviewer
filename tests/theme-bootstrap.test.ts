import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, it } from 'vitest'

const root = join(__dirname, '..')
const html = readFileSync(join(root, 'src/index.html'), 'utf8')
const css = readFileSync(join(root, 'src/styles/global.css'), 'utf8')

describe('首屏防闪色与主题系统样式', () => {
  it('index.html 在模块脚本之前内联恢复主题与 CSS 变量', () => {
    const boot = html.indexOf('btviewer-theme-boot')
    const fallback = html.indexOf("dataset.theme")
    const moduleScript = html.indexOf('<script type="module"')
    expect(boot).toBeGreaterThan(0)
    expect(fallback).toBeGreaterThan(0)
    expect(boot).toBeLessThan(moduleScript)
    expect(html).toContain('varsByMode')
    expect(html).toContain('prefers-color-scheme: dark')
    expect(html).toContain("html[data-theme='light']{background:#f2f2ea")
  })

  it('包含圆形 View Transition、减少动效与播放器隐藏控件淡出规则', () => {
    expect(css).toContain('::view-transition-new(root)')
    expect(css).toContain('clip-path:circle(0 at var(--vt-x')
    expect(css).toContain('@media (prefers-reduced-motion: reduce)')
    expect(css).toContain('.player-page.is-controls-hidden .player-stage::before{opacity:0}')
    expect(css).toContain('.player-page.is-controls-hidden .player-side-tools')
    // 播放器环境光伪元素位于视频容器下方，不覆盖视频帧
    expect(css).toContain('.player-stage::before')
    expect(css).toContain('z-index:1')
  })

  it('氛围微染只作用在背景/侧栏/卡片表面变量上', () => {
    expect(css).toContain('var(--ambiance-card-pct')
    expect(css).toContain('var(--ambiance-sidebar-pct')
    expect(css).toContain('var(--ambiance-glow-pct')
    expect(css).toContain('var(--ambiance-bg-pct')
    // 业务状态色不参与氛围混色
    expect(css).not.toMatch(/--error:color-mix\(in srgb,var\(--accent-raw\)/)
    expect(css).not.toMatch(/--success-icon:color-mix/)
  })
})
