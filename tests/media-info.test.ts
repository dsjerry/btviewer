import { describe, expect, it } from 'vitest'
import { containerLabel, mediaInfoFromFfmpegText, parseFrameRate, parseMediaInfoJson } from '../electron/stream/media-info'
import { audioTrackSummary, formatBitrate, formatBytes, formatChannels, formatCodec, formatDuration, formatFps, formatMediaInfoText, formatResolution, formatSampleRate, videoSummary } from '../src/services/media-info'

const probe = (streams: unknown[], format: Record<string, unknown> = {}) => JSON.stringify({ streams, format })

describe('parseMediaInfoJson（ffprobe JSON 完整解析）', () => {
  it('视频 + 单音轨：分辨率/帧率/码率/像素格式/profile/容器/总码率/大小/时长', () => {
    const json = probe(
      [
        { index: 0, codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, avg_frame_rate: '24000/1001', r_frame_rate: '24000/1001', bit_rate: '4500000', pix_fmt: 'yuv420p', profile: 'High' },
        { index: 1, codec_type: 'audio', codec_name: 'aac', channels: 2, channel_layout: 'stereo', sample_rate: '48000', bit_rate: '192000', tags: { language: 'jpn', title: '日语' } }
      ],
      { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '5025.67', bit_rate: '4800000', size: '3015420000', tags: { title: '测试影片', artist: '某人', album: '合集' } }
    )
    const info = parseMediaInfoJson(json)
    expect(info).not.toBeNull()
    expect(info!.container).toBe('MP4')
    expect(info!.formatName).toBe('mov,mp4,m4a,3gp,3g2,mj2')
    expect(info!.durationSeconds).toBeCloseTo(5025.67, 2)
    expect(info!.bitRate).toBe(4800000)
    expect(info!.sizeBytes).toBe(3015420000)
    expect(info!.title).toBe('测试影片')
    expect(info!.artist).toBe('某人')
    expect(info!.album).toBe('合集')
    expect(info!.video).toEqual({ codec: 'h264', width: 1920, height: 1080, fps: 23.98, bitRate: 4500000, pixFmt: 'yuv420p', profile: 'High' })
    expect(info!.audioTracks).toEqual([
      { index: 1, codec: 'aac', channels: 2, channelLayout: 'stereo', sampleRate: 48000, bitRate: 192000, language: 'jpn', title: '日语' }
    ])
    expect(info!.subtitleCount).toBeUndefined()
  })

  it('视频 + 多音轨：语言/标题/声道/码率与字幕轨数量', () => {
    const json = probe(
      [
        { index: 0, codec_type: 'video', codec_name: 'hevc', width: 3840, height: 2160, r_frame_rate: '25/1' },
        { index: 1, codec_type: 'audio', codec_name: 'ac3', channels: 6, channel_layout: '5.1(side)', sample_rate: '48000', bit_rate: '448000', tags: { language: 'chi', title: '国语 5.1' } },
        { index: 2, codec_type: 'audio', codec_name: 'eac3', channels: 8, channel_layout: '7.1', sample_rate: '48000', bit_rate: '640000', tags: { language: 'eng' } },
        { index: 3, codec_type: 'subtitle', codec_name: 'subrip', tags: { language: 'chi' } },
        { index: 4, codec_type: 'subtitle', codec_name: 'ass', tags: { language: 'eng' } }
      ],
      { format_name: 'matroska,webm', duration: '3600' }
    )
    const info = parseMediaInfoJson(json)!
    expect(info.container).toBe('MKV')
    expect(info.video).toMatchObject({ codec: 'hevc', width: 3840, height: 2160, fps: 25 })
    expect(info.audioTracks).toHaveLength(2)
    expect(info.audioTracks[0]).toMatchObject({ index: 1, codec: 'ac3', channels: 6, channelLayout: '5.1(side)', language: 'chi', title: '国语 5.1', bitRate: 448000 })
    expect(info.audioTracks[1]).toMatchObject({ index: 2, codec: 'eac3', channels: 8, channelLayout: '7.1', language: 'eng' })
    expect(info.audioTracks[1].title).toBeUndefined()
    expect(info.subtitleCount).toBe(2)
  })

  it('纯音频文件：没有 video，保留音轨与格式标签', () => {
    const json = probe(
      [{ index: 0, codec_type: 'audio', codec_name: 'flac', channels: 2, channel_layout: 'stereo', sample_rate: '44100', bit_rate: '1411200', tags: { title: '曲目', artist: '歌手' } }],
      { format_name: 'flac', duration: '245.3', bit_rate: '1411200', tags: { title: '专辑标题', artist: '歌手', album: '专辑' } }
    )
    const info = parseMediaInfoJson(json)!
    expect(info.video).toBeUndefined()
    expect(info.audioTracks).toHaveLength(1)
    expect(info.audioTracks[0].codec).toBe('flac')
    expect(info.container).toBe('FLAC')
    expect(info.title).toBe('专辑标题')
    expect(info.artist).toBe('歌手')
    expect(info.album).toBe('专辑')
  })

  it('unsupported / 缺失字段容错：N/A 不产生 NaN，缺字段为 undefined', () => {
    const json = probe(
      [
        { codec_type: 'video', codec_name: 'unknown_codec', avg_frame_rate: '0/0', r_frame_rate: 'N/A', bit_rate: 'N/A', width: 'N/A', height: 'N/A' },
        { codec_type: 'audio', codec_name: 'opus', channels: 'N/A', sample_rate: 'N/A', bit_rate: 'N/A' }
      ],
      { format_name: 'matroska', duration: 'N/A', bit_rate: 'N/A', size: 'N/A' }
    )
    const info = parseMediaInfoJson(json)!
    expect(info.durationSeconds).toBe(0)
    expect(info.bitRate).toBeUndefined()
    expect(info.sizeBytes).toBeUndefined()
    expect(info.video).toEqual({ codec: 'unknown_codec', width: 0, height: 0 })
    expect(info.video?.fps).toBeUndefined()
    expect(info.video?.bitRate).toBeUndefined()
    expect(info.audioTracks).toEqual([{ index: 0, codec: 'opus', channels: 0 }])
    expect(Number.isNaN(info.durationSeconds)).toBe(false)
    expect(JSON.stringify(info)).not.toContain('null')
  })

  it('内嵌封面（attached_pic / 图片编码）不算主视频流', () => {
    const json = probe(
      [
        { index: 0, codec_type: 'video', codec_name: 'mjpeg', disposition: { attached_pic: 1 }, width: 600, height: 600 },
        { index: 1, codec_type: 'video', codec_name: 'png' },
        { index: 2, codec_type: 'video', codec_name: 'h264', width: 1280, height: 720 },
        { index: 3, codec_type: 'audio', codec_name: 'aac', channels: 2 }
      ],
      { format_name: 'mov,mp4,m4a,3gp,3g2,mj2' }
    )
    const info = parseMediaInfoJson(json)!
    expect(info.video).toMatchObject({ codec: 'h264', width: 1280, height: 720 })
  })

  it('非法 JSON / 空输入 / 非对象返回 null', () => {
    expect(parseMediaInfoJson('')).toBeNull()
    expect(parseMediaInfoJson('not json')).toBeNull()
    expect(parseMediaInfoJson('{"streams": "oops"}')).toBeNull()
    expect(parseMediaInfoJson('null')).toBeNull()
    expect(parseMediaInfoJson('[]')).toBeNull()
    expect(parseMediaInfoJson('{}')).toBeNull()
  })

  it('缺省 index 时按音轨顺序补位', () => {
    const json = probe([{ codec_type: 'audio', codec_name: 'aac' }, { codec_type: 'audio', codec_name: 'mp3' }])
    expect(parseMediaInfoJson(json)!.audioTracks.map((track) => track.index)).toEqual([0, 1])
  })
})

