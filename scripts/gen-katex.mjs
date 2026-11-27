// 生成渲染进程用的 KaTeX 样式与字体（只保留 woff2，省 3/4 体积）
// 由 scripts/prepare.mjs 在 dev/build 前调用；也可单独执行：node scripts/gen-katex.mjs
import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'
import { fileURLToPath } from 'url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const OUT_DIR = path.join(root, 'src', 'renderer', 'src', 'katex')
const OUT_CSS = path.join(OUT_DIR, 'katex.css')
const OUT_FONTS = path.join(OUT_DIR, 'fonts')

export function genKatex() {
  let dist
  try {
    dist = path.join(path.dirname(createRequire(path.join(root, 'package.json')).resolve('katex/package.json')), 'dist')
  } catch {
    console.warn('[katex] 未安装 katex，跳过')
    return
  }
  const srcCss = path.join(dist, 'katex.min.css')
  const srcFonts = path.join(dist, 'fonts')
  if (!fs.existsSync(srcCss) || !fs.existsSync(srcFonts)) {
    console.warn('[katex] 找不到 dist 资源，跳过')
    return
  }

  // 已经生成且比源文件新，就不重复写
  if (fs.existsSync(OUT_CSS) && fs.statSync(OUT_CSS).mtimeMs >= fs.statSync(srcCss).mtimeMs) {
    const n = fs.existsSync(OUT_FONTS) ? fs.readdirSync(OUT_FONTS).length : 0
    if (n > 0) {
      console.log(`[katex] 已就绪（${n} 个字体）`)
      return
    }
  }

  fs.mkdirSync(OUT_FONTS, { recursive: true })
  for (const f of fs.readdirSync(OUT_FONTS)) fs.unlinkSync(path.join(OUT_FONTS, f))

  let copied = 0
  for (const f of fs.readdirSync(srcFonts)) {
    if (!f.endsWith('.woff2')) continue
    fs.copyFileSync(path.join(srcFonts, f), path.join(OUT_FONTS, f))
    copied += 1
  }

  // 把 @font-face 里的 woff / ttf 回退源去掉，只留 woff2
  const css = fs
    .readFileSync(srcCss, 'utf8')
    .replace(/,url\(fonts\/[^)]+\.woff\) format\("woff"\)/g, '')
    .replace(/,url\(fonts\/[^)]+\.ttf\) format\("truetype"\)/g, '')
  fs.writeFileSync(OUT_CSS, css)
  console.log(`[katex] 已生成 katex.css + ${copied} 个 woff2 字体`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  genKatex()
}
