// 临时：生成一本 120 页、带章节标题的长篇样例，用于验收章节切分
const { app, BrowserWindow } = require('electron')
const fs = require('fs')
const path = require('path')
const OUT = path.join(__dirname, '..', '.tmp', 'big-book.pdf')

const CH = [
  ['绪论', 4], ['第 1 章 细胞的基本功能', 12], ['第 2 章 血液', 14],
  ['第 3 章 血液循环', 20], ['第 4 章 呼吸', 16], ['第 5 章 消化与吸收', 14],
  ['第 6 章 能量代谢与体温', 12], ['第 7 章 尿的生成与排出', 16], ['参考文献', 12]
]
const PARA = '细胞膜对物质的转运方式分为被动转运与主动转运两类。被动转运不需要直接消耗能量，物质顺浓度梯度或电化学梯度移动，包括单纯扩散和易化扩散。主动转运则依赖膜上的泵蛋白，逆梯度移动并消耗 ATP。钠钾泵每消耗一个 ATP 可把三个钠离子移出细胞、两个钾离子移入细胞，这一过程维持了细胞内高钾、细胞外高钠的格局，也是细胞兴奋性的基础。'

let html = ''
for (const [title, n] of CH) {
  for (let i = 0; i < n; i++) {
    const body = Array.from({ length: 4 }, (_, k) => `<p>${PARA}（${title} 第 ${i + 1} 页第 ${k + 1} 段）</p>`).join('')
    html += `<section class="page">${i === 0 ? `<h2>${title}</h2>` : ''}${body}<div class="num">${i + 1}</div></section>`
  }
}
html = `<html><head><meta charset="utf-8"><style>
@page { size: A4; margin: 20mm 18mm; }
body { font-family: "Microsoft YaHei", serif; font-size: 11.5pt; line-height: 1.8; }
h2 { font-size: 16pt; margin: 0 0 12pt; }
p { margin: 0 0 8pt; text-indent: 2em; text-align: justify; }
.page { page-break-after: always; }
.num { text-align: center; color: #888; font-size: 9pt; }
</style></head><body>${html}</body></html>`

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1240, height: 1600 })
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
  await new Promise((r) => setTimeout(r, 400))
  const buf = await win.webContents.printToPDF({ printBackground: true, pageSize: 'A4' })
  fs.mkdirSync(path.dirname(OUT), { recursive: true })
  fs.writeFileSync(OUT, buf)
  console.log('ok', (buf.length / 1024).toFixed(0), 'KB')
  app.quit()
})
