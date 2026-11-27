const AdmZip = require('adm-zip')
const fs = require('fs')
const os = require('os')
const path = require('path')
const Database = require('better-sqlite3')

const file = process.argv.slice(2).find((a) => a.endsWith('.apkg')) || process.argv[2]
const { app } = require('electron')
const zip = new AdmZip(file)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apkg-diag-'))

const dbEntry = zip.getEntry('collection.anki2') || zip.getEntry('collection.anki21')
if (!dbEntry) {
  console.log('entries:', zip.getEntries().map((e) => e.entryName).slice(0, 20))
  process.exit(0)
}
const dbPath = path.join(tmp, 'c.db')
fs.writeFileSync(dbPath, dbEntry.getData())
const db = new Database(dbPath, { readonly: true })

const col = db.prepare('SELECT models FROM col LIMIT 1').get()
const models = JSON.parse(col.models)
console.log('=== 模型（note type）字段定义 ===')
for (const [id, m] of Object.entries(models)) {
  console.log(`模型 ${id} 「${m.name}」 flds = [${m.flds.map((f) => f.name).join(' | ')}]`)
  const tmpl = (m.tmpls || [])[0]
  if (tmpl) console.log(`  模板「${tmpl.name}」 正面用: ${tmpl.qfmt.replace(/<[^>]+>/g, '').trim().slice(0, 80)}`)
  if (tmpl) console.log(`  模板「${tmpl.name}」 背面用: ${tmpl.afmt.replace(/<[^>]+>/g, '').trim().slice(0, 120)}`)
}

console.log('\n=== 前 3 条笔记的原始字段 ===')
const notes = db.prepare('SELECT mid, flds, tags FROM notes LIMIT 3').all()
notes.forEach((n, i) => {
  const parts = String(n.flds).split('\x1f')
  console.log(`\n笔记 ${i + 1}:`)
  parts.forEach((p, j) => {
    const clean = p.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    console.log(`  [${j}] ${clean.slice(0, 120)}`)
  })
})
console.log('\n笔记总数:', db.prepare('SELECT COUNT(*) AS c FROM notes').get().c)
db.close()
fs.rmSync(tmp, { recursive: true, force: true })
setTimeout(() => app.exit(0), 50)
