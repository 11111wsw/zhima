import { getDb } from './db'
import { getLastRead, getLastCard } from './readerState'
import { favStats, randomFavCard } from './favorites'

/**
 * 首页「继续」：从几个候选里随机挑几个展示，每次进首页都不一样。
 *
 * 候选只在「真的能跳过去」的时候才出现：
 *   - 校验箱还有草稿，才给「校验待处理」
 *   - 有阅读记录，才给「继续读 xxx」
 *   - 有未做完的会话，才给「接着上次的题」
 *   - 收藏夹里还有卡，才给「随机翻一张收藏」
 * 这样不会出现点了没反应的死入口。
 */

export interface JumpItem {
  /** 稳定标识，前端按它分派动作 */
  kind: 'resumeReader' | 'resumeCard' | 'resumeSession' | 'inbox' | 'favorite' | 'randomDeck'
  label: string
  hint: string
  /** 跳转需要的参数 */
  pdfId?: number
  page?: number
  cardId?: number
  deckId?: number
  deckName?: string
}

function pick<T>(arr: T[], n: number): T[] {
  const copy = [...arr]
  const out: T[] = []
  while (copy.length && out.length < n) {
    out.push(copy.splice(Math.floor(Math.random() * copy.length), 1)[0])
  }
  return out
}

export function jumpOptions(limit = 4): JumpItem[] {
  const db = getDb()
  const pool: JumpItem[] = []

  // 1. 上次读到的那本
  const last = getLastRead()
  if (last) {
    pool.push({
      kind: 'resumeReader',
      label: `继续读《${last.title}》`,
      hint: `第 ${last.page} 页`,
      pdfId: last.pdfId,
      page: last.page
    })
  }

  // 2. 上次看过的卡
  const lc = getLastCard()
  if (lc) {
    const row = db.prepare('SELECT front FROM cards WHERE id = ?').get(lc.cardId) as any
    if (row) {
      const t = String(row.front || '').replace(/\s+/g, ' ').trim()
      pool.push({
        kind: 'resumeCard',
        label: '回看上次那张卡',
        hint: t.length > 22 ? t.slice(0, 22) + '…' : t,
        cardId: lc.cardId
      })
    }
  }

  // 3. 上次没做完的复习会话（与 review.ts 的续接窗口保持一致：只认同一天内的）
  const sess = db
    .prepare(
      `SELECT s.id, s.queue, s.cursor, s.answered
         FROM review_sessions s
        WHERE s.finished_at IS NULL AND s.updated_at > ?
        ORDER BY s.updated_at DESC LIMIT 1`
    )
    .get(Date.now() - 24 * 3600 * 1000) as any
  if (sess) {
    let total = 0
    try {
      total = (JSON.parse(sess.queue || '[]') as unknown[]).length
    } catch {
      total = 0
    }
    // 用 cursor 而不是 answered：撤销过的话 answered 会偏大
    const left = Math.max(0, total - (sess.cursor || 0))
    if (left > 0) {
      pool.push({ kind: 'resumeSession', label: '接着上次的题', hint: `还剩 ${left} 张没做完` })
    }
  }

  // 4. 校验箱有草稿才给这个入口
  const pending = (db.prepare("SELECT COUNT(*) AS c FROM inbox_items WHERE status = 'pending'").get() as any).c
  if (pending > 0) {
    pool.push({ kind: 'inbox', label: '处理校验箱', hint: `${pending} 条草稿待核对` })
  }

  // 5. 收藏里随机抽一张
  const fav = favStats()
  if (fav.cards > 0) {
    const cid = randomFavCard()
    if (cid) {
      const row = db.prepare('SELECT front FROM cards WHERE id = ?').get(cid) as any
      const t = String(row?.front || '').replace(/\s+/g, ' ').trim()
      pool.push({
        kind: 'favorite',
        label: '随机翻一张收藏',
        hint: t.length > 22 ? t.slice(0, 22) + '…' : t,
        cardId: cid
      })
    }
  }

  // 6. 随机挑一个还有到期的牌组
  const deck = db
    .prepare(
      `SELECT d.id, d.name, COUNT(c.id) AS due
         FROM decks d JOIN cards c ON c.deck_id = d.id AND c.deleted_at IS NULL
        WHERE c.due_at <= ? AND c.state <> 'new'
        GROUP BY d.id HAVING due > 0
        ORDER BY RANDOM() LIMIT 1`
    )
    .get(Date.now() + 24 * 3600 * 1000) as any
  if (deck) {
    pool.push({
      kind: 'randomDeck',
      label: `刷一刷《${deck.name}》`,
      hint: `${deck.due} 张到期`,
      deckId: deck.id,
      deckName: deck.name
    })
  }

  return pick(pool, limit)
}
