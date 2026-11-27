import { getDb } from './db'

export interface EntityHit {
  id: number
  canonical: string
  alias: string
}

let cache: { alias: string; id: number; canonical: string }[] | null = null

function load(): { alias: string; id: number; canonical: string }[] {
  if (cache) return cache
  const db = getDb()
  const rows = db
    .prepare(
      `SELECT a.alias AS alias, t.id AS id, t.canonical AS canonical
       FROM term_aliases a JOIN terms t ON t.id = a.term_id`
    )
    .all() as any[]
  cache = rows.map((r) => ({ alias: String(r.alias), id: r.id, canonical: r.canonical }))
  cache.sort((a, b) => b.alias.length - a.alias.length)
  return cache
}

export function invalidateTermCache(): void {
  cache = null
}

/** 术语归一：文本里最长的已知别名命中哪个标准词 */
export function resolveEntity(text: string): EntityHit | null {
  const t = text.toLowerCase()
  for (const row of load()) {
    if (row.alias.length >= 2 && t.includes(row.alias.toLowerCase())) {
      return { id: row.id, canonical: row.canonical, alias: row.alias }
    }
  }
  return null
}

export function listTerms(): { id: number; canonical: string; aliases: string[] }[] {
  const db = getDb()
  const terms = db.prepare('SELECT id, canonical FROM terms ORDER BY canonical').all() as any[]
  const aliases = db.prepare('SELECT term_id, alias FROM term_aliases').all() as any[]
  const map = new Map<number, string[]>()
  for (const a of aliases) {
    const arr = map.get(a.term_id) || []
    arr.push(a.alias)
    map.set(a.term_id, arr)
  }
  return terms.map((t) => ({ id: t.id, canonical: t.canonical, aliases: map.get(t.id) || [] }))
}

export function addTerm(canonical: string, aliases: string[]): number {
  const db = getDb()
  const now = Date.now()
  const existing = db.prepare('SELECT id FROM terms WHERE canonical = ?').get(canonical) as any
  const id = existing
    ? existing.id
    : Number(db.prepare('INSERT INTO terms (canonical, created_at) VALUES (?,?)').run(canonical, now).lastInsertRowid)
  const ins = db.prepare('INSERT OR IGNORE INTO term_aliases (term_id, alias) VALUES (?,?)')
  for (const a of [canonical, ...aliases]) if (a.trim()) ins.run(id, a.trim())
  invalidateTermCache()
  return id
}

/* ---------------- L1 术语归一：检索 / 编辑 / 合并 / 回溯 ---------------- */

export interface TermsRow {
  id: number
  canonical: string
  aliases: string[]
  cardCount: number
}

/** 实体的全部写法（含标准名本身） */
export function entityAliases(entityId: number): string[] {
  const db = getDb()
  const rows = db.prepare('SELECT alias FROM term_aliases WHERE term_id = ?').all(entityId) as any[]
  return rows.map((r) => String(r.alias))
}

/** 归一表列表：带命中卡数，支持按关键词过滤（匹配标准名或任一别名） */
export function listTermsWithCounts(keyword = ''): TermsRow[] {
  const db = getDb()
  const kw = keyword.trim().toLowerCase()
  const terms = db.prepare('SELECT id, canonical FROM terms ORDER BY canonical').all() as any[]
  const aliases = db.prepare('SELECT term_id, alias FROM term_aliases').all() as any[]
  const map = new Map<number, string[]>()
  for (const a of aliases) {
    const arr = map.get(a.term_id) || []
    arr.push(String(a.alias))
    map.set(a.term_id, arr)
  }
  const all = terms.map((t) => ({ id: t.id, canonical: t.canonical, aliases: map.get(t.id) || [] }))
  const withCount = all.map((t) => ({
    ...t,
    cardCount: countCardsByAliases(t.aliases)
  }))
  if (!kw) return withCount
  return withCount.filter(
    (t) => t.canonical.toLowerCase().includes(kw) || t.aliases.some((a) => a.toLowerCase().includes(kw))
  )
}

function countCardsByAliases(aliases: string[]): number {
  const list = aliases.filter((a) => a.trim().length >= 2)
  if (!list.length) return 0
  const db = getDb()
  const where = list.map(() => '(lower(c.front) LIKE ? OR lower(c.back) LIKE ?)').join(' OR ')
  const params: string[] = []
  for (const a of list) {
    const p = `%${a.toLowerCase()}%`
    params.push(p, p)
  }
  const row = db
    .prepare(`SELECT COUNT(*) AS c FROM cards c WHERE c.deleted_at IS NULL AND (${where})`)
    .get(...params) as { c: number }
  return row.c
}

/**
 * 按术语检索卡：先归一（"心梗" → 急性心肌梗死），再把该实体的**所有别名**一起搜。
 * 这是"输入心梗能搜出写了 AMI / 心肌梗死的卡"的实现。
 */
