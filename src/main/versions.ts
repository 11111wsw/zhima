import { getDb } from './db'

const WRITABLE = new Set([
  'deck_id',
  'front',
  'back',
  'example',
  'source_pdf_id',
  'source_page',
  'source_title',
  'tags',
  'due_at',
  'interval_days',
  'ease',
  'reps',
  'lapses',
  'state',
  'card_type',
  'type_version',
  'payload',
  'media_id',
  'entity_id',
  'stability',
  'difficulty',
  'algorithm_version',
  'last_review_at',
  'deleted_at',
  'suspend',
  'updated_at'
])

export function newBatchId(prefix = 'batch'): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

export function captureCard(cardId: number): string | null {
  const row = getDb().prepare('SELECT * FROM cards WHERE id = ?').get(cardId) as any
  return row ? JSON.stringify(row) : null
}

function nextVersionNo(cardId: number): number {
  const row = getDb()
    .prepare('SELECT COALESCE(MAX(version_no), 0) AS n FROM card_versions WHERE card_id = ?')
    .get(cardId) as any
  return (row.n || 0) + 1
}

/** 变更后调用：把「改动前」与「改动后」两份快照都留档 */
export function recordChange(
  cardId: number,
  kind: 'create' | 'update' | 'delete' | 'rollback' | 'review' | 'batch',
  beforeJson: string | null,
  batchId = ''
): void {
  const after = captureCard(cardId)
  if (!after) return
  getDb()
    .prepare(
      `INSERT INTO card_versions (card_id, version_no, change_kind, batch_id, snapshot, prev_snapshot, created_at)
       VALUES (?,?,?,?,?,?,?)`
    )
    .run(cardId, nextVersionNo(cardId), kind, batchId, after, beforeJson || '', Date.now())
}

/** 硬删除前留档：卡片行已经不在了，靠 snapshot 重建 */
export function recordDelete(cardId: number, snapshotJson: string, batchId = ''): void {
  if (!snapshotJson) return
  getDb()
    .prepare(
      `INSERT INTO card_versions (card_id, version_no, change_kind, batch_id, snapshot, prev_snapshot, created_at)
       VALUES (?,?,?,?,?,?,?)`
    )
    .run(cardId, nextVersionNo(cardId), 'delete', batchId, snapshotJson, snapshotJson, Date.now())
}

/** 最近被删除、且当前已不存在的卡片（可从版本历史找回） */
export function listDeletedCards(limit = 50): any[] {
  const rows = getDb()
    .prepare(
      `SELECT v.card_id, MAX(v.created_at) AS at, MAX(v.batch_id) AS batch_id
       FROM card_versions v
       LEFT JOIN cards c ON c.id = v.card_id
       WHERE v.change_kind = 'delete' AND c.id IS NULL
       GROUP BY v.card_id ORDER BY at DESC LIMIT ?`
    )
    .all(limit) as any[]
  return rows.map((r) => {
    const snap = getDb()
      .prepare("SELECT snapshot FROM card_versions WHERE card_id = ? AND change_kind = 'delete' ORDER BY id DESC LIMIT 1")
      .get(r.card_id) as any
    const s = safeParse(snap?.snapshot)
    return {
      cardId: r.card_id,
      at: r.at,
      batchId: r.batch_id,
      front: s?.front ?? `#${r.card_id}`,
      back: s?.back ?? ''
    }
  })
}

export function listVersions(cardId: number): any[] {
  const rows = getDb()
    .prepare(
      `SELECT id, card_id, version_no, change_kind, batch_id, snapshot, prev_snapshot, created_at
       FROM card_versions WHERE card_id = ? ORDER BY version_no DESC`
    )
    .all(cardId) as any[]
  return rows.map((r) => ({
    id: r.id,
    version_no: r.version_no,
    change_kind: r.change_kind,
    batch_id: r.batch_id,
    created_at: r.created_at,
    snapshot: safeParse(r.snapshot),
    prev_snapshot: safeParse(r.prev_snapshot)
  }))
}

function safeParse(text: string): any {
  try {
    return text ? JSON.parse(text) : null
  } catch {
    return null
  }
}

function applySnapshot(cardId: number, snap: any): boolean {
  if (!snap || typeof snap !== 'object') return false
  const keys = Object.keys(snap).filter((k) => WRITABLE.has(k))
  if (!keys.length) return false
  const db = getDb()
  const exists = db.prepare('SELECT 1 FROM cards WHERE id = ?').get(cardId)
  if (!exists) {
    // 卡片已被硬删除：整行重建
    const cols = Object.keys(snap).filter((k) => k !== 'id')
    const placeholders = cols.map(() => '?').join(',')
    db.prepare(`INSERT INTO cards (id, ${cols.join(',')}) VALUES (?, ${placeholders})`).run(
      cardId,
      ...cols.map((c) => snap[c])
    )
    return true
  }
  const sets = keys.map((k) => `${k} = ?`).join(', ')
  db.prepare(`UPDATE cards SET ${sets} WHERE id = ?`).run(...keys.map((k) => snap[k]), cardId)
  return true
}

/** 回滚到某个历史版本（把该版本的「改动后」状态写回） */
export function rollbackTo(cardId: number, versionId: number): boolean {
  const row = getDb()
    .prepare('SELECT snapshot FROM card_versions WHERE id = ? AND card_id = ?')
    .get(versionId, cardId) as any
  if (!row) return false
  const before = captureCard(cardId)
  const ok = applySnapshot(cardId, safeParse(row.snapshot))
  if (ok) recordChange(cardId, 'rollback', before)
  return ok
}

/** 整批撤销：把这一批里每张卡恢复到各自「改动前」的状态 */
export function undoBatch(batchId: string): { restored: number; skipped: number } {
  const db = getDb()
  const rows = db
    .prepare('SELECT * FROM card_versions WHERE batch_id = ? ORDER BY version_no DESC')
    .all(batchId) as any[]
  let restored = 0
  let skipped = 0
  const tx = db.transaction(() => {
    const seen = new Set<number>()
    for (const r of rows) {
      if (seen.has(r.card_id)) continue
      seen.add(r.card_id)
      const prev = safeParse(r.prev_snapshot)
      if (!prev) {
        // 本批「新建」的卡没有前置状态：撤销 = 删掉它（仍留档可找回）
        const before = captureCard(r.card_id)
        if (before) {
          db.prepare('DELETE FROM cards WHERE id = ?').run(r.card_id)
          recordDelete(r.card_id, before, `${batchId}-undo`)
          restored += 1
        } else {
          skipped += 1
        }
        continue
      }
      const before = captureCard(r.card_id)
      if (applySnapshot(r.card_id, prev)) {
        recordChange(r.card_id, 'rollback', before, `${batchId}-undo`)
        restored += 1
      } else {
        skipped += 1
      }
    }
  })
  tx()
  return { restored, skipped }
}

export function listRecentBatches(limit = 20): any[] {
  const rows = getDb()
    .prepare(
      `SELECT batch_id, MIN(created_at) AS at, COUNT(*) AS n, MIN(change_kind) AS kind
       FROM card_versions WHERE batch_id <> '' AND batch_id NOT LIKE '%-undo'
       GROUP BY batch_id ORDER BY at DESC LIMIT ?`
    )
    .all(limit) as any[]
  return rows.map((r) => ({ batch_id: r.batch_id, at: r.at, count: r.n, kind: r.kind }))
}
