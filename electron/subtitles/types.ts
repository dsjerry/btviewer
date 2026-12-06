// 字幕 provider 的公共接口与错误类型（主进程侧）。
// SubtitleCandidate / SubtitleQuery 的单一来源在 src/types（渲染层也要用），这里只转出。
import type { SubtitleCandidate, SubtitleQuery } from '../../src/types'
import type { SubtitleErrorCode } from '../../src/services/subtitle-errors'

export interface SubtitleDownloadFile {
  text: string
  ext: 'srt' | 'vtt'
  // 临时下载地址；用于缓存文件命名（不直接落盘为链接）
  sourceUrl: string
  // OpenSubtitles 返回的剩余下载额度
  remaining?: number
}

export interface SubtitleProvider {
  id: 'opensubtitles'
  label: string
  // 没配 API key 就是 false
  enabled(): boolean
  search(query: SubtitleQuery): Promise<SubtitleCandidate[]>
  download(candidateId: string): Promise<SubtitleDownloadFile>
}

// 只携带稳定错误码；面向用户的文案由渲染层按语言翻译
export class SubtitleError extends Error {
  readonly code: SubtitleErrorCode

  constructor(code: SubtitleErrorCode) {
    super(code)
    this.name = 'SubtitleError'
    this.code = code
  }
}

export type { SubtitleCandidate, SubtitleQuery }