export function searchCardsByTerm(keyword: string, limit = 200): {
  entity: EntityHit | null
  matchedAliases: string[]
  cards: any[]
} {
  const raw = keyword.trim()
  if (!raw) return { entity: null, matchedAliases: [], cards: [] }
  const db = getDb()
  const hit = resolveEntity(raw)
  const aliases = hit ? entityAliases(hit.id) : []
  // 支持直接输入某个别名（表里没有但库里可能写着）
  const list = (aliases.length ? aliases : [raw]).filter((a) => a.trim().length >= 2)
  if (!list.length) return { entity: hit, matchedAliases: [], cards: [] }

  const where = list.map(() => '(lower(c.front) LIKE ? OR lower(c.back) LIKE ? OR lower(c.tags) LIKE ?)').join(' OR ')
  const params: string[] = []
  for (const a of list) {
    const p = `%${a.toLowerCase()}%`
    params.push(p, p, p)
  }
  const cards = db
    .prepare(
      `SELECT c.id, c.front, c.back, c.deck_id, c.entity_id, c.lapses, c.tags
       FROM cards c
       WHERE c.deleted_at IS NULL AND (${where})
       ORDER BY c.lapses DESC, c.id ASC
       LIMIT ?`
    )
    .all(...params, limit) as any[]
  return { entity: hit, matchedAliases: list, cards }
}

export function renameTerm(id: number, canonical: string): boolean {
  const name = canonical.trim()
  if (!name) return false
  const db = getDb()
  db.prepare('UPDATE terms SET canonical = ? WHERE id = ?').run(name, id)
  db.prepare('INSERT OR IGNORE INTO term_aliases (term_id, alias) VALUES (?,?)').run(id, name)
  invalidateTermCache()
  return true
}

export function addAlias(id: number, alias: string): boolean {
  const a = alias.trim()
  if (!a) return false
  getDb().prepare('INSERT OR IGNORE INTO term_aliases (term_id, alias) VALUES (?,?)').run(id, a)
  invalidateTermCache()
  return true
}

export function removeAlias(id: number, alias: string): boolean {
  getDb().prepare('DELETE FROM term_aliases WHERE term_id = ? AND alias = ?').run(id, alias)
  invalidateTermCache()
  return true
}

export function deleteTerm(id: number): boolean {
  const db = getDb()
  db.prepare('DELETE FROM term_aliases WHERE term_id = ?').run(id)
  db.prepare('DELETE FROM terms WHERE id = ?').run(id)
  invalidateTermCache()
  return true
}

/**
 * 合并两个实体：from 的别名全部并到 to，并回填这些卡片的 entity_id。
 * 不做自动合并（医学里相似≠相同），只允许用户手动指定。
 */
export function mergeTerms(fromId: number, toId: number): { movedAliases: number; relinked: number } {
  if (fromId === toId) return { movedAliases: 0, relinked: 0 }
  const db = getDb()
  const to = db.prepare('SELECT canonical FROM terms WHERE id = ?').get(toId) as any
  if (!to) return { movedAliases: 0, relinked: 0 }
  const from = db.prepare('SELECT canonical FROM terms WHERE id = ?').get(fromId) as any
  if (!from) return { movedAliases: 0, relinked: 0 }

  const aliases = entityAliases(fromId)
  let moved = 0
  const ins = db.prepare('INSERT OR IGNORE INTO term_aliases (term_id, alias) VALUES (?,?)')
  for (const a of [...aliases, from.canonical]) {
    if (a.trim()) {
      const r = ins.run(toId, a.trim())
      moved += r.changes
    }
  }
  db.prepare('DELETE FROM term_aliases WHERE term_id = ?').run(fromId)
  db.prepare('DELETE FROM terms WHERE id = ?').run(fromId)
  invalidateTermCache()
  const relinked = reindexEntityIds()
  return { movedAliases: moved, relinked }
}

/**
 * 回溯：按当前归一表重算所有卡片的 entity_id。
 * 归一不改变卡片原文，只更新这一个字段。
 */
export function reindexEntityIds(): number {
  const db = getDb()
  const rows = db
    .prepare("SELECT id, front, back FROM cards WHERE deleted_at IS NULL AND card_type <> 'audio'")
    .all() as any[]
  const upd = db.prepare('UPDATE cards SET entity_id = ? WHERE id = ?')
  let n = 0
  const tx = db.transaction(() => {
    for (const c of rows) {
      const hit = resolveEntity(`${c.front || ''} ${c.back || ''}`)
      const next = hit?.canonical || null
      const cur = (db.prepare('SELECT entity_id FROM cards WHERE id = ?').get(c.id) as any)?.entity_id ?? null
      if (cur !== next) {
        upd.run(next, c.id)
        n += 1
      }
    }
  })
  tx()
  return n
}
