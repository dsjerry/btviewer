// 判断「请求的字节区间是否真的已经从 BT 下载到本地」。
// 背景：aria2 用 --file-allocation=none 时不预分配，任一分片下载完成文件就已存在且长度等于完整大小，
// 所以 statSync 成功 ≠ 数据可用。播放器探测 `bytes=0-0` 会因为文件存在而拿到 206，误判为「已就绪」，
// 真正读取时 moov 还在尾部没下到，Chromium 就报 MEDIA_ERR_SRC_NOT_SUPPORTED。
// 这里用 aria2 的 bitfield（每个 bit 对应一个分片）做精确判断。
import { PRIORITIZE_TAIL, tailPriorityBytes } from './stream-priority'

// 从 bitfield 位数与总长度反推分片长度：bitfield 的高位对齐，末尾若干位是填充，
// pieceLength = ceil(totalLength / pieceCount)（aria2 保证最后一片可能更短）。
// 注意 bitfield 位数会被补齐到 8 的倍数（例如 1001 片 → 1008 位），直接用 bits 反推会偏小约 0.7%，
// 误差随片号累积到文件尾部最多差出 7 片。BEP 3 规定 BT 分片长度必为 2 的幂，因此把推导值吸附到
// 最近的 2 的幂；吸附后用「反推片数应落在 [bits-7, bits]」校验，非标准种子仍退回原始推导值。
export function pieceLengthFromBitfield(bitfield: string, totalLength: number): number {
  const bits = (bitfield || '').length * 4
  if (bits <= 0 || !Number.isFinite(totalLength) || totalLength <= 0) return 0
  const raw = Math.ceil(totalLength / bits)
  if (raw <= 0) return 0
  const snapped = 2 ** Math.round(Math.log2(raw))
  if (Number.isFinite(snapped) && snapped >= 1) {
    const impliedPieces = Math.ceil(totalLength / snapped)
    // 尾部填充最多 7 位（补齐到字节）；吸附后片数必须仍落在这个范围内
    if (impliedPieces <= bits && impliedPieces > bits - 8) return snapped
  }
  return raw
}

// aria2 的 bitfield 是十六进制字符串，高位在前；每 2 个十六进制字符 = 1 字节
export function isPieceDownloaded(bitfield: string, index: number): boolean {
  if (!bitfield || index < 0) return false
  // 分片 i 位于第 floor(i/8) 个字节、该字节内的第 (i%8) 位（高位在前）；
  // 十六进制每 2 个字符是一个字节
  const byteIndex = Math.floor(index / 8)
  const charIndex = byteIndex * 2
  if (charIndex + 1 >= bitfield.length) return false
  const byte = parseInt(bitfield.slice(charIndex, charIndex + 2), 16)
  if (!Number.isFinite(byte)) return false
  return ((byte >> (7 - (index % 8))) & 1) === 1
}

// 已下载分片数（用于诊断与进度展示）
export function countPieces(bitfield: string): number {
  let count = 0
  for (let i = 0; i < bitfield.length; i += 2) {
    const byte = parseInt(bitfield.slice(i, i + 2), 16)
    if (!Number.isFinite(byte)) continue
    for (let bit = 0; bit < 8; bit++) if ((byte >> bit) & 1) count++
  }
  return count
}

export interface PieceIndexInfo {
  // 分片长度（由 bitfield 位数与总长度反推，见 pieceLengthFromBitfield）
  pieceLength: number
  // 该文件在种子中的起始偏移（前面所有文件的长度之和）
  fileOffset: number
  // 文件长度
  fileLength: number
  // 需要检查的字节区间（相对文件起始）
  rangeStart: number
  rangeEnd: number
}

// 把文件的字节区间换算成「需要检查的分片索引」；分片可能跨文件边界，所以按整段覆盖计算。
// 不再做固定数量的静默截断：探测区间很小，整文件请求由调用方按 readyRangeWindow 的窗口语义处理。
export function pieceIndexesForRange(info: PieceIndexInfo): number[] {
  const { pieceLength, fileOffset, fileLength, rangeStart, rangeEnd } = info
  if (!Number.isFinite(pieceLength) || pieceLength <= 0) return []
  const limit = Math.max(0, Math.min(fileLength, rangeEnd + 1))
  if (limit <= rangeStart) return []
  const absoluteStart = fileOffset + Math.max(0, rangeStart)
  const absoluteEnd = fileOffset + limit - 1
  const first = Math.floor(absoluteStart / pieceLength)
  const last = Math.floor(absoluteEnd / pieceLength)
  const indexes: number[] = []
  for (let index = first; index <= last; index++) indexes.push(index)
  return indexes
}