describe('parseFrameRate / containerLabel', () => {
  it('30000/1001 换算为 29.97，并保留 2 位小数', () => {
    expect(parseFrameRate('30000/1001')).toBe(29.97)
    expect(parseFrameRate('24000/1001')).toBe(23.98)
    expect(parseFrameRate('25/1')).toBe(25)
    expect(parseFrameRate('60')).toBe(60)
    expect(parseFrameRate('0/0')).toBeUndefined()
    expect(parseFrameRate('N/A')).toBeUndefined()
    expect(parseFrameRate('abc')).toBeUndefined()
  })

  it('容器名映射覆盖复合 format_name', () => {
    expect(containerLabel('mov,mp4,m4a,3gp,3g2,mj2')).toBe('MP4')
    expect(containerLabel('matroska,webm')).toBe('MKV')
    expect(containerLabel('webm')).toBe('WebM')
    expect(containerLabel('matroska')).toBe('MKV')
    expect(containerLabel('mov')).toBe('MOV')
    expect(containerLabel('avi')).toBe('AVI')
    expect(containerLabel('mp3')).toBe('MP3')
    expect(containerLabel('mpegts')).toBe('MPEG-TS')
    expect(containerLabel('')).toBeUndefined()
    expect(containerLabel('weird_format')).toBe('WEIRD_FORMAT')
  })
})

