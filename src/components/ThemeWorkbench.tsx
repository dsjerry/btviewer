import React, { useCallback, useEffect, useRef, useState } from 'react'
import type { SpectrumThemeSettings, ThemeMode, TorrentStatus } from '../types'
import { t } from '../services/i18n'
import { THEME_ACCENTS, resolveAccent } from '../services/theme-accents'
import { addRecentColor, resolveAppearance, setPerMode, withAppearance } from '../services/spectrum-theme'
import { formatSize, formatSpeed } from '../services/task-meta'
import { extractPaletteFromFile } from '../services/image-theme'
import ThemeColorPicker from './ThemeColorPicker'

export interface ThemeClickOrigin { x: number; y: number }

interface Props {
  mode: ThemeMode
  effectiveMode: ThemeMode
  spectrum: SpectrumThemeSettings
  effectiveSpectrum: SpectrumThemeSettings
  resolvedMode: 'light' | 'dark'
  previewTorrent?: TorrentStatus | null
  onPreviewMode: (mode: ThemeMode) => void
  onPreviewSpectrum: (spectrum: SpectrumThemeSettings) => void
  onPreviewEnd: () => void
  onCommitMode: (mode: ThemeMode, origin?: ThemeClickOrigin) => void
  onCommitSpectrum: (spectrum: SpectrumThemeSettings, origin?: ThemeClickOrigin) => void
  onReset: (origin?: ThemeClickOrigin) => void
}

const modeOptions = (): Array<{ value: ThemeMode; label: string; icon: string }> => [
  { value: 'light', label: t('settings.themeLight'), icon: '☀' },
  { value: 'dark', label: t('settings.themeDark'), icon: '☾' },
  { value: 'system', label: t('settings.themeSystem'), icon: '◐' }
]

const originOf = (event: React.MouseEvent<HTMLElement>): ThemeClickOrigin | undefined => (
  event.detail > 0 && (event.clientX || event.clientY) ? { x: event.clientX, y: event.clientY } : undefined
)

const ThumbMini: React.FC<{ variant: 'light' | 'dark'; label?: string }> = ({ variant }) => (
  <span className={`theme-thumb-mini is-${variant}`} aria-hidden="true">
    <span className="theme-thumb-mini-side"><i /><i /><i /></span>
    <span className="theme-thumb-mini-main">
      <span className="theme-thumb-mini-bar" />
      <span className="theme-thumb-mini-card">
        <b />
        <span className="theme-thumb-mini-progress"><i /></span>
        <small><em /><em /></small>
      </span>
    </span>
  </span>
)

