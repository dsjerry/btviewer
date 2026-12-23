import React, { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { SpectrumThemeSettings, ThemeMode } from '../types'
import { t } from '../services/i18n'
import { THEME_ACCENTS, resolveAccent } from '../services/theme-accents'
import { addRecentColor, resolveAppearance, withAppearance } from '../services/spectrum-theme'
import ThemeColorPicker from './ThemeColorPicker'

interface Props {
  mode: ThemeMode
  effectiveMode: ThemeMode
  spectrum: SpectrumThemeSettings
  effectiveSpectrum: SpectrumThemeSettings
  resolvedMode: 'light' | 'dark'
  onPreviewMode: (mode: ThemeMode) => void
  onPreviewSpectrum: (spectrum: SpectrumThemeSettings) => void
  onPreviewEnd: () => void
  onCommitMode: (mode: ThemeMode, origin?: { x: number; y: number }) => void
  onCommitSpectrum: (spectrum: SpectrumThemeSettings, origin?: { x: number; y: number }) => void
  onReset: (origin?: { x: number; y: number }) => void
  onOpenSettings: () => void
}

const modeItems = (): Array<{ value: ThemeMode; icon: string; label: string }> => [
  { value: 'light', icon: '☀', label: t('settings.themeLight') },
  { value: 'dark', icon: '☾', label: t('settings.themeDark') },
  { value: 'system', icon: '◐', label: t('settings.themeSystem') }
]

const originOf = (event: React.MouseEvent<HTMLElement>): { x: number; y: number } | undefined => (
  event.detail > 0 && (event.clientX || event.clientY) ? { x: event.clientX, y: event.clientY } : undefined
)

const ThemeQuickPanel: React.FC<Props> = (props) => {
  const {
    effectiveMode, spectrum, effectiveSpectrum, resolvedMode,
    onPreviewMode, onPreviewSpectrum, onPreviewEnd, onCommitMode, onCommitSpectrum, onReset, onOpenSettings
  } = props
  const [open, setOpen] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [position, setPosition] = useState<{ left: number; bottom: number }>({ left: 12, bottom: 72 })
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const effectiveAppearance = resolveAppearance(effectiveSpectrum, resolvedMode)
  const committedAppearance = resolveAppearance(spectrum, resolvedMode)
  const [intensity, setIntensity] = useState(effectiveAppearance.intensity)
  const intensityRef = useRef(intensity)
  useEffect(() => { intensityRef.current = effectiveAppearance.intensity; setIntensity(effectiveAppearance.intensity) }, [effectiveAppearance.intensity])

  const place = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect()
    if (!rect) return
    const width = 276
    const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - width - 8))
    setPosition({ left, bottom: Math.max(8, window.innerHeight - rect.top + 10) })
  }, [])

  const closePanel = useCallback((restoreFocus = false) => {
    setOpen(false)
    setPickerOpen(false)
    onPreviewEnd()
    if (restoreFocus) triggerRef.current?.focus()
  }, [onPreviewEnd])

  useEffect(() => {
    if (!open) return
    place()
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape' && !pickerOpen) closePanel(true) }
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return
      if ((target as Element | null)?.closest?.('.spectrum-picker-backdrop')) return
      closePanel()
    }
    const onResize = () => place()
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', onDown)
    window.addEventListener('resize', onResize)
    const timer = window.setTimeout(() => {
      panelRef.current?.querySelector<HTMLElement>('button, input')?.focus()
    }, 0)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('resize', onResize)
      window.clearTimeout(timer)
    }
  }, [open, pickerOpen, closePanel, place])

  const previewIntensity = (value: number) => {
    intensityRef.current = value
    setIntensity(value)
    onPreviewSpectrum(withAppearance(spectrum, resolvedMode, { intensity: value }))
  }
  const commitIntensity = () => onCommitSpectrum(withAppearance(spectrum, resolvedMode, { intensity: intensityRef.current }))

  const previewPreset = (accent: string | null) => {
    if (!accent) { onPreviewEnd(); return }
    onPreviewSpectrum(withAppearance(spectrum, resolvedMode, { accent: accent === 'custom' ? 'custom' : resolveAccent(accent) }))
  }

  const openPicker = () => {
    setPickerOpen(true)
  }
  const pickerHex = committedAppearance.accent === 'custom' ? committedAppearance.customColor : committedAppearance.hex
  const onPickerChange = useCallback((hex: string) => {
    onPreviewSpectrum(withAppearance(spectrum, resolvedMode, { accent: 'custom', customColor: hex }))
  }, [spectrum, resolvedMode, onPreviewSpectrum])
  const cancelPicker = () => { setPickerOpen(false); onPreviewEnd() }
  const applyPicker = (hex: string) => {
    setPickerOpen(false)
    const next = withAppearance(spectrum, resolvedMode, { accent: 'custom', customColor: hex })
    onCommitSpectrum({ ...next, recentColors: addRecentColor(next.recentColors, hex) })
  }

  const panel = open ? (
    <div
      ref={panelRef}
      className="theme-quick-panel"
      role="dialog"
      aria-label={t('settings.themeQuickTitle')}
      style={{ left: position.left, bottom: position.bottom }}
    >
      <div className="theme-quick-head">
        <strong>{t('settings.themeQuickTitle')}</strong>
        <button type="button" className="panel-close" onClick={() => closePanel(true)} aria-label={t('settings.themeClose')}>×</button>
      </div>
      <div className="theme-quick-modes" role="radiogroup" aria-label={t('settings.themeMode')}>
        {modeItems().map((item) => {
          const active = effectiveMode === item.value
          return (
            <button
              key={item.value}
              type="button"
              role="radio"
              aria-checked={active}
              className={active ? 'is-active' : ''}
              title={item.label}
              aria-label={item.label}
              onPointerEnter={() => onPreviewMode(item.value)}
              onPointerLeave={onPreviewEnd}
              onFocus={() => onPreviewMode(item.value)}
              onBlur={onPreviewEnd}
              onClick={(event) => onCommitMode(item.value, originOf(event))}
            >
              <span aria-hidden="true">{item.icon}</span>{item.label}
            </button>
          )
        })}
      </div>
      <div className="theme-quick-presets" role="radiogroup" aria-label={t('settings.accentColor')}>
        {THEME_ACCENTS.map((preset) => {
          const active = effectiveAppearance.accent === preset.id
          const label = t(preset.labelKey)
          return (
            <button
              key={preset.id}
              type="button"
              role="radio"
              aria-checked={active}
              className={`theme-quick-dot ${active ? 'is-active' : ''}`}
              style={{ '--preset': preset.swatch } as React.CSSProperties}
              title={`${label} · ${preset.swatch.toUpperCase()}`}
              aria-label={label}
              onPointerEnter={() => previewPreset(preset.id)}
              onPointerLeave={onPreviewEnd}
              onFocus={() => previewPreset(preset.id)}
              onBlur={onPreviewEnd}
              onClick={(event) => onCommitSpectrum(withAppearance(spectrum, resolvedMode, { accent: preset.id }), originOf(event))}
            />
          )
        })}
        <button
          type="button"
          role="radio"
          aria-checked={effectiveAppearance.accent === 'custom'}
          className={`theme-quick-dot theme-quick-dot-custom ${effectiveAppearance.accent === 'custom' ? 'is-active' : ''}`}
          style={{ '--preset': effectiveAppearance.hex } as React.CSSProperties}
          title={t('settings.themeCustomColor')}
          aria-label={t('settings.themeCustomColor')}
          onClick={openPicker}
        />
      </div>
      <div className="theme-quick-slider">
        <label htmlFor="quick-ambiance">{t('settings.themeAmbiance')}</label>
        <input
          id="quick-ambiance"
          type="range"
          min={0}
          max={100}
          step={1}
          value={intensity}
          aria-valuetext={`${intensity}%`}
          onChange={(event) => previewIntensity(Number(event.target.value))}
          onPointerUp={commitIntensity}
          onKeyUp={commitIntensity}
          onBlur={commitIntensity}
        />
        <b>{intensity}%</b>
      </div>
      <div className="theme-quick-actions">
        <button type="button" className="small-button" onClick={openPicker}>{t('settings.themeCustomColor')}</button>
        <button type="button" className="small-button" onClick={() => { closePanel(); onOpenSettings() }}>{t('settings.themeMore')}</button>
        <button type="button" className="small-button" onClick={(event) => { closePanel(); onReset(originOf(event)) }}>{t('settings.themeReset')}</button>
      </div>
    </div>
  ) : null

  return (
    <div className="theme-quick-slot">
      <button
        ref={triggerRef}
        type="button"
        className={`theme-quick-trigger ${open ? 'is-open' : ''}`}
        title={t('settings.themeQuickTitle')}
        aria-label={t('settings.themeQuickTitle')}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => {
          if (open) closePanel(true)
          else { setOpen(true) }
        }}
      >
        <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.8a6.2 6.2 0 100 12.4c1 0 1.5-.5 1.5-1.2 0-.5-.2-.8-.2-1.3 0-.6.5-1.1 1.2-1.1h1.2c1.1 0 1.9-.8 1.9-1.9A6.5 6.5 0 008 1.8z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" /><circle cx="5.1" cy="8" r="1" fill="currentColor" /><circle cx="6.7" cy="5" r="1" fill="currentColor" /><circle cx="10" cy="4.8" r="1" fill="currentColor" /></svg>
      </button>
      {panel && createPortal(panel, document.body)}
      <ThemeColorPicker
        open={pickerOpen}
        initialHex={pickerHex}
        recentColors={spectrum.recentColors}
        resolvedMode={resolvedMode}
        onChange={onPickerChange}
        onApply={applyPicker}
        onCancel={cancelPicker}
      />
    </div>
  )
}

export default ThemeQuickPanel
