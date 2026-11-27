// 把本地 HTML 渲染成 PDF（Electron 原生 printToPDF，零额外依赖）
// 用法：electron scripts/make-pdf.cjs <输入.html> <输出.pdf>
const { app, BrowserWindow } = require('electron')
const fs = require('fs')
const path = require('path')

app.commandLine.appendSwitch('disable-gpu')
app.commandLine.appendSwitch('no-sandbox')
app.commandLine.appendSwitch('disable-software-rasterizer')

app.whenReady().then(async () => {
  const [, , inFile, outFile] = process.argv
  if (!inFile || !outFile) {
    console.error('用法：electron scripts/make-pdf.cjs <输入.html> <输出.pdf>')
    app.exit(1)
    return
  }
  const absIn = path.resolve(inFile)
  const absOut = path.resolve(outFile)
  let win = null
  try {
    win = new BrowserWindow({
      show: false,
      width: 1240,
      height: 1754,
      webPreferences: { offscreen: true, sandbox: false, javascript: true }
    })
    await win.loadFile(absIn)
    // 等字体与脚本就绪（本地文件，不需要等网络）
    await new Promise((r) => setTimeout(r, 900))
    const pdf = await win.webContents.printToPDF({
      pageSize: 'A4',
      printBackground: true,
      preferCSSPageSize: true,
      margins: { marginType: 'default' }
    })
    fs.mkdirSync(path.dirname(absOut), { recursive: true })
    fs.writeFileSync(absOut, pdf)
    console.log(`OK ${absOut} ${(pdf.length / 1024).toFixed(0)}KB`)
    app.exit(0)
  } catch (e) {
    console.error('FAIL', e && e.message ? e.message : e)
    try {
      win && win.destroy()
    } catch {}
    app.exit(1)
  }
})