describe('mediaInfoFromFfmpegText（无 ffprobe 时的文本兜底）', () => {
  it('解析容器、时长、分辨率、帧率与音轨', () => {
    const text = [
      "Input #0, matroska,webm, from 'movie.mkv':",
      '  Duration: 00:01:30.50, start: 0.000000, bitrate: 1200 kb/s',
      '  Stream #0:0: Video: h264 (High), yuv420p, 1920x1080, 5000 kb/s, 25 fps',
      '  Stream #0:1(eng): Audio: ac3, 48000 Hz, 5.1(side), fltp, 448 kb/s',
      '  Stream #0:2: Subtitle: subrip'
    ].join('\n')
    const info = mediaInfoFromFfmpegText(text)!
    expect(info.container).toBe('MKV')
    expect(info.durationSeconds).toBeCloseTo(90.5, 2)
    expect(info.bitRate).toBe(1200000)
    expect(info.video).toMatchObject({ codec: 'h264', width: 1920, height: 1080, fps: 25, pixFmt: 'yuv420p' })
    expect(info.audioTracks[0]).toMatchObject({ index: 1, codec: 'ac3', channels: 6, channelLayout: '5.1(side)', language: 'eng' })
    expect(info.subtitleCount).toBe(1)
    expect(mediaInfoFromFfmpegText('')).toBeNull()
  })
})

describe('格式化工具（src/services/media-info）', () => {
  it('时长：mm:ss 与 h:mm:ss，0 合法，缺失返回空串', () => {
    expect(formatDuration(0)).toBe('00:00')
    expect(formatDuration(65)).toBe('01:05')
    expect(formatDuration(5025)).toBe('1:23:45')
    expect(formatDuration(undefined)).toBe('')
    expect(formatDuration(Number.NaN)).toBe('')
  })

  it('码率：kbps / Mbps，非法值返回空串', () => {
    expect(formatBitrate(192000)).toBe('192 kbps')
    expect(formatBitrate(4800000)).toBe('4.8 Mbps')
    expect(formatBitrate(1200000)).toBe('1.2 Mbps')
    expect(formatBitrate(undefined)).toBe('')
    expect(formatBitrate(0)).toBe('')
  })

  it('帧率、分辨率、采样率、声道与编码可读名', () => {
    expect(formatFps(29.97)).toBe('29.97 fps')
    expect(formatFps(25)).toBe('25 fps')
    expect(formatResolution(1920, 1080)).toBe('1920×1080')
    expect(formatResolution(0, 0)).toBe('')
    expect(formatSampleRate(48000)).toBe('48 kHz')
    expect(formatSampleRate(44100)).toBe('44.1 kHz')
    expect(formatChannels(6, '5.1(side)')).toBe('5.1')
    expect(formatChannels(2, 'stereo')).toBe('2ch')
    expect(formatChannels(1, 'mono')).toBe('1ch')
    expect(formatChannels(8, '7.1')).toBe('7.1')
    expect(formatChannels(3, '')).toBe('3ch')
    expect(formatCodec('h264')).toBe('H.264')
    expect(formatCodec('hevc')).toBe('HEVC')
    expect(formatCodec('ac3')).toBe('AC-3')
    expect(formatCodec('weird')).toBe('WEIRD')
    expect(formatCodec('')).toBe('')
    expect(formatBytes(1536)).toBe('1.5 KB')
  })

  it('摘要与复制纯文本包含关键字段', () => {
    const info = {
      container: 'MP4',
      formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
      durationSeconds: 5025,
      bitRate: 4800000,
      sizeBytes: 3015420000,
      video: { codec: 'h264', width: 1920, height: 1080, fps: 29.97, bitRate: 4500000, pixFmt: 'yuv420p', profile: 'High' },
      audioTracks: [{ index: 1, codec: 'ac3', channels: 6, channelLayout: '5.1(side)', sampleRate: 48000, bitRate: 448000, language: 'chi', title: '国语' }],
      subtitleCount: 2
    }
    expect(videoSummary(info.video)).toBe('H.264 · 1920×1080 · 29.97 fps · 4.5 Mbps · yuv420p · High')
    expect(audioTrackSummary(info.audioTracks[0])).toBe('AC-3 · chi · 国语 · 5.1 · 48 kHz · 448 kbps')
    const text = formatMediaInfoText(info, 'movie.mp4')
    expect(text).toContain('文件名: movie.mp4')
    expect(text).toContain('容器: MP4')
    expect(text).toContain('时长: 1:23:45')
    expect(text).toContain('总码率: 4.8 Mbps')
    expect(text).toContain('视频: H.264 · 1920×1080')
    expect(text).toContain('音轨 1: AC-3 · chi · 国语 · 5.1')
    expect(text).toContain('字幕轨: 2')
    expect(text).not.toContain('undefined')
  })
})
