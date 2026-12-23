import { extractPaletteFromPixels } from './spectrum-color'

// 从图片/封面/缩略图取色：缩到小画布后交给纯函数聚类，避免依赖重型图像库
const MAX_EDGE = 72

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.crossOrigin = 'anonymous'
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('image load failed'))
    image.src = src
  })
}

function imagePixels(image: HTMLImageElement): { data: Uint8ClampedArray; width: number; height: number } | null {
  const sourceWidth = image.naturalWidth || image.width
  const sourceHeight = image.naturalHeight || image.height
  if (!sourceWidth || !sourceHeight) return null
  const scale = Math.min(1, MAX_EDGE / Math.max(sourceWidth, sourceHeight))
  const width = Math.max(1, Math.round(sourceWidth * scale))
  const height = Math.max(1, Math.round(sourceHeight * scale))
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) return null
  context.drawImage(image, 0, 0, width, height)
  try {
    const pixels = context.getImageData(0, 0, width, height)
    return { data: pixels.data, width, height }
  } catch { return null }
}

export async function extractPaletteFromImageSrc(src: string, maxColors = 5): Promise<string[]> {
  if (!src) return []
  try {
    const image = await loadImage(src)
    const pixels = imagePixels(image)
    if (!pixels) return []
    return extractPaletteFromPixels(pixels.data, pixels.width, pixels.height, maxColors)
  } catch { return [] }
}

export async function extractPaletteFromFile(file: File, maxColors = 5): Promise<string[]> {
  const url = URL.createObjectURL(file)
  try { return await extractPaletteFromImageSrc(url, maxColors) }
  finally { try { URL.revokeObjectURL(url) } catch { /* 已释放 */ } }
}
