// 进度条雪碧图的生成服务（副作用部分）：串行队列、超时兜底、失败负缓存、元数据落盘。
// 纯计划（格数、格高、ffmpeg 参数）见 sprite.ts。
import { spawn } from 'child_process'
import { existsSync, rmSync } from 'fs'
import { logger } from '../infra/logger'
import { resolveFfmpeg, runCapture } from '../infra/binaries'
import { readJson, writeJsonAtomic } from '../stores/storage'
import { pruneSprites, spriteKey, spriteMetaPath, spritePath } from '../stores/sprite-store'
import { planSprite, spriteArgs, type SpritePlan } from './sprite'
import type { SpriteMeta } from '../../src/types'

const MAX_QUEUE = 3
const TIMEOUT_MS = 20_000
const NEGATIVE_TTL_MS = 30 * 60_000

let queued = 0
let chain: Promise<unknown> = Promise.resolve()
const failedUntil = new Map<string, number>()

// 串行执行（同一时刻只跑一个 ffmpeg）；队列满时丢弃新请求，返回 null，下次再来
function serial<T>(task: () => Promise<T>): Promise<T | null> {
  if (queued >= MAX_QUEUE) return Promise.resolve(null)
  queued++
  const run = chain.then(task)
  chain = run.catch(() => undefined).finally(() => { queued-- })
  return run.catch(() => null)
}

function runFfmpeg(binary: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(binary, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] })
    const timer = setTimeout(() => { child.kill('SIGKILL'); logger.error('sprite', '抽帧超时，已终止') }, TIMEOUT_MS)
    child.on('error', () => { clearTimeout(timer); resolve(false) })
    child.on('close', (code) => { clearTimeout(timer); resolve(code === 0) })
  })
}

// 读取时长与画幅（应用了旋转元数据后的显示画幅）
async function probeDimensions(ffprobe: string, file: string): Promise<{ duration: number; width: number; height: number } | null> {
  const { stdout } = await runCapture(ffprobe, ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', file])
  const json = JSON.parse(stdout || '{}') as { format?: { duration?: string }; streams?: Array<{ codec_type?: string; width?: number; height?: number; tags?: { rotate?: string }; side_data_list?: Array<{ rotation?: number }> }> }
  const video = json.streams?.find((stream) => stream.codec_type === 'video')
  if (!video) return null
  const turned = Math.abs(Number(video.tags?.rotate ?? video.side_data_list?.find((item) => item.rotation !== undefined)?.rotation ?? 0)) % 180 === 90
  return { duration: Number(json.format?.duration) || 0, width: turned ? video.height ?? 0 : video.width ?? 0, height: turned ? video.width ?? 0 : video.height ?? 0 }
}

async function generate(key: string, file: string): Promise<SpriteMeta | null> {
  const binaries = await resolveFfmpeg()
  if (!binaries?.ffprobe) return null
  const dims = await probeDimensions(binaries.ffprobe, file)
  const plan: SpritePlan | null = dims && planSprite(dims.duration, dims.width, dims.height)
  if (!plan) return null
  const output = spritePath(key)
  const ok = await runFfmpeg(binaries.ffmpeg, spriteArgs(file, output, plan))
  if (!ok || !existsSync(output)) {
    rmSync(output, { force: true })
    failedUntil.set(key, Date.now() + NEGATIVE_TTL_MS)
    logger.error('sprite', `雪碧图生成失败：${key}`)
    return null
  }
  const meta: SpriteMeta = { url: `sprite://${key}.jpg`, interval: plan.interval, count: plan.count, columns: plan.columns, rows: plan.rows, cellWidth: plan.cellWidth, cellHeight: plan.cellHeight, duration: plan.duration }
  writeJsonAtomic(spriteMetaPath(key), meta)
  pruneSprites()
  return meta
}

// 已完成文件的雪碧图：命中磁盘缓存直接返回；未完成文件调用方应先拦住（这里不排队、不落负缓存）
export function ensureSprite(file: string, size: number, mtimeMs: number): Promise<SpriteMeta | null> {
  const key = spriteKey(file, size, mtimeMs)
  const cached = readJson<SpriteMeta | null>(spriteMetaPath(key), null)
  if (cached && existsSync(spritePath(key))) return Promise.resolve(cached)
  if ((failedUntil.get(key) ?? 0) > Date.now()) return Promise.resolve(null)
  return serial(() => generate(key, file))
}
