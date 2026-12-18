import { describe, expect, it } from 'vitest'
import { isPieceDownloaded, isRangeDownloaded, pieceIndexesForRange, pieceLengthFromBitfield, probeRanges, readyRangeWindow } from '../electron/engine/piece-availability'

// 稀疏文件陷阱：aria2 下到任一分片，文件就以完整长度出现，statSync 不能代表「数据可用」

describe('pieceLengthFromBitfield', () => {
  it('按位数反推分片长度', () => {
    // 1512 位 = 378 个十六进制字符；79,003,6141 字节 → 每片约 52 万字节约 1MB? 实际按 ceil 计算
    expect(pieceLengthFromBitfield('ff'.repeat(8), 16 * 4 * 4)).toBe(4)
    expect(pieceLengthFromBitfield('', 100)).toBe(0)
    expect(pieceLengthFromBitfield('ff', 0)).toBe(0)
  })

  it('bitfield 补齐到字节导致的误差会被吸附回 2 的幂（1001 片 → 1008 位）', () => {
    const pieceLength = 262144 // 256KB
    const totalLength = 1001 * pieceLength
    const bytes = Math.ceil(1001 / 8) // 126 字节 = 252 个十六进制字符 = 1008 位
    const bitfield = 'f'.repeat(bytes * 2)
    expect(bitfield.length * 4).toBe(1008)
    expect(pieceLengthFromBitfield(bitfield, totalLength)).toBe(pieceLength)
  })
})

describe('isPieceDownloaded', () => {
  // '8001' 两个字节：0x80 = 1000_0000 → 分片 0；0x01 = 0000_0001 → 分片 15
  const bitfield = '8001'

  it('按位读取（高位对应较小索引）', () => {
    expect(isPieceDownloaded(bitfield, 0)).toBe(true)
    expect(isPieceDownloaded(bitfield, 1)).toBe(false)
    expect(isPieceDownloaded(bitfield, 7)).toBe(false)
    expect(isPieceDownloaded(bitfield, 8)).toBe(false)
    expect(isPieceDownloaded(bitfield, 15)).toBe(true)
  })

  it('0xff 全部为 1', () => {
    for (let i = 0; i < 8; i++) expect(isPieceDownloaded('ff', i)).toBe(true)
  })

  it('越界或空值返回 false', () => {
    expect(isPieceDownloaded('', 0)).toBe(false)
    expect(isPieceDownloaded('ff', -1)).toBe(false)
    expect(isPieceDownloaded('ff', 999)).toBe(false)
  })
})

describe('pieceIndexesForRange', () => {
  const base = { pieceLength: 100, fileOffset: 0, fileLength: 1000 }

  it('小范围只涉及一个分片', () => {
    expect(pieceIndexesForRange({ ...base, rangeStart: 0, rangeEnd: 0 })).toEqual([0])
    expect(pieceIndexesForRange({ ...base, rangeStart: 150, rangeEnd: 180 })).toEqual([1])
  })

  it('跨分片的范围覆盖所有涉及的分片', () => {
    expect(pieceIndexesForRange({ ...base, rangeStart: 90, rangeEnd: 210 })).toEqual([0, 1, 2])
  })

  it('文件在任务中的偏移会被计入', () => {
    expect(pieceIndexesForRange({ ...base, fileOffset: 250, rangeStart: 0, rangeEnd: 10 })).toEqual([2])
  })

  it('空范围返回空数组', () => {
    expect(pieceIndexesForRange({ ...base, rangeStart: 50, rangeEnd: 49 })).toEqual([])
  })

  it('不再静默截断在 512 片：整文件范围会返回全部覆盖分片', () => {
    const indexes = pieceIndexesForRange({ pieceLength: 100, fileOffset: 0, fileLength: 100000, rangeStart: 0, rangeEnd: 99999 })
    expect(indexes).toHaveLength(1000)
    expect(indexes[indexes.length - 1]).toBe(999)
  })
})

describe('readyRangeWindow', () => {
  const base = { pieceLength: 100, fileOffset: 0, fileLength: 1000 }

  it('起点分片未下载 → 未就绪', () => {
    expect(readyRangeWindow('4000', { ...base, rangeStart: 0, rangeEnd: 10 }, 200).ready).toBe(false)
  })

  it('只放行从起点起连续已下载的字节段，并标记被截断', () => {
    // 分片 0、1 已下载（0xc0），2、3 未下载
    const result = readyRangeWindow('c000', { ...base, rangeStart: 0, rangeEnd: 399 }, 400)
    expect(result).toEqual({ ready: true, end: 199, truncated: true })
  })

  it('中间缺片时只服务到缺失片之前', () => {
    // 分片 0 与 2 已下载（0xa0），分片 1 缺失
    const result = readyRangeWindow('a000', { ...base, rangeStart: 0, rangeEnd: 299 }, 400)
    expect(result).toEqual({ ready: true, end: 99, truncated: true })
  })

  it('窗口内分片全部就绪且覆盖请求范围时不被截断', () => {
    const result = readyRangeWindow('c000', { ...base, rangeStart: 0, rangeEnd: 150 }, 200)
    expect(result).toEqual({ ready: true, end: 150, truncated: false })
  })

  it('窗口大小限制单次检查范围', () => {
    const allReady = 'ff'.repeat(16)
    const result = readyRangeWindow(allReady, { pieceLength: 100, fileOffset: 0, fileLength: 100000, rangeStart: 0, rangeEnd: 99999 }, 1000)
    expect(result.ready).toBe(true)
    expect(result.end).toBe(999)
    expect(result.truncated).toBe(true)
  })
})

describe('isRangeDownloaded', () => {
  const info = { pieceLength: 4, fileOffset: 0, fileLength: 32, rangeStart: 0, rangeEnd: 3 }

  it('没有 bitfield 时放行（无法判断不误伤）', () => {
    expect(isRangeDownloaded(undefined, info)).toBe(true)
    expect(isRangeDownloaded('', info)).toBe(true)
  })

  it('分片已下载时放行', () => {
    // 分片 0 = 位 0 → 0x80...
    expect(isRangeDownloaded('f0000000', info)).toBe(true)
  })

  it('分片未下载时判定为未就绪', () => {
    expect(isRangeDownloaded('00000000', info)).toBe(false)
    expect(isRangeDownloaded('10000000', info)).toBe(false)
  })
})

describe('probeRanges', () => {
  it('小文件只查头部', () => {
    expect(probeRanges(1024)).toEqual([{ start: 0, end: 1023 }])
  })

  it('大文件同时查头部与尾部（moov 常在尾部）', () => {
    const ranges = probeRanges(100 * 1024 * 1024)
    expect(ranges).toHaveLength(2)
    expect(ranges[0].start).toBe(0)
    expect(ranges[1].end).toBe(100 * 1024 * 1024 - 1)
  })

  it('无效长度返回空', () => {
    expect(probeRanges(0)).toEqual([])
    expect(probeRanges(Number.NaN)).toEqual([])
  })

  it('尾部区间大小可传入（自适应预算）', () => {
    const size = 100 * 1024 * 1024
    const ranges = probeRanges(size, 16 * 1024 * 1024)
    expect(ranges[1]).toEqual({ start: size - 16 * 1024 * 1024, end: size - 1 })
  })

  it('大文件默认尾部预算随体积放大（4GB → 8MB）', () => {
    const size = 4 * 1024 * 1024 * 1024
    const ranges = probeRanges(size)
    expect(ranges[1].start).toBe(size - 8 * 1024 * 1024)
  })
})
