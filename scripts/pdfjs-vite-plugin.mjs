// 开发期静态服务：把 pdf.js 的 cmaps / standard_fonts 暴露在 /pdfjs 下，
// 避免把 185 个 bcmap 文件塞进源码目录（生产构建由 copy-pdfjs-out.mjs 落到 out/renderer）。
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

const MIME = {
  '.bcmap': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.ttc': 'font/collection',
  '.pfb': 'application/octet-stream'
}

export function pdfjsAssetsPlugin() {
  const root = path.join(ROOT, 'node_modules', 'pdfjs-dist')
  return {
    name: 'yika-pdfjs-assets',
    configureServer(server) {
      server.middlewares.use('/pdfjs', (req, res, next) => {
        const rel = decodeURIComponent((req.url || '/').split('?')[0])
        const file = path.join(root, rel)
        if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
          next()
          return
        }
        res.setHeader('Content-Type', MIME[path.extname(file).toLowerCase()] || 'application/octet-stream')
        fs.createReadStream(file).pipe(res)
      })
    }
  }
}
