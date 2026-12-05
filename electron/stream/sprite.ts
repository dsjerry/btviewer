// 进度条雪碧图的生成计划（纯函数，不碰 ffmpeg 进程）：按时长与画幅算出格数、格高与抽帧命令。
// 副作用（ffmpeg 执行、缓存、串行队列）在后续 ensureSprite 中实现。

export interface SpritePlan {
  interval: number   // 相邻两格的时间间隔（秒）
  count: number      // 实际格数，1..100
  columns: number    // 固定 10
  rows: number
  cellWidth: number  // 160
  cellHeight: number // round(160 * h / w)，按实际画幅，不做强制 16:9
  duration: number
}

const COLUMNS = 10
const MAX_CELLS = 100
const CELL_WIDTH = 160
const MIN_DURATION = 60
const MIN_INTERVAL = 5

export function planSprite(duration: number, width: number, height: number): SpritePlan | null {
  if (!(duration >= MIN_DURATION) || !(width > 0) || !(height > 0)) return null
  const interval = Math.max(MIN_INTERVAL, duration / MAX_CELLS)
  const count = Math.min(MAX_CELLS, Math.max(1, Math.floor(duration / interval)))
  return {
    interval,
    count,
    columns: COLUMNS,
    rows: Math.ceil(count / COLUMNS),
    cellWidth: CELL_WIDTH,
    cellHeight: Math.round((CELL_WIDTH * height) / width),
    duration
  }
}

export function spriteArgs(input: string, output: string, plan: SpritePlan): string[] {
  const fps = plan.count / plan.duration
  const filter = `fps=${fps},scale=${plan.cellWidth}:${plan.cellHeight},tile=${plan.columns}x${plan.rows}:padding=0:margin=0`
  // 只解码关键帧：整片逐帧解码在 1080p/4K 长片上要几十秒，超出抽帧超时；关键帧即可近似均匀取样
  return ['-nostdin', '-hide_banner', '-loglevel', 'error', '-threads', '1', '-skip_frame', 'nokey', '-i', input, '-an', '-sn', '-vf', filter, '-frames:v', '1', '-q:v', '6', '-f', 'image2', '-y', output]
}
