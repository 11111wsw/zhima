// 纯 Node 生成圆角应用图标（不依赖 Electron / 图形库）
// 1) 解码源 PNG（仅支持 8bit RGB/RGBA、非隔行，足够覆盖用户提供的图）
// 2) 按面积平均缩放 + 圆角 alpha 裁剪 + 白色圆角底板
// 3) 编码成多尺寸 PNG，再打包成 ico
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')

const root = path.resolve(__dirname, '..')
const SRC = process.argv[2] || path.join(root, 'build', 'icon-src.png')
const OUT_PNG = path.join(root, 'build', 'icon.png')
const OUT_ICO = path.join(root, 'build', 'icon.ico')
const SIZES = [16, 24, 32, 48, 64, 128, 256]

/* ---------------- PNG 解码 ---------------- */

function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG')
  let pos = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let interlace = 0
  const idat = []
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos)
    const type = buf.toString('ascii', pos + 4, pos + 8)
    const data = buf.subarray(pos + 8, pos + 8 + len)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      interlace = data[12]
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') break
    pos += 12 + len
  }
  if (bitDepth !== 8) throw new Error(`不支持位深 ${bitDepth}`)
  if (interlace !== 0) throw new Error('不支持隔行 PNG')
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : 0
  if (!channels) throw new Error(`不支持颜色类型 ${colorType}`)

  const raw = zlib.inflateSync(Buffer.concat(idat))
  const stride = width * channels
  const out = Buffer.alloc(width * height * 4)
  const prev = Buffer.alloc(stride)
  const cur = Buffer.alloc(stride)

  for (let y = 0; y < height; y++) {
    const start = y * (stride + 1)
    const filter = raw[start]
    raw.copy(cur, 0, start + 1, start + 1 + stride)
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? cur[i - channels] : 0
      const b = prev[i]
      const c = i >= channels ? prev[i - channels] : 0
      switch (filter) {
        case 0:
          break
        case 1:
          cur[i] = (cur[i] + a) & 0xff
          break
        case 2:
          cur[i] = (cur[i] + b) & 0xff
          break
        case 3:
          cur[i] = (cur[i] + ((a + b) >> 1)) & 0xff
          break
        case 4: {
          const p = a + b - c
          const pa = Math.abs(p - a)
          const pb = Math.abs(p - b)
          const pc = Math.abs(p - c)
          cur[i] = (cur[i] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff
          break
        }
        default:
          throw new Error(`未知滤波 ${filter}`)
      }
    }
    for (let x = 0; x < width; x++) {
      const s = x * channels
      const d = (y * width + x) * 4
      if (channels === 1) {
        out[d] = out[d + 1] = out[d + 2] = cur[s]
        out[d + 3] = 255
      } else {
        out[d] = cur[s]
        out[d + 1] = cur[s + 1]
        out[d + 2] = cur[s + 2]
        out[d + 3] = channels === 4 ? cur[s + 3] : 255
      }
    }
    cur.copy(prev)
  }
  return { width, height, data: out }
}

/* ---------------- 缩放 + 圆角 ---------------- */

/** 面积平均缩放，避免直接最近邻产生的锯齿 */
function resize(src, sw, sh, dw, dh) {
  const out = Buffer.alloc(dw * dh * 4)
  const xr = sw / dw
  const yr = sh / dh
  for (let y = 0; y < dh; y++) {
    const y0 = Math.floor(y * yr)
    const y1 = Math.max(y0 + 1, Math.min(sh, Math.ceil((y + 1) * yr)))
    for (let x = 0; x < dw; x++) {
      const x0 = Math.floor(x * xr)
      const x1 = Math.max(x0 + 1, Math.min(sw, Math.ceil((x + 1) * xr)))
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      let n = 0
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          const i = (yy * sw + xx) * 4
          const al = src[i + 3] / 255
          r += src[i] * al
          g += src[i + 1] * al
          b += src[i + 2] * al
          a += src[i + 3]
          n++
        }
      }
      const d = (y * dw + x) * 4
      const aw = a / 255
      out[d] = aw > 0 ? Math.round(r / aw) : 255
      out[d + 1] = aw > 0 ? Math.round(g / aw) : 255
      out[d + 2] = aw > 0 ? Math.round(b / aw) : 255
      out[d + 3] = Math.round(a / n)
    }
  }
  return out
}

