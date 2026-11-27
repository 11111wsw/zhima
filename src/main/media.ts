import { nativeImage } from 'electron'
import { createHash } from 'crypto'
import fs from 'fs'
import path from 'path'
import { MEDIA_DIR, ensureDirs } from './config'
import { getDb } from './db'

export interface SavedMedia {
  id: number
  sha1: string
  path: string
  width: number
  height: number
  bytes: number
}

const WHITE = 246
const MAX_EDGE = 1600
const JPEG_QUALITY = 82

/** 去掉四周纯白边（扫描/截图常见），返回裁剪后的图 */
function trimWhite(img: Electron.NativeImage): Electron.NativeImage {
  const size = img.getSize()
  const { width, height } = size
  if (!width || !height) return img
  const bmp = img.getBitmap()
  const isWhite = (x: number, y: number): boolean => {
    const i = (y * width + x) * 4
    return bmp[i] >= WHITE && bmp[i + 1] >= WHITE && bmp[i + 2] >= WHITE
  }
  let top = 0
  let bottom = height - 1
  let left = 0
  let right = width - 1
  while (top < bottom && rowIsWhite(top)) top += 1
  while (bottom > top && rowIsWhite(bottom)) bottom -= 1
  while (left < right && colIsWhite(left)) left += 1
  while (right > left && colIsWhite(right)) right -= 1
  function rowIsWhite(y: number): boolean {
    for (let x = 0; x < width; x += 1) if (!isWhite(x, y)) return false
    return true
  }
  function colIsWhite(x: number): boolean {
    for (let y = 0; y < height; y += 1) if (!isWhite(x, y)) return false
    return true
  }
  const w = right - left + 1
  const h = bottom - top + 1
  if (w <= 8 || h <= 8) return img
  if (w === width && h === height) return img
  const pad = 2
  const x0 = Math.max(0, left - pad)
  const y0 = Math.max(0, top - pad)
  return img.crop({
    x: x0,
    y: y0,
    width: Math.min(width - x0, w + pad * 2),
    height: Math.min(height - y0, h + pad * 2)
  })
}

function resizeLongEdge(img: Electron.NativeImage): Electron.NativeImage {
  const { width, height } = img.getSize()
  const longEdge = Math.max(width, height)
  if (longEdge <= MAX_EDGE) return img
  const scale = MAX_EDGE / longEdge
  return width >= height
    ? img.resize({ width: MAX_EDGE, height: Math.round(height * scale) })
    : img.resize({ width: Math.round(width * scale), height: MAX_EDGE })
}

/**
 * 剪贴板/粘贴进来的图片：去白边 → 长边归一 1600 → JPEG → 落盘 media/。
 * 完全用 Electron nativeImage，不引入 sharp 之类的原生依赖。
 */
export function saveImageBuffer(buf: Buffer, origin = 'clipboard'): SavedMedia {
  ensureDirs()
  let img = nativeImage.createFromBuffer(buf)
  if (img.isEmpty()) throw new Error('无法识别的图片数据')
  img = trimWhite(img)
  img = resizeLongEdge(img)
  const out = img.toJPEG(JPEG_QUALITY)
  const sha1 = createHash('sha1').update(out).digest('hex')
  const file = path.join(MEDIA_DIR, `${sha1}.jpg`)
  if (!fs.existsSync(file)) fs.writeFileSync(file, out)
  const { width, height } = img.getSize()
  const db = getDb()
  const existing = db.prepare('SELECT * FROM media WHERE sha1 = ?').get(sha1) as any
  if (existing) {
    return {
      id: existing.id,
      sha1,
      path: existing.path,
      width: existing.width,
      height: existing.height,
      bytes: existing.bytes
    }
  }
  const r = db
    .prepare(
      'INSERT INTO media (sha1, path, mime, width, height, bytes, origin, created_at) VALUES (?,?,?,?,?,?,?,?)'
    )
    .run(sha1, file, 'image/jpeg', width, height, out.length, origin, Date.now())
  return { id: Number(r.lastInsertRowid), sha1, path: file, width, height, bytes: out.length }
}

export function mediaDataUrl(id: number): string | null {
  const row = getDb().prepare('SELECT path, mime FROM media WHERE id = ?').get(id) as any
  if (!row || !fs.existsSync(row.path)) return null
  const data = fs.readFileSync(row.path)
  return `data:${row.mime};base64,${data.toString('base64')}`
}

export function mediaPath(id: number): string | null {
  const row = getDb().prepare('SELECT path FROM media WHERE id = ?').get(id) as any
  return row?.path && fs.existsSync(row.path) ? row.path : null
}
