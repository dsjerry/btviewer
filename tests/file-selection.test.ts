import { describe, expect, it } from 'vitest'
import { companionSubtitleIndexes, isStrictSubset, mergePlaybackSelection, mergeSelectFileIndexes, parseSelectFileOption } from '../electron/engine/file-selection'

// 「播放单个文件」时顺手选中同名字幕，避免边下边播时字幕迟迟不出现

const files = [
  { index: '1', path: '/dl/task/movie.mkv', type: 'video' },
  { index: '2', path: '/dl/task/movie.zh.srt', type: 'subtitle' },
  { index: '3', path: '/dl/task/movie.en.srt', type: 'subtitle' },
  { index: '4', path: '/dl/task/other.srt', type: 'subtitle' },
  { index: '5', path: '/dl/task/sub/movie.zh.srt', type: 'subtitle' },
  { index: '6', path: '/dl/task/bonus.mkv', type: 'video' }
]

describe('companionSubtitleIndexes', () => {
  it('选中同目录、同前缀的字幕', () => {
    expect(companionSubtitleIndexes(files, '/dl/task/movie.mkv')).toEqual(['2', '3'])
  })

  it('不跨目录、不误选无关字幕', () => {
    const indexes = companionSubtitleIndexes(files, '/dl/task/movie.mkv')
    expect(indexes).not.toContain('4') // other.srt
    expect(indexes).not.toContain('5') // 子目录
  })

  it('前缀匹配要求分隔符：movie 不会匹配 movie2.srt', () => {
    const list = [...files, { index: '7', path: '/dl/task/movie2.srt', type: 'subtitle' }]
    expect(companionSubtitleIndexes(list, '/dl/task/movie.mkv')).not.toContain('7')
  })

  it('播放文件不存在时返回空', () => {
    expect(companionSubtitleIndexes(files, '/dl/task/missing.mkv')).toEqual([])
    expect(companionSubtitleIndexes(files, '')).toEqual([])
  })
})

describe('mergeSelectFileIndexes', () => {
  it('合并并去重', () => {
    expect(mergeSelectFileIndexes(['1', '2'], ['2', '3'])).toBe('1,2,3')
  })
  it('没有额外项时保持原顺序', () => {
    expect(mergeSelectFileIndexes(['3', '1'])).toBe('3,1')
  })
})

describe('mergePlaybackSelection（播放不收缩已有勾选）', () => {
  const list = [
    { index: '1', selected: 'true' },
    { index: '2', selected: 'false' },
    { index: '3', selected: 'false' },
    { index: '4', selected: 'true' }
  ]

  it('已有选择 + 播放文件 + 字幕取并集，保留其它已勾选文件', () => {
    expect(mergePlaybackSelection(list, ['2'], ['3'])).toBe('1,4,2,3')
  })

  it('幂等：重复并入同一文件不会重复', () => {
    const first = mergePlaybackSelection(list, ['2'], ['3'])
    const after = list.map((file) => ({ ...file, selected: first.split(',').includes(file.index) ? 'true' : 'false' }))
    expect(new Set(mergePlaybackSelection(after, ['2'], ['3']).split(','))).toEqual(new Set(first.split(',')))
  })

  it('播放已选中的文件时无需改动选择', () => {
    const selected = [{ index: '1', selected: 'true' }, { index: '2', selected: 'false' }]
    expect(mergePlaybackSelection(selected, ['1'], [])).toBe('1')
  })

  it('当前全选（默认）时保持全选', () => {
    const all = [{ index: '1', selected: 'true' }, { index: '2', selected: 'true' }]
    expect(mergePlaybackSelection(all, ['2'], ['1'])).toBe('1,2')
  })

  it('空文件列表退化为播放文件并集', () => {
    expect(mergePlaybackSelection([], ['2'], ['3'])).toBe('2,3')
  })
})

describe('parseSelectFileOption / isStrictSubset', () => {
  it('解析逗号分隔的序号并去重', () => {
    expect(parseSelectFileOption('1, 3,1')).toEqual(['1', '3'])
    expect(parseSelectFileOption('')).toEqual([])
    expect(parseSelectFileOption(undefined)).toEqual([])
  })
  it('判断是否为全部文件的真子集', () => {
    expect(isStrictSubset('1,2', ['1', '2', '3'])).toBe(true)
    expect(isStrictSubset('1,2,3', ['1', '2', '3'])).toBe(false)
    expect(isStrictSubset('', ['1', '2'])).toBe(false)
    expect(isStrictSubset('1,9', ['1', '2'])).toBe(false)
  })
})
