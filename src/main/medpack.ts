import AdmZip from 'adm-zip'
import fs from 'fs'
import path from 'path'
import { createHash } from 'crypto'
import { getDb } from './db'
import { entityAliases, reindexEntityIds } from './terms'
import { buildKeySet, cardKey } from './cardDedupe'

/**
 * 28 · 共享牌组（.medpack）。
 *
 * 版权边界（第一天就划清）：
 *   可以传：自己写的卡片、自己的注解、出处引用（短引文）
 *   ✗ 不传：原文文件本身（PDF 不在包里）
 *
 * 包结构（本质是 zip）：
 *   manifest.json   { version, name, author, created_at, card_count, schema_version }
 *   cards.jsonl     每行一张卡
 *   entities.json   用到的术语别名表（接收方合并归一）
 *   media/          自己的图
 *   checksums.txt   逐文件 sha1 完整性校验
 */

export class MedpackError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

const SCHEMA_VERSION = 1

function sha1(buf: Buffer | string): string {
  return createHash('sha1').update(buf).digest('hex')
}

export interface MedpackCard {
  front: string
  back: string
  example: string
  card_type: string
  payload: string
  tags: string
  entity_id: string | null
  /** 出处引用（短引文 + 位置），不含原文 */
  source: { title: string; page: number | null; quote: string }
  /** 卡片内容哈希，用于接收方判重 */
  checksum: string
  media: string | null
}

export interface MedpackManifest {
  version: number
  schema_version: number
  name: string
  author: string
  created_at: number
  card_count: number
  media_count: number
}

/* ------------------------------- 导出 ------------------------------- */

