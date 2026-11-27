import { getDb } from './db'
import { activeCardWhere } from './scope'

export interface ErrorEventInput {
  cardId: number
  mode: string
  rating: string
  elapsedMs: number
  answerSnapshot?: string
  source?: string
  recurrence?: boolean
}

export function logErrorEvent(input: ErrorEventInput): number {
  const db = getDb()
  const node = db
    .prepare('SELECT node_id FROM card_nodes WHERE card_id = ? LIMIT 1')
    .get(input.cardId) as any
  const r = db
    .prepare(
      `INSERT INTO error_events (card_id, ts, mode, rating, elapsed_ms, answer_snapshot, source, recurrence, card_deleted, node_id)
       VALUES (?,?,?,?,?,?,?,?,?,?)`
    )
    .run(
      input.cardId,
      Date.now(),
      input.mode,
      input.rating,
      Math.max(0, Math.round(input.elapsedMs || 0)),
      input.answerSnapshot || '',
      input.source || '',
      input.recurrence ? 1 : 0,
      0,
      node?.node_id ?? null
    )
  return Number(r.lastInsertRowid)
}

export function manualAdd(cardId: number): boolean {
  const db = getDb()
  const card = db.prepare('SELECT id FROM cards WHERE id = ?').get(cardId) as any
  if (!card) return false
  const exists = db
    .prepare("SELECT 1 FROM error_events WHERE card_id = ? AND source = 'manual'")
    .get(cardId)
  if (exists) return true
  logErrorEvent({ cardId, mode: 'manual', rating: 'again', elapsedMs: 0, source: 'manual' })
  return true
}

export function removeManual(cardId: number): boolean {
  getDb().prepare("DELETE FROM error_events WHERE card_id = ? AND source = 'manual'").run(cardId)
  return true
}

/** 批量移出错题本：只删错误记录，卡片本身不动 */
export function removeBatch(cardIds: number[]): { removed: number } {
  const ids = (cardIds || []).map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0)
  if (!ids.length) return { removed: 0 }
  const db = getDb()
  const r = db
    .prepare(`DELETE FROM error_events WHERE card_id IN (${ids.map(() => '?').join(',')})`)
    .run(...ids)
  return { removed: Number(r.changes || 0) }
}

const cardJoin = `JOIN cards c ON c.id = e.card_id`

/** 视图 1：错得最多（降序） */
export function byCount(limit = 100): any[] {
  const db = getDb()
  return db
    .prepare(
      `SELECT e.card_id AS id, c.front, c.back, c.tags, c.deleted_at,
              COUNT(*) AS errors,
              SUM(e.recurrence) AS recurrences,
              MAX(e.ts) AS last_at,
              (SELECT answer_snapshot FROM error_events x WHERE x.card_id = e.card_id AND x.answer_snapshot <> ''
                 ORDER BY x.ts DESC LIMIT 1) AS last_answer
       FROM error_events e ${cardJoin}
       GROUP BY e.card_id ORDER BY errors DESC, last_at DESC LIMIT ?`
    )
    .all(limit) as any[]
}

/** 视图 2：最近错的 */
export function byTime(limit = 100): any[] {
  const db = getDb()
  return db
    .prepare(
      `SELECT e.id, e.card_id AS cardId, e.ts, e.mode, e.rating, e.elapsed_ms, e.answer_snapshot,
              e.recurrence, c.front, c.back, c.deleted_at
       FROM error_events e ${cardJoin} ORDER BY e.ts DESC LIMIT ?`
    )
    .all(limit) as any[]
}

/** 视图 3：按章节 */
export function byNode(limit = 50): any[] {
  const db = getDb()
  return db
    .prepare(
      `SELECT n.id AS nodeId, n.name, n.path, COUNT(*) AS errors,
              COUNT(DISTINCT e.card_id) AS cards, MAX(e.ts) AS last_at
       FROM error_events e
       JOIN card_nodes cn ON cn.card_id = e.card_id
       JOIN nodes n ON n.id = cn.node_id
       GROUP BY n.id ORDER BY errors DESC LIMIT ?`
    )
    .all(limit) as any[]
}

/** 视图 4：按标签（标签是空格分隔的字符串，这里在内存里展开） */
export function byTag(limit = 50): any[] {
  const db = getDb()
  const rows = db
    .prepare(`SELECT e.card_id, c.tags FROM error_events e ${cardJoin} WHERE c.tags <> ''`)
    .all() as any[]
  const map = new Map<string, { tag: string; errors: number; cards: Set<number> }>()
  for (const r of rows) {
    for (const tag of String(r.tags).split(/\s+/).filter(Boolean)) {
      const cur = map.get(tag) || { tag, errors: 0, cards: new Set<number>() }
      cur.errors += 1
      cur.cards.add(r.card_id)
      map.set(tag, cur)
    }
  }
  return [...map.values()]
    .map((v) => ({ tag: v.tag, errors: v.errors, cards: v.cards.size }))
    .sort((a, b) => b.errors - a.errors)
    .slice(0, limit)
}

/** 从错题本一键抽卡练（只抽还存在的卡） */
export function errorQueue(limit = 100): number[] {
  const db = getDb()
  const rows = db
    .prepare(
      `SELECT e.card_id AS id, COUNT(*) AS errors FROM error_events e
       JOIN cards c ON c.id = e.card_id
       WHERE ${activeCardWhere('c')}
       GROUP BY e.card_id ORDER BY errors DESC, MAX(e.ts) DESC LIMIT ?`
    )
    .all(limit) as any[]
  return rows.map((r) => r.id)
}

/**
 * 头部统计。必须和下面的列表用同一套筛选：
 * error_events 没有外键，删卡后历史行会留下来（30 条指向已不存在的卡），
 * 之前这里直接 COUNT(*) 全表，页头显示「34 次错 / 16 张卡」，
 * 列表里却只有 4 张 —— 数字对不上。
 */
export function stats(): { events: number; cards: number; recurrences: number } {
  const db = getDb()
  const base = `FROM error_events e JOIN cards c ON c.id = e.card_id WHERE ${activeCardWhere('c')}`
  const a = db.prepare(`SELECT COUNT(*) AS c ${base}`).get() as any
  const b = db.prepare(`SELECT COUNT(DISTINCT e.card_id) AS c ${base}`).get() as any
  const c = db.prepare(`SELECT COUNT(*) AS c ${base} AND e.recurrence = 1`).get() as any
  return { events: a.c, cards: b.c, recurrences: c.c }
}

/** 单卡错题详情：卡片正反面 + 全部错误事件（时间正序） */
export function cardDetail(cardId: number): {
  front: string
  back: string
  cardType: string
  errors: number
  events: { ts: number; mode: string; rating: string; elapsedMs: number; source: string; recurrence: boolean }[]
} | null {
  const db = getDb()
  const card = db
    .prepare('SELECT front, back, card_type FROM cards WHERE id = ? AND deleted_at IS NULL')
    .get(cardId) as any
  if (!card) return null
  const events = db
    .prepare(
      `SELECT ts, mode, rating, elapsed_ms, source, recurrence
       FROM error_events WHERE card_id = ? AND card_deleted = 0 ORDER BY ts ASC`
    )
    .all(cardId) as any[]
  return {
    front: card.front,
    back: card.back,
    cardType: card.card_type || 'basic',
    errors: events.length,
    events: events.map((e) => ({
      ts: e.ts,
      mode: e.mode,
      rating: e.rating,
      elapsedMs: e.elapsed_ms,
      source: e.source,
      recurrence: !!e.recurrence
    }))
  }
}
