import { describe, expect, it } from 'vitest'
import { redownloadFailureStatus, redownloadTransitionStatus } from '../electron/engine/redownload'

describe('redownloadTransitionStatus', () => {
  it('resets the task in place to a connecting transition state keyed by gid', () => {
    const status = redownloadTransitionStatus('abc123', '/downloads')
    expect(status).toEqual({ gid: 'abc123', status: 'connecting', totalLength: '0', completedLength: '0', downloadSpeed: '0', uploadSpeed: '0', connections: '0', dir: '/downloads', files: [] })
  })
  it('keeps files empty so the detail page shows the redownloading hint instead of stale files', () => {
    expect(redownloadTransitionStatus('k', 'd').files).toEqual([])
  })
})

describe('redownloadFailureStatus', () => {
  const prev = {
    gid: 'abc123',
    status: 'complete',
    totalLength: '100',
    completedLength: '100',
    downloadSpeed: '0',
    uploadSpeed: '20',
    connections: '0',
    dir: '/downloads',
    files: [{ index: '1', path: '/downloads/a.mp4', length: '100', completedLength: '100', selected: 'true' }]
  }

  it('restores the previous files/progress and attaches the error message', () => {
    const failed = redownloadFailureStatus(prev, 'yt-dlp 退出码 1')
    expect(failed.status).toBe('error')
    expect(failed.errorMessage).toBe('yt-dlp 退出码 1')
    expect(failed.files).toEqual(prev.files)
    expect(failed.totalLength).toBe('100')
    expect(failed.completedLength).toBe('100')
    expect(failed.downloadSpeed).toBe('0')
    expect(failed.uploadSpeed).toBe('0')
  })
  it('does not mutate the snapshot it restores from', () => {
    redownloadFailureStatus(prev, 'boom')
    expect(prev.status).toBe('complete')
    expect(prev.uploadSpeed).toBe('20')
  })
})
