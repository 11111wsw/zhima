import { getDb } from './db'

export interface SmartFilter {
  tags?: string[]
  sourcePdfId?: number | null
  nodeId?: number | null
  minLapses?: number | null
  minDifficulty?: number | null
  maxDifficulty?: number | null
  createdAfter?: number | null
  state?: string | null
  hasImage?: boolean | null
  keyword?: string | null
  limit?: number
}

export interface SmartDeckRow {
  id: number
  name: string
  filter: SmartFilter
  created_at: number
  count?: number
}

function parseFilter(text: string): SmartFilter {
  try {
    return JSON.parse(text || '{}') as SmartFilter
  } catch {
    return {}
  }
}

/** 智能牌组 = 保存下来的查询，运行时动态求值（不是手动选卡） */
export function buildWhere(filter: SmartFilter): { where: string; params: any[] } {
  const where: string[] = ['c.deleted_at IS NULL']
  const params: any[] = []

  if (filter.tags && filter.tags.length) {
    for (const tag of filter.tags) {
      where.push('c.tags LIKE ?')
      params.push(`%${tag}%`)
    }
  }
  if (filter.sourcePdfId) {
    where.push('c.source_pdf_id = ?')
    params.push(filter.sourcePdfId)
  }
  if (filter.hasImage === true) where.push('c.media_id IS NOT NULL')
  if (filter.hasImage === false) where.push('c.media_id IS NULL')
  if (filter.nodeId) {
    where.push(
      `EXISTS (SELECT 1 FROM card_nodes cn JOIN nodes n ON n.id = cn.node_id
               WHERE cn.card_id = c.id AND n.path LIKE (SELECT path || '%' FROM nodes WHERE id = ?))`
    )
    params.push(filter.nodeId)
  }
  if (filter.minLapses != null && filter.minLapses > 0) {
    where.push('c.lapses >= ?')
    params.push(filter.minLapses)
  }
  if (filter.minDifficulty != null) {
    where.push('c.difficulty >= ?')
    params.push(filter.minDifficulty)
  }
  if (filter.maxDifficulty != null) {
    where.push('c.difficulty <= ?')
    params.push(filter.maxDifficulty)
  }
  if (filter.createdAfter) {
    where.push('c.created_at >= ?')
    params.push(filter.createdAfter)
  }
  if (filter.state) {
    where.push('c.state = ?')
    params.push(filter.state)
  }
  if (filter.keyword) {
    where.push('(c.front LIKE ? OR c.back LIKE ? OR c.tags LIKE ?)')
    const like = `%${filter.keyword}%`
    params.push(like, like, like)
  }

  return { where: where.join(' AND '), params }
}

export function buildQuery(filter: SmartFilter): { sql: string; params: any[] } {
  const { where, params } = buildWhere(filter)
  const sql = `SELECT c.* FROM cards c WHERE ${where}
               ORDER BY c.due_at ASC, c.id ASC LIMIT ?`
  return { sql, params: [...params, filter.limit ?? 2000] }
}

export function runSmartFilter(filter: SmartFilter): any[] {
  const db = getDb()
  const { sql, params } = buildQuery(filter)
  return db.prepare(sql).all(...params)
}

export function countSmartFilter(filter: SmartFilter): number {
  const db = getDb()
  const { sql, params } = buildQuery(filter)
  const rows = db.prepare(sql).all(...params)
  return rows.length
}

export function listSmartDecks(): SmartDeckRow[] {
  const db = getDb()
  const rows = db.prepare('SELECT * FROM smart_decks ORDER BY created_at ASC').all() as any[]
  return rows.map((r) => {
    const filter = parseFilter(r.filter)
    let count = 0
    try {
      count = countSmartFilter(filter)
    } catch {
      count = 0
    }
    return { id: r.id, name: r.name, filter, created_at: r.created_at, count }
  })
}

export function createSmartDeck(name: string, filter: SmartFilter): SmartDeckRow {
  const trimmed = String(name || '').trim()
  if (!trimmed) throw new Error('智能牌组名不能为空')
  const r = getDb()
    .prepare('INSERT INTO smart_decks (name, filter, created_at) VALUES (?,?,?)')
    .run(trimmed, JSON.stringify(filter || {}), Date.now())
  return { id: Number(r.lastInsertRowid), name: trimmed, filter, created_at: Date.now() }
}

export function updateSmartDeck(id: number, patch: { name?: string; filter?: SmartFilter }): boolean {
  const db = getDb()
  const cur = db.prepare('SELECT * FROM smart_decks WHERE id = ?').get(id) as any
  if (!cur) return false
  db.prepare('UPDATE smart_decks SET name = ?, filter = ? WHERE id = ?').run(
    patch.name ?? cur.name,
    JSON.stringify(patch.filter ?? parseFilter(cur.filter)),
    id
  )
  return true
}

export function deleteSmartDeck(id: number): boolean {
  getDb().prepare('DELETE FROM smart_decks WHERE id = ?').run(id)
  return true
}
