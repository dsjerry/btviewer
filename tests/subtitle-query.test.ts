import { describe, expect, it } from 'vitest'
import { cleanSubtitleQuery } from '../src/services/subtitle-query'

const title = (name: string) => cleanSubtitleQuery(name).title

describe('cleanSubtitleQuery', () => {
  it('电影：去掉压制组、编码、音轨与分辨率，保留片名和年份', () => {
    const cases: Array<[string, string]> = [
      ['Interstellar.2014.1080p.BluRay.x264-GROUP.mkv', 'Interstellar 2014'],
      ['The.Matrix.1999.2160p.UHD.BluRay.REMUX.HDR.HEVC.Atmos-FGT.mkv', 'The Matrix 1999'],
      ['Oppenheimer (2023) [1080p] [WEBRip] [5.1] [YTS.MX].mp4', 'Oppenheimer 2023'],
      ['Spider-Man.Across.the.Spider-Verse.2023.1080p.WEB-DL.DDP5.1.Atmos.H.264-FLUX.mkv', 'Spider-Man Across the Spider-Verse 2023'],
      ['Dune.Part.Two.2024.2160p.WEB-DL.DDP5.1.Atmos.DV.HDR.H.265-FLUX.mkv', 'Dune Part Two 2024'],
      ['The.Batman.2022.1080p.BluRay.x264.DTS-HD.MA.5.1-GROUP.mkv', 'The Batman 2022'],
      ['The.Grand.Budapest.Hotel.2014.1080p.BluRay.x264.DTS-HD.MA.5.1-GROUP.mkv', 'The Grand Budapest Hotel 2014'],
      ['Blade.Runner.2049.2017.2160p.UHD.BluRay.x265.10bit.HDR.DTS-HD.MA.5.1-SWTYBLZ.mkv', 'Blade Runner 2049 2017'],
      ['1917.2019.1080p.BluRay.x264.DTS-HD.MA.5.1-GROUP.mkv', '1917 2019'],
      ['Barbie.2023.1080p.WEBRip.x264.AAC5.1-YTS.MX.mkv', 'Barbie 2023'],
      ['Movie.2020.1080p.BluRay.10bit.x265.DDP5.1.Atmos-GROUP.mkv', 'Movie 2020'],
      ['Spider-Man.No.Way.Home.2021.2160p.WEB-DL.DDP5.1.Atmos.HDR.HEVC-GROUP.mkv', 'Spider-Man No Way Home 2021'],
      ['The.Lord.of.the.Rings.The.Fellowship.of.the.Ring.2001.Extended.2160p.UHD.BluRay.REMUX.HDR.HEVC.DTS-HD.MA.5.1-GROUP.mkv', 'The Lord of the Rings The Fellowship of the Ring 2001'],
      ['Everything.Everywhere.All.at.Once.2022.1080p.BluRay.x264.DTS-HD.MA.5.1-GROUP.mkv', 'Everything Everywhere All at Once 2022'],
      ['[YTS.MX] Movie Name (2019) [1080p]', 'Movie Name 2019'],
      ['Some.Movie.2023.1080p.WEB-DL.DDP5.1.Atmos.H.264-GROUP', 'Some Movie 2023'],
      ['Movie.Name.2022.2160p.WEB-DL.H.265.DDP5.1.Atmos-GROUP', 'Movie Name 2022']
    ]
    for (const [input, expected] of cases) expect(title(input), input).toBe(expected)
  })

  it('中文片名与年份保留', () => {
    expect(title('流浪地球2.2023.2160p.WEB-DL.H265.DDP5.1-GROUP.mkv')).toBe('流浪地球2 2023')
    expect(title('让子弹飞.2010.1080p.BluRay.x264.DTS-HD.MA.5.1-GROUP.mkv')).toBe('让子弹飞 2010')
  })

  it('剧集：切掉季集标记，单独返回 SxxExx', () => {
    const cases: Array<[string, string, string]> = [
      ['The.Last.of.Us.S01E03.1080p.WEB-DL.DDP5.1.H.264-GROUP.mkv', 'The Last of Us', 'S01E03'],
      ['Show.Name.S02E01.2160p.WEB-DL.DDP5.1.H.265-GROUP.mkv', 'Show Name', 'S02E01'],
      ['Show.Name.1x02.720p.HDTV.x264.mkv', 'Show Name', 'S01E02'],
      ['The.Boys.S03E08.1080p.AMZN.WEB-DL.DDP5.1.H.264-NTb.mkv', 'The Boys', 'S03E08'],
      ['Loki.S02E06.2160p.DSNP.WEB-DL.DDP5.1.Atmos.HDR.HEVC-GROUP.mkv', 'Loki', 'S02E06'],
      ['某剧 第2季第15集 1080p.WEB-DL.mkv', '某剧', 'S02E15'],
      ['某剧 第08话.mp4', '某剧', 'S01E08'],
      ['Show.EP05.1080p.HDTV.x264.mkv', 'Show', 'S01E05']
    ]
    for (const [input, expectedTitle, expectedEpisode] of cases) {
      expect(cleanSubtitleQuery(input), input).toEqual({ title: expectedTitle, episode: expectedEpisode })
    }
  })

  it('没有季集信息时不返回 episode', () => {
    expect(cleanSubtitleQuery('Concert.Live.2004.1080p.BluRay.x264-GROUP.mkv')).toEqual({ title: 'Concert Live 2004' })
    expect(cleanSubtitleQuery('Big_Buck_Bunny.2008.1080p.mkv')).toEqual({ title: 'Big Buck Bunny 2008' })
  })

  it('搜索词截断到 60 字符且不残留分隔符', () => {
    const long = `${'A'.repeat(80)}.2020.1080p.BluRay.x264-GROUP.mkv`
    const result = title(long)
    expect(result.length).toBeLessThanOrEqual(60)
    expect(result.endsWith('.')).toBe(false)
    expect(result.endsWith('-')).toBe(false)
  })

  it('极端命名（整串都是组名）回退到去扩展名原文', () => {
    expect(title('[YTS.MX]')).toBe('YTS MX')
  })
})
