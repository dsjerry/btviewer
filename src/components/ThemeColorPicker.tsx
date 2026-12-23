import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { t } from '../services/i18n'
import { hexToOklchSliders, normalizeHex, oklchSlidersToHex } from '../services/spectrum-color'

interface EyeDropperResult { sRGBHex: string }
interface EyeDropperInstance { open: () => Promise<EyeDropperResult> }
type EyeDropperCtor = new () => EyeDropperInstance

interface Props {
  open: boolean
  initialHex: string
  palette?: string[]
  recentColors: string[]
  /** 当前解析的明暗模式，用于提示对比度自适应方向 */
  resolvedMode: 'light' | 'dark'
  onChange: (hex: string) => void
  onApply: (hex: string) => void
  onCancel: () => void
}

const ThemeColorPicker: React.FC<Props> = ({ open, initialHex, palette = [], recentColors, resolvedMode, onChange, onApply, onCancel }) => {
  const fallback = normalizeHex(initialHex) ?? '#d8f36a'
  const [color, setColor] = useState(fallback)
  const [hexDraft, setHexDraft] = useState(fallback.toUpperCase())
  const [hexError, setHexError] = useState(false)
  const [eyeDropperError, setEyeDropperError] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const returnFocusRef = useRef<HTMLElement | null>(null)

  const eyeDropperSupported = useMemo(() => typeof window !== 'undefined' && 'EyeDropper' in window, [])

  const applyColor = useCallback((value: string) => {
    const normalized = normalizeHex(value)
    if (!normalized) return false
    setColor(normalized)
    setHexDraft(normalized.toUpperCase())
    setHexError(false)
    onChange(normalized)
    return true
  }, [onChange])

  useEffect(() => {
    if (!open) return
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const normalized = normalizeHex(initialHex) ?? '#d8f36a'
    setColor(normalized)
    setHexDraft(normalized.toUpperCase())
    setHexError(false)
    setEyeDropperError(false)
    const timer = window.setTimeout(() => { inputRef.current?.focus(); inputRef.current?.select() }, 0)
    return () => {
      window.clearTimeout(timer)
      // 关闭/取消后把焦点还给打开取色浮层的控件，键盘操作不丢失位置
      const target = returnFocusRef.current
      if (target && target.isConnected) target.focus()
    }
  }, [open, initialHex])

  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); onCancel(); return }
      if (event.key !== 'Tab' || !dialogRef.current) return
      const focusable = Array.from(dialogRef.current.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), [tabindex="0"]'))
      if (!focusable.length) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus() }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onCancel])

  if (!open) return null
  const sliders = hexToOklchSliders(color)

  const onHexInput = (value: string) => {
    setHexDraft(value)
    const normalized = normalizeHex(value)
    if (normalized) {
      setColor(normalized)
      setHexError(false)
      onChange(normalized)
    } else {
      setHexError(true)
    }
  }

  const onSlider = (patch: Partial<{ l: number; c: number; h: number }>) => {
    const next = { l: sliders.l, c: sliders.c, h: sliders.h, ...patch }
    applyColor(oklchSlidersToHex(next.l, next.c, next.h))
  }

  const pickWithEyeDropper = async () => {
    if (!eyeDropperSupported) return
    try {
      const ctor = (window as unknown as { EyeDropper: EyeDropperCtor }).EyeDropper
      const result = await new ctor().open()
      applyColor(result.sRGBHex)
      setEyeDropperError(false)
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) setEyeDropperError(true)
    }
  }

  const modal = (
    <div className="spectrum-picker-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel() }}>
      <div className="spectrum-picker" role="dialog" aria-modal="true" aria-label={t('settings.themeCustomColor')} ref={dialogRef}>
        <div className="spectrum-picker-head">
          <div>
            <strong>{t('settings.themeCustomColor')}</strong>
            <small>{resolvedMode === 'light' ? t('settings.themeAdaptiveLight') : t('settings.themeAdaptiveDark')}</small>
          </div>
          <button type="button" className="spectrum-picker-close" onClick={onCancel} aria-label={t('settings.themeCancel')}>×</button>
        </div>

        <div className="spectrum-picker-preview-row">
          <span className="spectrum-picker-preview" style={{ background: color }} aria-hidden="true" />
          <div className="spectrum-picker-hex-field">
            <label htmlFor="spectrum-hex-input">{t('settings.themeHex')}</label>
            <input
              id="spectrum-hex-input"
              ref={inputRef}
              type="text"
              value={hexDraft}
              spellCheck={false}
              autoComplete="off"
              aria-invalid={hexError}
              aria-describedby={hexError ? 'spectrum-hex-error' : undefined}
              onChange={(event) => onHexInput(event.target.value)}
              onBlur={() => { if (!hexError) setHexDraft(color.toUpperCase()) }}
            />
            {hexError && <small id="spectrum-hex-error" className="spectrum-picker-error">{t('settings.themeHexInvalid')}</small>}
          </div>
          <label className="spectrum-native-color-label" title={t('settings.themeNativePicker')}>
            <span>{t('settings.themeNativePicker')}</span>
            <input type="color" value={color} onChange={(event) => applyColor(event.target.value)} aria-label={t('settings.themeNativePicker')} />
          </label>
        </div>

        <div className="spectrum-picker-sliders">
          <label>
            <span>{t('settings.themeOKLCHLightness')}</span>
            <input type="range" min={3} max={98} step={1} value={sliders.l} onChange={(event) => onSlider({ l: Number(event.target.value) })} />
            <b>{sliders.l}%</b>
          </label>
          <label>
            <span>{t('settings.themeOKLCHChroma')}</span>
            <input type="range" min={0} max={37} step={0.5} value={sliders.c} onChange={(event) => onSlider({ c: Number(event.target.value) })} />
            <b>{sliders.c.toFixed(1)}</b>
          </label>
          <label>
            <span>{t('settings.themeOKLCHHue')}</span>
            <input type="range" min={0} max={359} step={1} value={sliders.h} onChange={(event) => onSlider({ h: Number(event.target.value) })} />
            <b>{sliders.h}°</b>
          </label>
        </div>

        {palette.length > 0 && (
          <div className="spectrum-picker-section">
            <span className="spectrum-picker-label">{t('settings.themeImagePalette')}</span>
            <div className="spectrum-swatch-row">
              {palette.map((hex) => (
                <button
                  key={hex}
                  type="button"
                  className={`spectrum-swatch-button ${normalizeHex(hex) === color ? 'is-active' : ''}`}
                  style={{ '--swatch': hex } as React.CSSProperties}
                  title={hex.toUpperCase()}
                  aria-label={`${t('settings.themeImagePalette')} ${hex.toUpperCase()}`}
                  onClick={() => applyColor(hex)}
                />
              ))}
            </div>
          </div>
        )}

        <div className="spectrum-picker-section">
          <span className="spectrum-picker-label">{t('settings.themeRecentColors')}</span>
          {recentColors.length ? (
            <div className="spectrum-swatch-row">
              {recentColors.map((hex) => (
                <button
                  key={hex}
                  type="button"
                  className={`spectrum-swatch-button ${normalizeHex(hex) === color ? 'is-active' : ''}`}
                  style={{ '--swatch': hex } as React.CSSProperties}
                  title={hex.toUpperCase()}
                  aria-label={`${t('settings.themeRecentColors')} ${hex.toUpperCase()}`}
                  onClick={() => applyColor(hex)}
                />
              ))}
            </div>
          ) : <span className="spectrum-picker-empty">{t('settings.themeRecentEmpty')}</span>}
        </div>

        <div className="spectrum-picker-foot">
          <button type="button" className="small-button" onClick={pickWithEyeDropper} disabled={!eyeDropperSupported} title={eyeDropperSupported ? t('settings.themeEyeDropperHint') : t('settings.themeEyeDropperUnsupported')}>
            {eyeDropperSupported ? `⌖ ${t('settings.themeEyeDropper')}` : t('settings.themeEyeDropperUnsupported')}
          </button>
          {eyeDropperError && <small className="spectrum-picker-error">{t('settings.themeEyeDropperFailed')}</small>}
          <span className="spectrum-picker-spacer" />
          <button type="button" className="small-button" onClick={onCancel}>{t('settings.themeCancel')}</button>
          <button type="button" className="small-button primary" onClick={() => onApply(color)}>{t('settings.themeApply')}</button>
        </div>
      </div>
    </div>
  )

  return createPortal(modal, document.body)
}

export default ThemeColorPicker
