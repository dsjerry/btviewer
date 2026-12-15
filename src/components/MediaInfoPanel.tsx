// 媒体信息展示组件：详情页弹窗（MediaInfoDialog）与播放器信息面板（MediaInfoDetails）共用同一套字段渲染。
// 仅在面板真正打开（组件挂载）时才请求 ipc.mediaInfo，不在文件列表渲染时批量探测。
import React, { useEffect, useState } from 'react'
import { ipc } from '../services/ipc'
import { t } from '../services/i18n'
import { formatBitrate, formatBytes, formatChannels, formatCodec, formatDuration, formatFps, formatMediaInfoText, formatResolution, formatSampleRate, MEDIA_INFO_UNKNOWN } from '../services/media-info'
import type { MediaInfo, MediaInfoAudio, MediaInfoVideo, TorrentFileInfo } from '../types'

const InfoRow: React.FC<{ label: string; value?: string }> = ({ label, value }) => (
  <div className="media-info-row"><span className="media-info-label">{label}</span><span className="media-info-value">{value || MEDIA_INFO_UNKNOWN}</span></div>
)

const VideoSection: React.FC<{ video: MediaInfoVideo }> = ({ video }) => {
  const resolution = formatResolution(video.width, video.height)
  const fps = formatFps(video.fps)
  const bitRate = formatBitrate(video.bitRate)
  return (
    <div className="media-info-section">
      <div className="media-info-section-title">{t('info.video')}</div>
      <InfoRow label={t('info.codec')} value={formatCodec(video.codec)} />
      <InfoRow label={t('info.resolution')} value={resolution} />
      {fps && <InfoRow label={t('info.fps')} value={fps} />}
      {bitRate && <InfoRow label={t('info.videoBitRate')} value={bitRate} />}
      {video.pixFmt && <InfoRow label={t('info.pixFmt')} value={video.pixFmt} />}
      {video.profile && <InfoRow label={t('info.profile')} value={video.profile} />}
    </div>
  )
}

const AudioTrackBlock: React.FC<{ track: MediaInfoAudio; index: number }> = ({ track, index }) => {
  const channels = formatChannels(track.channels, track.channelLayout)
  const sampleRate = formatSampleRate(track.sampleRate)
  const bitRate = formatBitrate(track.bitRate)
  return (
    <div className="media-info-track">
      <div className="media-info-track-title">{t('info.track', { index: index + 1 })}</div>
      <InfoRow label={t('info.codec')} value={formatCodec(track.codec)} />
      <InfoRow label={t('info.channels')} value={channels} />
      {track.language && <InfoRow label={t('info.language')} value={track.language} />}
      {track.title && <InfoRow label={t('info.trackTitle')} value={track.title} />}
      {sampleRate && <InfoRow label={t('info.sampleRate')} value={sampleRate} />}
      {bitRate && <InfoRow label={t('info.audioBitRate')} value={bitRate} />}
    </div>
  )
}

interface DetailsProps { info: MediaInfo; fileName?: string; fileSize?: number }

export const MediaInfoDetails: React.FC<DetailsProps> = ({ info, fileName, fileSize }) => {
  const duration = info.durationSeconds > 0 ? formatDuration(info.durationSeconds) : ''
  const bitRate = formatBitrate(info.bitRate)
  const size = formatBytes(info.sizeBytes ?? fileSize)
  return (
    <div className="media-info-details">
      <div className="media-info-section">
        <div className="media-info-section-title">{t('info.basic')}</div>
        {fileName && <InfoRow label={t('info.fileName')} value={fileName} />}
        {size && <InfoRow label={t('info.size')} value={size} />}
        <InfoRow label={t('info.container')} value={info.container || info.formatName} />
        {duration && <InfoRow label={t('info.duration')} value={duration} />}
        {bitRate && <InfoRow label={t('info.bitRate')} value={bitRate} />}
        {info.title && <InfoRow label={t('info.titleTag')} value={info.title} />}
        {info.artist && <InfoRow label={t('info.artist')} value={info.artist} />}
        {info.album && <InfoRow label={t('info.album')} value={info.album} />}
      </div>
      {info.video && <VideoSection video={info.video} />}
      {info.audioTracks.length > 0 && (
        <div className="media-info-section">
          <div className="media-info-section-title">{t('info.audio')}</div>
          {info.audioTracks.map((track, index) => <AudioTrackBlock key={`${track.index}-${index}`} track={track} index={index} />)}
        </div>
      )}
      {!!info.subtitleCount && info.subtitleCount > 0 && (
        <div className="media-info-section">
          <div className="media-info-section-title">{t('info.subtitles')}</div>
          <InfoRow label={t('info.subtitleCount')} value={String(info.subtitleCount)} />
        </div>
      )}
    </div>
  )
}

interface DialogProps { infoHash: string; file: TorrentFileInfo; onClose: () => void }

export const MediaInfoDialog: React.FC<DialogProps> = ({ infoHash, file, onClose }) => {
  const [state, setState] = useState<{ status: 'loading' | 'ready' | 'error'; info: MediaInfo | null; error: string }>({ status: 'loading', info: null, error: '' })
  const [reload, setReload] = useState(0)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    let active = true
    setState({ status: 'loading', info: null, error: '' })
    setCopied(false)
    ipc.mediaInfo(infoHash, file.path).then((result) => {
      if (!active) return
      if (result.success && result.data) setState({ status: 'ready', info: result.data, error: '' })
      else setState({ status: 'error', info: null, error: result.error || t('info.error') })
    }).catch(() => {
      if (!active) return
      setState({ status: 'error', info: null, error: t('info.error') })
    })
    return () => { active = false }
  }, [infoHash, file.path, reload])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const copy = async () => {
    if (!state.info) return
    try {
      await navigator.clipboard.writeText(formatMediaInfoText(state.info, file.name))
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    } catch { setCopied(false) }
  }

  return (
    <div className="media-info-overlay" onClick={onClose}>
      <div className="media-info-dialog" role="dialog" aria-modal="true" aria-label={t('info.title')} onClick={(event) => event.stopPropagation()}>
        <div className="media-info-dialog-head">
          <span>{t('info.title')}</span>
          <button type="button" className="media-info-close" onClick={onClose} aria-label={t('info.close')}>×</button>
        </div>
        {state.status === 'loading' && <div className="media-info-state"><div className="loading-spinner" /><span>{t('info.loading')}</span></div>}
        {state.status === 'error' && (
          <div className="media-info-state media-info-error">
            <span>{state.error || t('info.error')}</span>
            <button type="button" className="detail-action" onClick={() => setReload((value) => value + 1)}>{t('info.retry')}</button>
          </div>
        )}
        {state.status === 'ready' && state.info && (
          <>
            <div className="media-info-body"><MediaInfoDetails info={state.info} fileName={file.name} fileSize={file.size} /></div>
            <div className="media-info-actions">
              <button type="button" className="detail-action" onClick={() => void copy()}>{copied ? t('info.copied') : t('info.copy')}</button>
              <button type="button" className="detail-action" onClick={onClose}>{t('info.close')}</button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