/** 圆角矩形覆盖率（4x4 超采样，得到抗锯齿边缘） */
function roundCoverage(px, py, size, radius) {
  const S = 4
  let hit = 0
  for (let sy = 0; sy < S; sy++) {
    for (let sx = 0; sx < S; sx++) {
      const x = px + (sx + 0.5) / S
      const y = py + (sy + 0.5) / S
      const cx = Math.min(Math.max(x, radius), size - radius)
      const cy = Math.min(Math.max(y, radius), size - radius)
      const dx = x - cx
      const dy = y - cy
      if (dx * dx + dy * dy <= radius * radius) hit++
    }
  }
  return hit / (S * S)
}

function makeIcon(size, img) {
  const pad = Math.round(size * 0.06)
  const box = size - pad * 2
  const scale = Math.min(box / img.width, box / img.height)
  const w = Math.max(1, Math.round(img.width * scale))
  const h = Math.max(1, Math.round(img.height * scale))
  const inner = resize(img.data, img.width, img.height, w, h)

  const canvas = Buffer.alloc(size * size * 4)
  const ox = Math.round((size - w) / 2)
  const oy = Math.round((size - h) / 2)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = (y * size + x) * 4
      // 底板：纯白
      canvas[d] = 255
      canvas[d + 1] = 255
      canvas[d + 2] = 255
      canvas[d + 3] = 255
      const ix = x - ox
      const iy = y - oy
      if (ix < 0 || iy < 0 || ix >= w || iy >= h) continue
      const s = (iy * w + ix) * 4
      const al = inner[s + 3] / 255
      if (al <= 0) continue
      canvas[d] = Math.round(canvas[d] * (1 - al) + inner[s] * al)
      canvas[d + 1] = Math.round(canvas[d + 1] * (1 - al) + inner[s + 1] * al)
      canvas[d + 2] = Math.round(canvas[d + 2] * (1 - al) + inner[s + 2] * al)
    }
  }

  // 圆角裁剪：半径按 22% 走，接近 Windows 11 图标观感
  const radius = size * 0.22
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = (y * size + x) * 4
      const cov = roundCoverage(x, y, size, radius)
      canvas[d + 3] = Math.round(canvas[d + 3] * cov)
      if (cov < 1) {
        // 边缘预乘化，避免发虚
        canvas[d + 3] = Math.round(255 * cov)
      }
    }
  }
  return canvas
}

/* ---------------- PNG 编码 ---------------- */

function crc32(buf) {
  let c
  let crc = 0xffffffff
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    crc = (crc >>> 8) ^ c
  }
  return (crc ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const t = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])))
  return Buffer.concat([len, t, data, crc])
}

function encodePng(rgba, size) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  const raw = Buffer.alloc((size * 4 + 1) * size)
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4)
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

/* ---------------- ICO 打包 ---------------- */

function buildIco(list) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(list.length, 4)
  const entries = Buffer.alloc(16 * list.length)
  let offset = 6 + 16 * list.length
  list.forEach((p, i) => {
    const o = i * 16
    entries[o] = p.size >= 256 ? 0 : p.size
    entries[o + 1] = p.size >= 256 ? 0 : p.size
    entries[o + 2] = 0
    entries[o + 3] = 0
    entries.writeUInt16LE(1, o + 4)
    entries.writeUInt16LE(32, o + 6)
    entries.writeUInt32LE(p.buf.length, o + 8)
    entries.writeUInt32LE(offset, o + 12)
    offset += p.buf.length
  })
  return Buffer.concat([header, entries, ...list.map((p) => p.buf)])
}

/* ---------------- 主流程 ---------------- */

const img = decodePng(fs.readFileSync(SRC))
console.log(`[icon] 源图 ${img.width}x${img.height}`)
const pngs = SIZES.map((size) => ({ size, buf: encodePng(makeIcon(size, img), size) }))
fs.writeFileSync(OUT_PNG, pngs[pngs.length - 1].buf)
fs.writeFileSync(OUT_ICO, buildIco(pngs))
console.log(`[icon] build/icon.png ${fs.statSync(OUT_PNG).size} bytes (256x256)`)
console.log(`[icon] build/icon.ico ${fs.statSync(OUT_ICO).size} bytes  尺寸 ${SIZES.join('/')}`)
