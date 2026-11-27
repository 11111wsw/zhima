// 校验导出的 apkg 结构（必须在 Electron 运行时里跑，才能加载对应 ABI 的 better-sqlite3）
// 用法：electron scripts/verify-apkg.cjs <file.apkg>
const { app } = require('electron')
const AdmZip = require('adm-zip')
const Database = require('better-sqlite3')
const fs = require('fs')
const os = require('os')
const path = require('path')

const target = process.argv.find((a) => a && a.endsWith('.apkg'))

app.whenReady().then(() => {
  if (!target) {
    console.error('缺少 apkg 路径')
    app.exit(1)
    return
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apkg-verify-'))
  const zip = new AdmZip(target)
  const names = zip.getEntries().map((e) => e.entryName)
  console.log('zip entries:', names.join(', '))
  const dbFile = path.join(tmp, 'c.db')
  fs.writeFileSync(dbFile, zip.readFile('collection.anki2'))
  const db = new Database(dbFile, { readonly: true })
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .all()
    .map((r) => r.name)
  console.log('tables:', tables.join(', '))
  const col = db.prepare('SELECT ver, crt, models, decks, dconf FROM col').get()
  console.log('ver:', col.ver, 'models:', Object.keys(JSON.parse(col.models)).length, 'decks:', Object.keys(JSON.parse(col.decks)).length)
  const models = JSON.parse(col.models)
  const m = models[Object.keys(models)[0]]
  console.log('model:', m.name, 'fields:', m.flds.map((f) => f.name).join('/'), 'tmpl qfmt:', m.tmpls[0].qfmt)
  console.log('deck names:', Object.values(JSON.parse(col.decks)).map((d) => d.name).join(','))
  const noteCount = db.prepare('SELECT COUNT(*) c FROM notes').get().c
  const cardCount = db.prepare('SELECT COUNT(*) c FROM cards').get().c
  console.log('notes:', noteCount, 'cards:', cardCount)
  const sample = db.prepare('SELECT flds, csum, sfld FROM notes LIMIT 2').all()
  sample.forEach((n) => console.log('note flds:', n.flds.split('\x1f').join(' | '), '| csum:', n.csum))
  const cards = db.prepare('SELECT type, queue, due, ivl, factor, reps FROM cards LIMIT 3').all()
  console.log('sample cards:', JSON.stringify(cards))

  /* ---- 媒体包校验 ---- */
  const mediaRaw = zip.readFile('media')
  let mediaMap = {}
  try {
    mediaMap = JSON.parse(mediaRaw ? mediaRaw.toString('utf8') : '{}')
  } catch (e) {
    console.log('MEDIA_BAD_JSON')
  }
  const mediaNames = Object.values(mediaMap)
  console.log('media index:', JSON.stringify(mediaMap))
  let mediaOk = 0
  for (const [idx, name] of Object.entries(mediaMap)) {
    const entry = zip.getEntry(idx)
    if (!entry) {
      console.log('MEDIA_MISSING_ENTRY', idx, name)
      continue
    }
    const buf = entry.getData()
    const isJpg = buf[0] === 0xff && buf[1] === 0xd8
    const isPng = buf[0] === 0x89 && buf[1] === 0x50
    console.log('media file:', idx, '->', name, buf.length + 'B', isJpg ? 'jpeg' : isPng ? 'png' : 'unknown')
    if (buf.length > 0) mediaOk += 1
  }
  // 字段里引用的图片必须都在 media 索引里
  const allNotes = db.prepare('SELECT flds FROM notes').all()
  const refs = new Set()
  for (const n of allNotes) {
    const re = /<img[^>]+src="([^"]+)"/g
    let m
    while ((m = re.exec(n.flds))) refs.add(m[1])
  }
  const unresolved = [...refs].filter((r) => !mediaNames.includes(r))
  console.log('img refs in fields:', refs.size, 'unresolved:', unresolved.length)
  console.log('MEDIA_SUMMARY', mediaNames.length, 'files,', mediaOk, 'ok,', unresolved.length, 'unresolved')
  db.close()
  fs.rmSync(tmp, { recursive: true, force: true })
  app.exit(0)
})
