// 开发用截图/交互工具：通过 CDP 驱动已启动的 Electron 窗口
// 用法：node scripts/shot.mjs <输出名> ["js表达式"] [等待毫秒]
const PORT = process.env.CDP_PORT || 9222

const [, , name = 'shot', expr = '', waitMs = '600'] = process.argv

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
const wantQuick = process.env.QUICK === '1'
// 分节缩略图会在主进程开一个离屏窗口（thumb-stub.html），它也是一个 page target，
// 会排在主窗口前面。所以这里优先挑 index.html，别被它抢走。
const pages = list.filter((t) => t.type === 'page')
const target = wantQuick
  ? pages.find((t) => t.url.includes('quick=1'))
  : pages.find((t) => t.url.includes('index.html')) || pages.find((t) => !t.url.includes('quick=1'))
if (!target) {
  console.error('未找到页面目标')
  process.exit(1)
}

const ws = new WebSocket(target.webSocketDebuggerUrl)
let id = 0
const pending = new Map()

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const msgId = ++id
    pending.set(msgId, { resolve, reject })
    ws.send(JSON.stringify({ id: msgId, method, params }))
  })
}

await new Promise((r) => (ws.onopen = r))
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data)
  if (msg.id && pending.has(msg.id)) {
    const p = pending.get(msg.id)
    pending.delete(msg.id)
    if (msg.error) p.reject(new Error(JSON.stringify(msg.error)))
    else p.resolve(msg.result)
  }
}

await send('Runtime.enable')
await send('Page.enable')

if (expr) {
  const r = await send('Runtime.evaluate', {
    expression: expr,
    awaitPromise: true,
    returnByValue: true
  })
  if (r.exceptionDetails) {
    console.error('eval error:', JSON.stringify(r.exceptionDetails.exception || r.exceptionDetails))
  } else if (r.result && r.result.value !== undefined) {
    console.log('eval =>', JSON.stringify(r.result.value).slice(0, 2000))
  }
}

await send('Page.bringToFront').catch(() => {})
await new Promise((r) => setTimeout(r, Number(waitMs)))

async function capture(params) {
  return Promise.race([
    send('Page.captureScreenshot', params),
    new Promise((_, rej) => setTimeout(() => rej(new Error('capture timeout')), 8000))
  ])
}

let shot
try {
  // 窗口被遮挡时合成器不出帧，回退到 fromSurface:false
  shot = await capture({ format: 'png', fromSurface: true })
} catch {
  shot = await capture({ format: 'png', fromSurface: false })
}
const fs = await import('fs')
fs.mkdirSync('.shots', { recursive: true })
fs.writeFileSync(`.shots/${name}.png`, Buffer.from(shot.data, 'base64'))
console.log(`saved .shots/${name}.png`)
ws.close()
process.exit(0)