export function exportMedpack(opts: {
  deckId: number
  name: string
  author: string
  outPath: string
  /** 是否带上自己的图（默认带） */
  includeMedia?: boolean
}): { ok: boolean; path: string; cardCount: number; mediaCount: number; skipped: string[] } {
  const db = getDb()
  const deck = db.prepare('SELECT id, name FROM decks WHERE id = ?').get(opts.deckId) as any
  if (!deck) throw new MedpackError('NO_DECK', '找不到这个牌组')

  const rows = db
    .prepare(
      `SELECT id, front, back, COALESCE(example,'') AS example, COALESCE(card_type,'basic') AS card_type,
              COALESCE(payload,'') AS payload, COALESCE(tags,'') AS tags, entity_id,
              COALESCE(source_title,'') AS source_title, source_page, COALESCE(media_id, NULL) AS media_id
       FROM cards WHERE deck_id = ? AND deleted_at IS NULL ORDER BY id`
    )
    .all(opts.deckId) as any[]

  const zip = new AdmZip()
  const skipped: string[] = []
  const lines: string[] = []
  const mediaEntries: { name: string; buf: Buffer }[] = []
  const usedEntities = new Set<string>()

  // 出处引用：优先用卡片已有的 example / source_quote（短引文），绝不打包原文
  for (const r of rows) {
    let mediaName: string | null = null
    if (r.media_id && opts.includeMedia !== false) {
      const m = db.prepare('SELECT path, mime FROM media WHERE id = ?').get(r.media_id) as any
      if (m?.path && fs.existsSync(m.path)) {
        const ext = path.extname(m.path) || '.jpg'
        mediaName = `media/m${r.media_id}${ext}`
        const buf = fs.readFileSync(m.path)
        if (!mediaEntries.some((x) => x.name === mediaName)) mediaEntries.push({ name: mediaName, buf })
      } else {
        skipped.push(`#${r.id} 的图片文件缺失，已跳过图（卡片仍在）`)
      }
    }
    const card: MedpackCard = {
      front: r.front,
      back: r.back,
      example: r.example,
      card_type: r.card_type,
      payload: r.payload,
      tags: r.tags,
      entity_id: r.entity_id,
      // 只存短引文与页码，不存原文
      source: {
        title: r.source_title || '',
        page: r.source_page ?? null,
        quote: String(r.example || '').slice(0, 120)
      },
      checksum: sha1(`${r.front}\u0000${r.back}`).slice(0, 16),
      media: mediaName
    }
    if (r.entity_id) usedEntities.add(String(r.entity_id))
    lines.push(JSON.stringify(card))
  }

  const manifest: MedpackManifest = {
    version: 1,
    schema_version: SCHEMA_VERSION,
    name: opts.name || deck.name,
    author: opts.author || '',
    created_at: Date.now(),
    card_count: lines.length,
    media_count: mediaEntries.length
  }

  // 术语别名表（接收方据此合并归一）
  const entities: Record<string, string[]> = {}
  for (const canonical of usedEntities) {
    const row = db.prepare('SELECT id FROM terms WHERE canonical = ?').get(canonical) as any
    if (row) entities[canonical] = entityAliases(row.id)
  }

  zip.addFile('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2), 'utf-8'))
  zip.addFile('cards.jsonl', Buffer.from(lines.join('\n'), 'utf-8'))
  zip.addFile('entities.json', Buffer.from(JSON.stringify(entities, null, 2), 'utf-8'))
  for (const m of mediaEntries) zip.addFile(m.name, m.buf)

  // 完整性校验
  const checks: string[] = []
  for (const e of zip.getEntries()) {
    if (e.entryName === 'checksums.txt') continue
    checks.push(`${sha1(e.getData())}  ${e.entryName}`)
  }
  zip.addFile('checksums.txt', Buffer.from(checks.join('\n'), 'utf-8'))

  fs.mkdirSync(path.dirname(opts.outPath), { recursive: true })
  zip.writeZip(opts.outPath)
  return { ok: true, path: opts.outPath, cardCount: lines.length, mediaCount: mediaEntries.length, skipped }
}

/* ------------------------------- 预览 ------------------------------- */

export interface MedpackPreview {
  manifest: MedpackManifest
  cards: number
  chapters: { chapter: string; count: number }[]
  withMedia: number
  withSourceButNoPdf: number
  duplicateInLibrary: number
  entities: number
  /** 同一 checksum 但内容不同的冲突（包里自带冲突） */
  internalConflicts: number
  valid: boolean
  problems: string[]
}

export function inspectMedpack(file: string): MedpackPreview {
  const problems: string[] = []
  let zip: AdmZip
  try {
    zip = new AdmZip(file)
  } catch (e: any) {
    throw new MedpackError('BAD_ZIP', `这个文件不是有效的 .medpack（zip）包：${String(e?.message || e)}`)
  }
  const entry = (n: string) => zip.getEntry(n)
  const manifestEntry = entry('manifest.json')
  const cardsEntry = entry('cards.jsonl')
  if (!manifestEntry || !cardsEntry) {
    throw new MedpackError('BAD_STRUCTURE', '包里缺少 manifest.json 或 cards.jsonl，拒绝导入（不做「尽力导入」）')
  }
  let manifest: MedpackManifest
  try {
    manifest = JSON.parse(manifestEntry.getData().toString('utf-8'))
  } catch {
    throw new MedpackError('BAD_MANIFEST', 'manifest.json 不是合法 JSON，拒绝导入')
  }
  if (!manifest.schema_version || manifest.schema_version > SCHEMA_VERSION) {
    throw new MedpackError(
      'SCHEMA_TOO_NEW',
      `这个包的格式版本是 ${manifest.schema_version}，比当前程序支持的 ${SCHEMA_VERSION} 更新，请先升级程序`
    )
  }

  // 完整性校验
  const checksEntry = entry('checksums.txt')
  if (checksEntry) {
    const lines = checksEntry.getData().toString('utf-8').split('\n').filter(Boolean)
    for (const line of lines) {
      const [hash, name] = line.split(/\s{2}/)
      const e = entry(name)
      if (!e) {
        problems.push(`校验失败：包里声明了 ${name} 但文件不存在`)
        continue
      }
      if (sha1(e.getData()) !== hash) problems.push(`校验失败：${name} 内容与校验值不符`)
    }
  } else {
    problems.push('包里没有 checksums.txt，无法校验完整性')
  }

  const cards: MedpackCard[] = cardsEntry
    .getData()
    .toString('utf-8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l))

  const byChapter = new Map<string, number>()
  for (const c of cards) {
    const ch = c.source?.title || '未分类'
    byChapter.set(ch, (byChapter.get(ch) || 0) + 1)
  }

  // 与本地库比对：内容哈希判重
  const db = getDb()
  const localSums = new Set(
    (db.prepare("SELECT front, back FROM cards WHERE deleted_at IS NULL").all() as any[]).map((r) =>
      sha1(`${r.front}\u0000${r.back}`).slice(0, 16)
    )
  )
  const dup = cards.filter((c) => localSums.has(c.checksum)).length

  // 包内自带的同一 checksum 冲突
  const sumSeen = new Map<string, number>()
  for (const c of cards) sumSeen.set(c.checksum, (sumSeen.get(c.checksum) || 0) + 1)
  const internalConflicts = [...sumSeen.values()].filter((n) => n > 1).length

  const withSourceButNoPdf = cards.filter((c) => c.source?.title && c.source?.page).length

  return {
    manifest,
    cards: cards.length,
    chapters: [...byChapter.entries()].map(([chapter, count]) => ({ chapter, count })),
    withMedia: cards.filter((c) => c.media).length,
    withSourceButNoPdf,
    duplicateInLibrary: dup,
    entities: Object.keys(JSON.parse(entry('entities.json')?.getData().toString('utf-8') || '{}')).length,
    internalConflicts,
    valid: problems.length === 0,
    problems
  }
}

/* ------------------------------- 导入 ------------------------------- */

export interface ImportMedpackResult {
  ok: boolean
  added: number
  skippedDuplicate: number
  conflicts: { front: string; localId: number }[]
  entitiesMerged: number
  mediaRestored: number
  author: string
  report: string[]
}

export function importMedpack(
  file: string,
  opts: { deckId: number; chapters?: string[]; preview: MedpackPreview }
): ImportMedpackResult {
  const preview = opts.preview
  if (!preview.valid) {
    throw new MedpackError('INVALID_PACK', `包校验不通过：${preview.problems[0] || '未知问题'}`)
  }
  const zip = new AdmZip(file)
  const raw = JSON.parse(zip.getEntry('manifest.json')!.getData().toString('utf-8')) as MedpackManifest
  const cards: MedpackCard[] = zip
    .getEntry('cards.jsonl')!
    .getData()
    .toString('utf-8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l))

  const pick = opts.chapters?.length
    ? cards.filter((c) => opts.chapters!.includes(c.source?.title || '未分类'))
    : cards

  const db = getDb()
  const now = Date.now()
  const report: string[] = []
  // 归一化后的内容键：同一个包导两次、或者两个包里有一模一样的卡，都会跳过
  const existingKeys = buildKeySet(db)
  const conflicts: { front: string; localId: number }[] = []
  let added = 0
  let skipped = 0
  let mediaRestored = 0

  // 合并术语别名（接收方据此也能搜到原名）
  let entitiesMerged = 0
  try {
    const ents: Record<string, string[]> = JSON.parse(
      zip.getEntry('entities.json')?.getData().toString('utf-8') || '{}'
    )
    for (const [canonical, aliases] of Object.entries(ents)) {
      const row = db.prepare('SELECT id FROM terms WHERE canonical = ?').get(canonical) as any
      const id = row
        ? row.id
        : Number(db.prepare('INSERT INTO terms (canonical, created_at) VALUES (?,?)').run(canonical, now).lastInsertRowid)
      const ins = db.prepare('INSERT OR IGNORE INTO term_aliases (term_id, alias) VALUES (?,?)')
      for (const a of [canonical, ...aliases]) {
        if (a?.trim()) {
          const r = ins.run(id, a.trim())
          entitiesMerged += r.changes
        }
      }
    }
    // 术语表变了，重算一次实体归属
    reindexEntityIds()
  } catch {
    report.push('术语别名表合并失败（不影响卡片导入）')
  }

  const insCard = db.prepare(
    `INSERT INTO cards (deck_id, front, back, example, source_pdf_id, source_page, source_title, tags,
       due_at, interval_days, ease, reps, lapses, state, created_at, updated_at,
       card_type, type_version, payload, media_id, entity_id, stability, difficulty, algorithm_version, shared_author)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  )

  const tx = db.transaction(() => {
    for (const c of pick) {
      const sum = c.checksum || sha1(`${c.front}\u0000${c.back}`).slice(0, 16)
      // 判重：归一化后正反面都一致 → 跳过（原文完全相同或只差空格/标点/全半角）
      const key = cardKey(c.front || '', c.back || '')
      if (existingKeys.has(key)) {
        skipped += 1
        continue
      }
      existingKeys.add(key)
      // 版本冲突：同一 checksum 但内容不同（包内 break 成了不同内容）→ 保留两份并标记
      const sameSumDiff = db
        .prepare("SELECT id, front FROM cards WHERE deleted_at IS NULL AND payload LIKE ? LIMIT 1")
        .get(`%"medChecksum":"${sum}"%`) as any
      if (sameSumDiff) conflicts.push({ front: c.front, localId: sameSumDiff.id })

      let mediaId: number | null = null
      if (c.media) {
        const e = zip.getEntry(c.media)
        if (e) {
          const buf = e.getData()
          const dir = path.join(require('./config').MEDIA_DIR)
          fs.mkdirSync(dir, { recursive: true })
          const ext = path.extname(c.media) || '.jpg'
          const saved = path.join(dir, `${sha1(buf).slice(0, 16)}${ext}`)
          if (!fs.existsSync(saved)) fs.writeFileSync(saved, buf)
          const m = db
            .prepare('INSERT INTO media (path, mime, width, height, bytes, created_at) VALUES (?,?,?,?,?,?)')
            .run(saved, ext === '.png' ? 'image/png' : 'image/jpeg', 0, 0, buf.length, now)
          mediaId = Number(m.lastInsertRowid)
          mediaRestored += 1
        }
      }

      // 来源：接收方可能没有那本书 → 标为「未绑定原文」，source_pdf_id 留空
      insCard.run(
        opts.deckId,
        c.front,
        c.back,
        c.example || '',
        null,
        c.source?.page ?? null,
        c.source?.title || '',
        c.tags || '',
        now,
        0,
        2.5,
        0,
        0,
        'new',
        now,
        now,
        c.card_type || 'basic',
        1,
        c.payload || '{}',
        mediaId,
        c.entity_id || null,
        null,
        null,
        'fsrs-4.5',
        preview.manifest.author || ''
      )
      added += 1
    }
  })
  tx()

  db.prepare(
    `INSERT INTO medpack_imports (name, author, card_count, skipped, conflicts, chapters, deck_id, created_at)
     VALUES (?,?,?,?,?,?,?,?)`
  ).run(
    preview.manifest.name,
    preview.manifest.author || '',
    added,
    skipped,
    conflicts.length,
    JSON.stringify(opts.chapters || []),
    opts.deckId,
    now
  )

  if (skipped) report.push(`跳过 ${skipped} 张重复卡（内容完全一致）`)
  if (mediaRestored) report.push(`恢复 ${mediaRestored} 张图片`)
  if (entitiesMerged) report.push(`合并 ${entitiesMerged} 条术语别名`)
  if (conflicts.length) report.push(`发现 ${conflicts.length} 处冲突：本地已有内容相近的卡，两份都保留了，请在牌组里自行取舍`)
  if (preview.manifest.author) report.push(`原作者：${preview.manifest.author}（已写入每张卡，不会被覆盖）`)

  return {
    ok: true,
    added,
    skippedDuplicate: skipped,
    conflicts,
    entitiesMerged,
    mediaRestored,
    author: preview.manifest.author || '',
    report
  }
}

/** 事后绑定：接收方后来拿到那本书了，把「未绑定」的卡按页重新指到新导入的 PDF */
export function rebindSource(deckId: number, pdfId: number): { rebound: number; skipped: number } {
  const db = getDb()
  const rows = db
    .prepare(
      `SELECT id, source_page, source_title FROM cards
       WHERE deck_id = ? AND deleted_at IS NULL AND (source_pdf_id IS NULL OR source_pdf_id = 0)`
    )
    .all(deckId) as any[]
  const upd = db.prepare('UPDATE cards SET source_pdf_id = ?, updated_at = ? WHERE id = ?')
  let rebound = 0
  let skipped = 0
  const now = Date.now()
  for (const r of rows) {
    // 只在页码落在该 PDF 范围内时才绑（避免错绑）
    const maxPage = (db.prepare('SELECT MAX(page_no) AS m FROM pdf_pages WHERE pdf_id = ?').get(pdfId) as any)?.m || 0
    if (r.source_page && r.source_page >= 1 && r.source_page <= maxPage) {
      upd.run(pdfId, now, r.id)
      rebound += 1
    } else {
      skipped += 1
    }
  }
  return { rebound, skipped }
}