const ThemeWorkbench: React.FC<Props> = ({
  effectiveMode, spectrum, effectiveSpectrum, resolvedMode, previewTorrent,
  onPreviewMode, onPreviewSpectrum, onPreviewEnd, onCommitMode, onCommitSpectrum, onReset
}) => {
  const [intensityDraft, setIntensityDraft] = useState(() => resolveAppearance(effectiveSpectrum, resolvedMode).intensity)
  const intensityRef = useRef(intensityDraft)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [pickerSeed, setPickerSeed] = useState('#d8f36a')
  const [pickerPalette, setPickerPalette] = useState<string[]>([])
  const [imageBusy, setImageBusy] = useState(false)
  const [imageError, setImageError] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  // 图片取色打开取色浮层后，取消/应用都要清掉临时预览
  const pickerOpenRef = useRef(false)
  pickerOpenRef.current = pickerOpen

  const effectiveAppearance = resolveAppearance(effectiveSpectrum, resolvedMode)
  const committedAppearance = resolveAppearance(spectrum, resolvedMode)
  const effectiveIntensity = effectiveAppearance.intensity
  useEffect(() => { intensityRef.current = effectiveIntensity; setIntensityDraft(effectiveIntensity) }, [effectiveIntensity])

  useEffect(() => () => { if (pickerOpenRef.current) onPreviewEnd() }, [onPreviewEnd])

  const previewPreset = useCallback((accent: string | null) => {
    if (!accent) { onPreviewEnd(); return }
    onPreviewSpectrum(withAppearance(spectrum, resolvedMode, { accent: accent === 'custom' ? 'custom' : resolveAccent(accent) }))
  }, [spectrum, resolvedMode, onPreviewSpectrum, onPreviewEnd])

  const previewIntensity = (value: number) => {
    intensityRef.current = value
    setIntensityDraft(value)
    onPreviewSpectrum(withAppearance(spectrum, resolvedMode, { intensity: value }))
  }
  // 用 ref 读取最新值，避免指针抬起与最后一次 input 同帧时提交到旧强度
  const commitIntensity = () => {
    onCommitSpectrum(withAppearance(spectrum, resolvedMode, { intensity: intensityRef.current }))
  }

  const openCustomPicker = () => {
    setPickerSeed(committedAppearance.accent === 'custom' ? committedAppearance.customColor : committedAppearance.hex)
    setPickerPalette([])
    setImageError(null)
    setPickerOpen(true)
  }

  const onPickerChange = useCallback((hex: string) => {
    onPreviewSpectrum(withAppearance(spectrum, resolvedMode, { accent: 'custom', customColor: hex }))
  }, [spectrum, resolvedMode, onPreviewSpectrum])

  const onPickerCancel = useCallback(() => {
    setPickerOpen(false)
    onPreviewEnd()
  }, [onPreviewEnd])

  const onPickerApply = useCallback((hex: string) => {
    setPickerOpen(false)
    const next = withAppearance(spectrum, resolvedMode, { accent: 'custom', customColor: hex })
    onCommitSpectrum({ ...next, recentColors: addRecentColor(next.recentColors, hex) })
  }, [spectrum, resolvedMode, onCommitSpectrum])

  const onPickImageFile = async (file: File | null) => {
    if (!file) return
    setImageBusy(true)
    setImageError(null)
    try {
      const palette = await extractPaletteFromFile(file, 5)
      if (!palette.length) { setImageError(t('settings.themeImageFailed')); return }
      setPickerPalette(palette)
      setPickerSeed(palette[0])
      setPickerOpen(true)
      onPreviewSpectrum(withAppearance(spectrum, resolvedMode, { accent: 'custom', customColor: palette[0] }))
    } catch {
      setImageError(t('settings.themeImageFailed'))
    } finally {
      setImageBusy(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  const togglePerMode = (checked: boolean) => {
    onCommitSpectrum(setPerMode(spectrum, checked, resolvedMode))
  }

  const togglePlayerDynamic = (checked: boolean) => {
    onCommitSpectrum({ ...spectrum, playerDynamicColor: checked })
  }

  // 不用 useMemo：切换语言后预览里的示例标题也需要跟着立即刷新
  const previewTask = previewTorrent ? {
    name: previewTorrent.name,
    progress: Math.min(100, Math.max(0, Math.round(previewTorrent.progress * 100))),
    down: formatSpeed(previewTorrent.downloadSpeed || 0),
    peers: previewTorrent.numPeers,
    size: `${formatSize(previewTorrent.downloaded)} / ${formatSize(previewTorrent.totalSize)}`
  } : {
    name: t('settings.themePreviewTaskName'),
    progress: 62,
    down: '4.2 MB/s',
    peers: 28,
    size: '1.4 GB / 2.3 GB'
  }

  return (
    <div className="spectrum-workbench">
      <div className="spectrum-workbench-grid">
        <div className="spectrum-workbench-controls">
          <section className="spectrum-section" aria-labelledby="spectrum-mode-label">
            <div className="spectrum-section-head">
              <span id="spectrum-mode-label">{t('settings.themeMode')}</span>
              <small>{t('settings.themeHoverPreview')}</small>
            </div>
            <div className="theme-thumb-grid" role="radiogroup" aria-labelledby="spectrum-mode-label">
              {modeOptions().map((option) => {
                const active = effectiveMode === option.value
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={`theme-thumb-card ${active ? 'is-active' : ''}`}
                    style={{ '--thumb-accent': effectiveAppearance.hex } as React.CSSProperties}
                    onPointerEnter={() => onPreviewMode(option.value)}
                    onPointerLeave={onPreviewEnd}
                    onFocus={() => onPreviewMode(option.value)}
                    onBlur={onPreviewEnd}
                    onClick={(event) => onCommitMode(option.value, originOf(event))}
                  >
                    <span className={`theme-thumb-preview ${option.value === 'system' ? 'is-system' : ''}`} aria-hidden="true">
                      {option.value === 'system'
                        ? <><ThumbMini variant="light" /><ThumbMini variant="dark" /></>
                        : <ThumbMini variant={option.value} />}
                    </span>
                    <span className="theme-thumb-label"><span aria-hidden="true">{option.icon}</span>{option.label}</span>
                  </button>
                )
              })}
            </div>
          </section>

          <section className="spectrum-section" aria-labelledby="spectrum-accent-label">
            <div className="spectrum-section-head">
              <span id="spectrum-accent-label">{t('settings.accentColor')}</span>
              <small>{t('settings.accentHint')}</small>
            </div>
            <div className="spectrum-preset-grid" role="radiogroup" aria-labelledby="spectrum-accent-label">
              {THEME_ACCENTS.map((preset) => {
                const active = effectiveAppearance.accent === preset.id
                const label = t(preset.labelKey)
                return (
                  <button
                    key={preset.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={`spectrum-preset ${active ? 'is-active' : ''}`}
                    aria-label={label}
                    title={`${label} · ${preset.swatch.toUpperCase()}`}
                    onPointerEnter={() => previewPreset(preset.id)}
                    onPointerLeave={onPreviewEnd}
                    onFocus={() => previewPreset(preset.id)}
                    onBlur={onPreviewEnd}
                    onClick={(event) => onCommitSpectrum(withAppearance(spectrum, resolvedMode, { accent: preset.id }), originOf(event))}
                  >
                    <span className="spectrum-preset-dot" style={{ '--preset': preset.swatch } as React.CSSProperties} aria-hidden="true" />
                    <span className="spectrum-preset-name">{label}</span>
                    <code>{preset.swatch.slice(1).toUpperCase()}</code>
                  </button>
                )
              })}
              <button
                type="button"
                role="radio"
                aria-checked={effectiveAppearance.accent === 'custom'}
                className={`spectrum-preset spectrum-preset-custom ${effectiveAppearance.accent === 'custom' ? 'is-active' : ''}`}
                aria-label={t('settings.themeCustomColor')}
                title={t('settings.themeCustomColor')}
                onClick={openCustomPicker}
              >
                <span className="spectrum-preset-dot spectrum-preset-dot-custom" style={{ '--preset': effectiveAppearance.hex } as React.CSSProperties} aria-hidden="true" />
                <span className="spectrum-preset-name">{t('settings.themeCustomColor')}</span>
                <code>{effectiveAppearance.accent === 'custom' ? effectiveAppearance.customColor.slice(1).toUpperCase() : 'HEX'}</code>
              </button>
            </div>
            <div className="spectrum-inline-actions">
              <button type="button" className="small-button" onClick={openCustomPicker}>{t('settings.themeCustomColor')}</button>
              <button type="button" className="small-button" onClick={(event) => onReset(originOf(event))}>{t('settings.themeReset')}</button>
              <span className="spectrum-hint">{t('settings.themeHoverPreview')}</span>
            </div>
          </section>

          <section className="spectrum-section" aria-labelledby="spectrum-ambiance-label">
            <div className="spectrum-section-head">
              <label htmlFor="spectrum-ambiance" id="spectrum-ambiance-label">{t('settings.themeAmbiance')}</label>
              <b className="spectrum-value">{intensityDraft}%</b>
            </div>
            <input
              id="spectrum-ambiance"
              className="spectrum-range"
              type="range"
              min={0}
              max={100}
              step={1}
              value={intensityDraft}
              aria-valuetext={`${intensityDraft}%`}
              onChange={(event) => previewIntensity(Number(event.target.value))}
              onPointerUp={commitIntensity}
              onKeyUp={commitIntensity}
              onBlur={commitIntensity}
            />
            <div className="spectrum-section-foot">
              <small>{t('settings.themeAmbianceHint')}</small>
              <label className="settings-check spectrum-check">
                <input type="checkbox" checked={spectrum.perMode} onChange={(event) => togglePerMode(event.target.checked)} />
                {t('settings.themePerMode')}
              </label>
            </div>
            {spectrum.perMode && <small className="spectrum-mode-note">{resolvedMode === 'light' ? t('settings.themeEditingLight') : t('settings.themeEditingDark')}</small>}
          </section>

          <section className="spectrum-section" aria-labelledby="spectrum-image-label">
            <div className="spectrum-section-head">
              <span id="spectrum-image-label">{t('settings.themeImageTitle')}</span>
            </div>
            <div className="spectrum-inline-actions">
              <button type="button" className="small-button" disabled={imageBusy} onClick={() => fileInputRef.current?.click()}>
                {imageBusy ? t('settings.themeImageReading') : `▧ ${t('settings.themeImagePick')}`}
              </button>
              <input ref={fileInputRef} type="file" accept="image/*" hidden onChange={(event) => void onPickImageFile(event.target.files?.[0] ?? null)} />
              <span className="spectrum-hint">{t('settings.themeImageHint')}</span>
            </div>
            {imageError && <p className="spectrum-error" role="alert">{imageError}</p>}
            <label className="settings-check spectrum-check spectrum-player-toggle">
              <input type="checkbox" checked={spectrum.playerDynamicColor} onChange={(event) => togglePlayerDynamic(event.target.checked)} />
              {t('settings.themePlayerDynamic')}
            </label>
            <small className="spectrum-hint spectrum-player-hint">{t('settings.themePlayerDynamicHint')}</small>
          </section>
        </div>

        <aside className="spectrum-preview-column" aria-label={t('settings.themePreviewTitle')}>
          <div className="spectrum-preview-head">
            <span>{t('settings.themePreviewTitle')}</span>
            <small>{resolvedMode === 'light' ? t('settings.themeLight') : t('settings.themeDark')} · {effectiveAppearance.hex.toUpperCase()}</small>
          </div>
          <div className="spectrum-preview">
            <div className="spectrum-preview-sidebar" aria-hidden="true">
              <span className="spectrum-preview-brand"><i />BT</span>
              <span className="spectrum-preview-nav is-active"><i /><em /></span>
              <span className="spectrum-preview-nav"><i /><em /></span>
              <span className="spectrum-preview-nav"><i /><em /></span>
              <span className="spectrum-preview-nav"><i /><em /></span>
            </div>
            <div className="spectrum-preview-main">
              <div className="spectrum-preview-topbar" aria-hidden="true"><span /><span /><span /></div>
              <div className="spectrum-preview-content">
                <div className="spectrum-preview-heading" aria-hidden="true"><b /><small /></div>
                <article className="download-item spectrum-preview-download">
                  <div className="download-main">
                    <span className="download-status downloading"><span />{t('settings.themePreviewDownloading')}</span>
                    <span className="task-type">BT</span>
                    <h3 title={previewTask.name}>{previewTask.name}</h3>
                  </div>
                  <div className="big-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={previewTask.progress} aria-label={t('settings.themePreviewTitle')}>
                    <span style={{ width: `${previewTask.progress}%` }} />
                  </div>
                  <div className="download-stats">
                    <span><b>↓</b> {previewTask.down}</span>
                    <span><b>↑</b> 620 KB/s</span>
                    <span>{t('downloads.peers', { count: previewTask.peers })}</span>
                    <span>{previewTask.size}</span>
                  </div>
                  <div className="item-actions" aria-hidden="true">
                    <button type="button" className="small-button" tabIndex={-1}>{t('downloads.pause')}</button>
                    <button type="button" className="small-button" tabIndex={-1}>{t('downloads.detail')}</button>
                    <button type="button" className="small-button danger" tabIndex={-1}>{t('downloads.remove')}</button>
                  </div>
                </article>
                <div className="spectrum-preview-rows" aria-hidden="true">
                  <span><i /><em /></span>
                  <span><i /><em /></span>
                </div>
              </div>
            </div>
          </div>
          <small className="spectrum-preview-foot">{t('settings.themePreviewHint')}</small>
        </aside>
      </div>

      <ThemeColorPicker
        open={pickerOpen}
        initialHex={pickerSeed}
        palette={pickerPalette}
        recentColors={spectrum.recentColors}
        resolvedMode={resolvedMode}
        onChange={onPickerChange}
        onApply={onPickerApply}
        onCancel={onPickerCancel}
      />
    </div>
  )
}

export default ThemeWorkbench
