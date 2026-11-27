// 构建后把 pdf.js 的 cmaps / standard_fonts 复制到 out/renderer/pdfjs，
// 保证离线可用（中文 PDF 缺 cmap 会缺字），且不依赖在线 CDN。
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const src = path.join(root, 'node_modules', 'pdfjs-dist')
const dest = path.join(root, 'out', 'renderer', 'pdfjs')

function copyDir(from, to) {
  if (!fs.existsSync(from)) {
    console.warn(`[pdfjs] 跳过（源不存在）: ${from}`)
    return 0
  }
  fs.mkdirSync(to, { recursive: true })
  let n = 0
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const s = path.join(from, entry.name)
    const d = path.join(to, entry.name)
    if (entry.isDirectory()) n += copyDir(s, d)
    else {
      fs.copyFileSync(s, d)
      n += 1
    }
  }
  return n
}

const n =
  copyDir(path.join(src, 'cmaps'), path.join(dest, 'cmaps')) +
  copyDir(path.join(src, 'standard_fonts'), path.join(dest, 'standard_fonts'))
console.log(`[pdfjs] 已复制 ${n} 个字体/cmap 资源到 out/renderer/pdfjs`)
