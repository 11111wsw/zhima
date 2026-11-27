import { getDb } from './db'

/**
 * 收藏：用户把卡片收进自定义的「收藏组」。
 *
 * 设计取舍：
 *   - 组是纯用户概念，没有系统内置组，删光了就是空的
 *   - 同一张卡可以同时在多个组里
 *   - 删组只解散关系，卡片与复习进度完全不受影响
 *   - 卡片被删除时，fav_items 由外键级联清掉，不会留下孤儿
 */

export interface FavGroup {
  id: number
  name: string
  note: string
  count: number
  created_at: number
  updated_at: number
}

export interface FavItem {
  id: number
  card_id: number
  group_id: number
  created_at: number
  front: string
  back: string
  deck_id: number
  deck_name: string
  state: string
  due_at: number
}

export function listGroups(): FavGroup[] {
  return getDb()
    .prepare(
      `SELECT g.id, g.name, g.note, g.created_at, g.updated_at,
              (SELECT COUNT(*) FROM fav_items i WHERE i.group_id = g.id) AS count
         FROM fav_groups g
        ORDER BY g.sort ASC, g.updated_at DESC, g.id ASC`
    )
    .all() as FavGroup[]
}

export function createGroup(name: string, note = ''): FavGroup {
  const clean = (name || '').trim()
  if (!clean) throw new Error('收藏组名称不能为空')
  if (clean.length > 40) throw new Error('名称最多 40 个字')
  const now = Date.now()
  const db = getDb()
  const maxSort = (db.prepare('SELECT COALESCE(MAX(sort), 0) AS m FROM fav_groups').get() as any).m
  const r = db
    .prepare('INSERT INTO fav_groups (name, note, sort, created_at, updated_at) VALUES (?,?,?,?,?)')
    .run(clean, note || '', maxSort + 1, now, now)
  return db
    .prepare(
      `SELECT id, name, note, created_at, updated_at,
              (SELECT COUNT(*) FROM fav_items i WHERE i.group_id = fav_groups.id) AS count
         FROM fav_groups WHERE id = ?`
    )
    .get(Number(r.lastInsertRowid)) as FavGroup
}

export function renameGroup(id: number, name: string): boolean {
  const clean = (name || '').trim()
  if (!clean) throw new Error('收藏组名称不能为空')
  if (clean.length > 40) throw new Error('名称最多 40 个字')
  const r = getDb()
    .prepare('UPDATE fav_groups SET name = ?, updated_at = ? WHERE id = ?')
    .run(clean, Date.now(), id)
  return r.changes > 0
}

export function deleteGroup(id: number): boolean {
  // fav_items 靠外键 ON DELETE CASCADE 一起清掉；没有开启外键时手动兜底
  const db = getDb()
  db.prepare('DELETE FROM fav_items WHERE group_id = ?').run(id)
  const r = db.prepare('DELETE FROM fav_groups WHERE id = ?').run(id)
  return r.changes > 0
}

/** 组内卡片，按收藏时间倒序 */
export function listItems(groupId: number): FavItem[] {
  return getDb()
    .prepare(
      `SELECT i.id, i.card_id, i.group_id, i.created_at,
              c.front, c.back, c.deck_id, c.state, c.due_at,
              COALESCE(d.name, '未分组') AS deck_name
         FROM fav_items i
         JOIN cards c ON c.id = i.card_id AND c.deleted_at IS NULL
         LEFT JOIN decks d ON d.id = c.deck_id
        WHERE i.group_id = ?
        ORDER BY i.created_at DESC, i.id DESC`
    )
    .all(groupId) as FavItem[]
}

/** 这张卡在各收藏组里的归属，用于在牌组/导图里点亮星标 */
export function cardGroups(cardId: number): number[] {
  return (
    getDb()
      .prepare('SELECT group_id FROM fav_items WHERE card_id = ?')
      .all(cardId) as { group_id: number }[]
  ).map((r) => r.group_id)
}

/**
 * 批量查一批卡各自被收藏进了几个组。
 * 牌组页一屏能有几百张卡，逐张问一次会被 IPC 往返拖垮，这里一次问完。
 */
export function cardFavCounts(cardIds: number[]): Record<number, number> {
  const ids = [...new Set(cardIds.filter((n) => Number.isFinite(n)))]
  if (!ids.length) return {}
  const rows = getDb()
    .prepare(
      `SELECT card_id, COUNT(*) AS c FROM fav_items
        WHERE card_id IN (${ids.map(() => '?').join(',')})
        GROUP BY card_id`
    )
    .all(...ids) as { card_id: number; c: number }[]
  const out: Record<number, number> = {}
  for (const id of ids) out[id] = 0
  for (const r of rows) out[r.card_id] = r.c
  return out
}

/** 把某张卡在这些组里的归属设为 groupIds（多选写入 / 全取消） */
export function setCardGroups(cardId: number, groupIds: number[]): number[] {
  const db = getDb()
  const now = Date.now()
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM fav_items WHERE card_id = ?').run(cardId)
    const ins = db.prepare('INSERT OR IGNORE INTO fav_items (group_id, card_id, created_at) VALUES (?,?,?)')
    for (const g of groupIds) ins.run(g, cardId, now)
    const touch = db.prepare('UPDATE fav_groups SET updated_at = ? WHERE id = ?')
    for (const g of groupIds) touch.run(now, g)
  })
  tx()
  return cardGroups(cardId)
}

export function addToGroup(groupId: number, cardIds: number[]): number {
  const db = getDb()
  const now = Date.now()
  let added = 0
  const tx = db.transaction(() => {
    const ins = db.prepare('INSERT OR IGNORE INTO fav_items (group_id, card_id, created_at) VALUES (?,?,?)')
    for (const c of cardIds) {
      const r = ins.run(groupId, c, now)
      added += r.changes
    }
    db.prepare('UPDATE fav_groups SET updated_at = ? WHERE id = ?').run(now, groupId)
  })
  tx()
  return added
}

export function removeFromGroup(groupId: number, cardIds: number[]): number {
  const db = getDb()
  let removed = 0
  const tx = db.transaction(() => {
    const del = db.prepare('DELETE FROM fav_items WHERE group_id = ? AND card_id = ?')
    for (const c of cardIds) removed += del.run(groupId, c).changes
    db.prepare('UPDATE fav_groups SET updated_at = ? WHERE id = ?').run(Date.now(), groupId)
  })
  tx()
  return removed
}

/** 收藏总览：给侧栏角标与「随机翻一张」用 */
export function favStats(): { groups: number; cards: number } {
  const db = getDb()
  const g = (db.prepare('SELECT COUNT(*) AS c FROM fav_groups').get() as any).c
  const c = (
    db
      .prepare(
        `SELECT COUNT(DISTINCT i.card_id) AS c FROM fav_items i
           JOIN cards c2 ON c2.id = i.card_id AND c2.deleted_at IS NULL`
      )
      .get() as any
  ).c
  return { groups: g, cards: c }
}

/** 随机取一张被收藏过的卡（快捷入口用） */
export function randomFavCard(): number | null {
  const row = getDb()
    .prepare(
      `SELECT i.card_id FROM fav_items i
         JOIN cards c ON c.id = i.card_id AND c.deleted_at IS NULL
        ORDER BY RANDOM() LIMIT 1`
    )
    .get() as any
  return row?.card_id ?? null
}
