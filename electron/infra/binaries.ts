// ffmpeg / ffprobe 的统一探测与子进程调用，供封面、人物分析、兼容转码等域共用
import { app } from 'electron'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { detectBinary } from '../ytdlp/ytdlp-engine'

// 应用内一键安装的 ffmpeg 目录；非 Electron 环境（单测）下拿不到就退回 PATH 探测
function bundledBinaryDir(): string | undefined {
  try { return join(app.getPath('userData'), 'bin') } catch { return undefined }
}

// 优先级：FFMPEG_PATH 环境变量 > 应用内安装目录 > PATH（与 aria2 的 ARIA2C_PATH 同款约定）
// ffprobe 与 ffmpeg 同目录；不存在时为 null，由调用方决定是否退回 ffmpeg -i 解析
export async function resolveFfmpeg(): Promise<{ ffmpeg: string; ffprobe: string | null } | null> {
  const custom = process.env.FFMPEG_PATH
  const ffmpeg = custom && existsSync(custom) ? custom : await detectBinary(undefined, 'ffmpeg', bundledBinaryDir())
  if (!ffmpeg) return null
  const ffprobe = join(dirname(ffmpeg), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe')
  return { ffmpeg, ffprobe: existsSync(ffprobe) ? ffprobe : null }
}

// 单独解析 ffprobe：调用方只需要探测画幅/时长时不必拿 ffmpeg 路径
export async function resolveFfprobe(): Promise<string | null> {
  return (await resolveFfmpeg())?.ffprobe ?? null
}

// 只读取子进程输出、不因退出码拒绝：ffmpeg -i 探测本就会以退出码 1 结束
export function runCapture(binary: string, args: string[], encoding?: 'utf8'): Promise<{ stdout: string; stderr: string }>
export function runCapture(binary: string, args: string[], encoding: 'buffer'): Promise<{ stdout: Buffer; stderr: string }>
export function runCapture(binary: string, args: string[], encoding: 'utf8' | 'buffer' = 'utf8'): Promise<{ stdout: string | Buffer; stderr: string }> {
  return new Promise((resolve) => {
    execFile(binary, args, { windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: encoding as BufferEncoding }, (error, stdout, stderr) => {
      resolve({ stdout: stdout ?? (encoding === 'buffer' ? Buffer.alloc(0) : ''), stderr: stderr || (error ? String(error.message) : '') })
    })
  })
}
