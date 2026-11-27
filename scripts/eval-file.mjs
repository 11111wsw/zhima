// 把某个 .js 文件内容当作表达式在渲染进程里执行（便于写复杂测试脚本）
const file = process.argv[2]
const PORT = process.env.CDP_PORT || 9222
const fs = await import('fs')
const code = fs.readFileSync(file, 'utf8')
const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
const target = list.find((t) => t.type === 'page' && !t.url.includes('quick=1'))
const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((r) => (ws.onopen = r))
let id = 0
const pending = new Map()
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pending.has(m.id)) {
    const p = pending.get(m.id)
    pending.delete(m.id)
    m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result)
  }
}
const send = (method, params = {}) =>
  new Promise((res, rej) => {
    const i = ++id
    pending.set(i, { res, rej })
    ws.send(JSON.stringify({ id: i, method, params }))
  })
const r = await send('Runtime.evaluate', { expression: code, awaitPromise: true, returnByValue: true })
if (r.exceptionDetails) {
  console.error('异常：', JSON.stringify(r.exceptionDetails.exception || r.exceptionDetails))
  process.exit(1)
}
console.log(JSON.stringify(r.result.value, null, 2))
ws.close()
process.exit(0)
