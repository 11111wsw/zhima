// 稳健截图：多轮重试 + 可指定 clip 区域
const PORT = process.env.CDP_PORT || 9222
const [, , name = 'shot', clipArg = '', waitMs = '800'] = process.argv

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
const target = list.find((t) => t.type === 'page' && !t.url.includes('quick=1'))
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

await send('Page.enable')
await send('Page.bringToFront').catch(() => {})
await new Promise((r) => setTimeout(r, Number(waitMs)))

let clip = null
if (clipArg) {
  const [x, y, width, height] = clipArg.split(',').map(Number)
  clip = { x, y, width, height, scale: 1 }
}

async function tryCapture(params) {
  return Promise.race([
    send('Page.captureScreenshot', params),
    new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 20000))
  ])
}

let shot = null
for (let i = 0; i < 4 && !shot; i++) {
  try {
    shot = await tryCapture({ format: 'png', fromSurface: true, ...(clip ? { clip } : {}) })
  } catch {
    try {
      shot = await tryCapture({ format: 'png', fromSurface: false, ...(clip ? { clip } : {}) })
    } catch {
      await new Promise((r) => setTimeout(r, 900))
    }
  }
}

if (!shot) {
  console.error('截图失败：四轮均超时')
  process.exit(2)
}
const fs = await import('fs')
fs.mkdirSync('.shots', { recursive: true })
fs.writeFileSync(`.shots/${name}.png`, Buffer.from(shot.data, 'base64'))
console.log(`saved .shots/${name}.png`)
ws.close()
process.exit(0)
