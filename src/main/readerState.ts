import { getDb } from './db'

/** 记住「上次读到哪」（PDF + 页码）与「最近看过的卡片」，供侧边栏的「阅读 / 卡片」直接跳回。 */

const KEY_READ = 'lastread'
const KEY_CARD = 'lastcard'

function kvGet(k: string): string | null {
  const row = getDb().prepare('SELECT v FROM kv WHERE k = ?').get(k) as any
  return row?.v ?? null
}

function kvSet(k: string, v: string): void {
  getDb().prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)').run(k, v)
}

export function setLastRead(pdfId: number, page: number): boolean {
  kvSet(KEY_READ, JSON.stringify({ pdfId, page, at: Date.now() }))
  return true
}

export function getLastRead(): { pdfId: number; page: number; at: number; title: string } | null {
  const raw = kvGet(KEY_READ)
  if (!raw) return null
  try {
    const o = JSON.parse(raw)
    const row = getDb().prepare('SELECT title FROM pdfs WHERE id = ?').get(o.pdfId) as any
    if (!row) return null // 文件被删了
    return { pdfId: o.pdfId, page: o.page || 1, at: o.at || 0, title: row.title || 'PDF' }
  } catch {
    return null
  }
}

export function setLastCard(cardId: number): boolean {
  kvSet(KEY_CARD, JSON.stringify({ cardId, at: Date.now() }))
  return true
}

export function getLastCard(): { cardId: number; at: number } | null {
  const raw = kvGet(KEY_CARD)
  if (!raw) return null
  try {
    const o = JSON.parse(raw)
    const row = getDb().prepare('SELECT id FROM cards WHERE id = ? AND deleted_at IS NULL').get(o.cardId) as any
    if (!row) return null
    return { cardId: o.cardId, at: o.at || 0 }
  } catch {
    return null
  }
}
