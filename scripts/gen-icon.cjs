// 生成应用图标 build/icon.png（512x512，Electron 渲染 → 截图）
const { app, BrowserWindow } = require('electron')
const fs = require('fs')
const path = require('path')

const OUT = path.join(__dirname, '..', 'build')

const HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
  html,body { margin:0; width:512px; height:512px; background:transparent; }
  .icon {
    width:512px; height:512px; box-sizing:border-box;
    background: linear-gradient(150deg,#232A33,#12151A 65%);
    border-radius: 112px; position:relative; overflow:hidden;
    display:grid; place-items:center;
    font-family:"Microsoft YaHei UI","Microsoft YaHei",sans-serif;
  }
  .glow {
    position:absolute; width:420px; height:420px; border-radius:50%;
    background: radial-gradient(circle, rgba(127,179,240,.28), rgba(127,179,240,0) 68%);
    top:-110px; left:-90px;
  }
  .card {
    width:236px; height:300px; border-radius:34px;
    background: linear-gradient(160deg,#F2F5FA,#D9E2EE);
    box-shadow: 0 22px 48px rgba(0,0,0,.45);
    display:grid; place-items:center; position:relative;
  }
  .letter { font-size:158px; font-weight:600; color:#2B4362; line-height:1; margin-top:-6px; }
  .dot { position:absolute; bottom:34px; left:50%; transform:translateX(-50%);
         width:52px; height:8px; border-radius:4px; background:#7FB3F0; }
  .spark { position:absolute; width:14px; height:14px; border-radius:50%; background:#7FB3F0; opacity:.85; }
</style></head><body>
  <div class="icon">
    <div class="glow"></div>
    <div class="card">
      <div class="letter">忆</div>
      <div class="dot"></div>
    </div>
    <div class="spark" style="top:118px; right:104px;"></div>
    <div class="spark" style="bottom:132px; left:96px; width:9px; height:9px; opacity:.6"></div>
  </div>
</body></html>`

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 512,
    height: 512,
    show: false,
    frame: false,
    transparent: true,
    webPreferences: { offscreen: false }
  })
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(HTML))
  await new Promise((r) => setTimeout(r, 600))
  const img = await win.webContents.capturePage()
  fs.mkdirSync(OUT, { recursive: true })
  fs.writeFileSync(path.join(OUT, 'icon.png'), img.toPNG())
  console.log('generated build/icon.png', img.getSize())
  app.quit()
})