// 区间是否已完整覆盖（所有涉及分片都已下载）；缺少 bitfield 时返回 true（无法判断就放行，避免误伤）
export function isRangeDownloaded(bitfield: string | undefined, info: PieceIndexInfo): boolean {
  if (!bitfield) return true
  const indexes = pieceIndexesForRange(info)
  if (!indexes.length) return true
  return indexes.every((index) => isPieceDownloaded(bitfield, index))
}

// 一次请求最多核对的字节窗口：整文件/开放式 Range（Chromium 常发 bytes=0-）不能因为前 512 片
// 就绪就放行全部，也不能检查上万分片；只放行从请求起点开始、连续已下载且不超过该窗口的字节段，
// 调用方据此回一个更短的 206 Content-Range，播放器会继续请求下一段（Chromium 支持分片式 206）。
export const RANGE_CHECK_WINDOW_BYTES = 16 * 1024 * 1024

export interface ReadyRangeWindow {
  ready: boolean
  // 从 rangeStart 起连续已下载的字节末端（相对文件起始，<= rangeEnd）；未就绪时为 rangeStart - 1
  end: number
  // 是否被窗口/未下载分片截断（调用方应回更短的 206）
  truncated: boolean
}

export function readyRangeWindow(
  bitfield: string,
  info: PieceIndexInfo,
  windowBytes: number = RANGE_CHECK_WINDOW_BYTES
): ReadyRangeWindow {
  const { pieceLength, fileOffset, fileLength, rangeStart, rangeEnd } = info
  if (!Number.isFinite(pieceLength) || pieceLength <= 0) return { ready: false, end: rangeStart - 1, truncated: false }
  const start = Math.max(0, Math.min(fileLength - 1, rangeStart))
  const requestedEnd = Math.min(fileLength - 1, rangeEnd)
  if (requestedEnd < start) return { ready: true, end: start - 1, truncated: false }
  const window = Number.isFinite(windowBytes) && windowBytes > 0 ? windowBytes : RANGE_CHECK_WINDOW_BYTES
  const limit = Math.min(requestedEnd, start + Math.floor(window) - 1)
  const first = Math.floor((fileOffset + start) / pieceLength)
  const last = Math.floor((fileOffset + limit) / pieceLength)
  let lastReady = first - 1
  for (let index = first; index <= last; index++) {
    if (!isPieceDownloaded(bitfield, index)) break
    lastReady = index
  }
  if (lastReady < first) return { ready: false, end: start - 1, truncated: false }
  // 窗口内全就绪 → 服务到窗口末端；中途缺片 → 服务到上一片末尾
  const pieceEnd = Math.min(limit, (lastReady + 1) * pieceLength - fileOffset - 1)
  const end = lastReady === last ? limit : Math.max(start, pieceEnd)
  return { ready: end >= start, end, truncated: end < requestedEnd }
}

// 探测用的「头」区间：读 1 字节的探测无法保证 moov 存在，因此额外把文件头尾各一段纳入检查。
// 返回需要等待的区间（用于日志/提示），空数组表示可以放行。
export const PROBE_HEAD_BYTES = 1024 * 1024
export const PROBE_TAIL_BYTES = PRIORITIZE_TAIL

export function probeRanges(fileLength: number, tailBytes: number = tailPriorityBytes(fileLength)): Array<{ start: number; end: number }> {
  if (!Number.isFinite(fileLength) || fileLength <= 0) return []
  const tail = Number.isFinite(tailBytes) && tailBytes > 0 ? tailBytes : PROBE_TAIL_BYTES
  const head = { start: 0, end: Math.min(fileLength, PROBE_HEAD_BYTES) - 1 }
  if (fileLength <= PROBE_HEAD_BYTES + tail) return [head]
  return [head, { start: Math.max(0, fileLength - tail), end: fileLength - 1 }]
}
