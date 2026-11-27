import { getDb } from './db'
import { readConfig } from './config'
import { schedule } from './scheduler'
import { scheduleFsrs, previewFsrs } from './fsrs'
import { buildWhere, type SmartFilter } from './smartDecks'
import { activeCardWhere, endOfToday as scopeEndOfToday } from './scope'
import { logErrorEvent } from './errors'
import { maybeMarkLeech } from './leech'
import type { Card, Rating } from '../shared/types'

export type ReviewMode = 'new' | 'review' | 'wrong' | 'random' | 'image'
export type ReviewIntensity = 'browse' | 'recall' | 'test'
/** 这一次是「学新卡」还是「复习旧卡」——首页两套进度分开统计 */
export type ReviewSurface = 'learn' | 'review'

export interface ReviewScope {
  deckId?: number | null
  nodeId?: number | null
  smartDeckId?: number | null
  limit?: number
  cardIds?: number[]
}

const DAY_MS = 86_400_000

/** 「接着上次」只在同一天内有效；隔天再点就当新的一轮，避免续上半个月前的一轮 */
const RESUME_WINDOW = DAY_MS

function endOfToday(): number {
  const d = new Date()
  d.setHours(23, 59, 59, 999)
  return d.getTime()
}

function scopeClause(scope: ReviewScope): { where: string[]; params: any[] } {
  const where: string[] = []
  const params: any[] = []
  if (scope.deckId) {
    where.push('c.deck_id = ?')
    params.push(scope.deckId)
  }
  if (scope.nodeId) {
    where.push(
      `EXISTS (SELECT 1 FROM card_nodes cn JOIN nodes n ON n.id = cn.node_id
               WHERE cn.card_id = c.id AND n.path LIKE (SELECT path || '%' FROM nodes WHERE id = ?))`
    )
    params.push(scope.nodeId)
  }
  if (scope.smartDeckId) {
    const row = getDb().prepare('SELECT filter FROM smart_decks WHERE id = ?').get(scope.smartDeckId) as any
    if (row) {
      let filter: SmartFilter = {}
      try {
        filter = JSON.parse(row.filter || '{}')
      } catch {
        filter = {}
      }
      const built = buildWhere(filter)
      where.push(`(${built.where})`)
      params.push(...built.params)
    }
  }
  return { where, params }
}

export function buildQueue(mode: ReviewMode, scope: ReviewScope = {}): number[] {
  const db = getDb()
  if (scope.cardIds && scope.cardIds.length) {
    const rows = db
      .prepare(`SELECT c.id FROM cards c WHERE ${activeCardWhere('c')} AND c.id IN (${scope.cardIds.map(() => '?').join(',')})`)
      .all(...scope.cardIds) as any[]
    return rows.map((r) => r.id)
  }

  const { where, params } = scopeClause(scope)
  const cond: string[] = [activeCardWhere('c'), ...where]

  switch (mode) {
    case 'new':
      cond.push("c.state = 'new'")
      break
    case 'review':
      cond.push("c.state <> 'new'")
      cond.push('c.due_at <= ?')
      params.push(endOfToday())
      break
    case 'wrong':
      cond.push('c.lapses >= 1')
      break
    case 'image':
      cond.push('c.media_id IS NOT NULL')
      break
    case 'random':
      break
  }

  // 「不熟悉」的卡优先出现（考一遍答错会打上这个标记），其余照常按到期时间
  const order =
    mode === 'random'
      ? 'COALESCE(c.unfamiliar,0) DESC, RANDOM()'
      : mode === 'wrong'
        ? 'c.lapses DESC, c.due_at ASC'
        : 'COALESCE(c.unfamiliar,0) DESC, c.due_at ASC, c.id ASC'

  const limit = scope.limit ?? 200
  const rows = db
    .prepare(`SELECT c.id FROM cards c WHERE ${cond.join(' AND ')} ORDER BY ${order} LIMIT ?`)
    .all(...params, limit) as any[]
  return rows.map((r) => r.id)
}

/** 按同一套作用域统计各模式数量：和 buildQueue 用一致的过滤，避免「显示 8 千张、进去却 6 张」 */
export function modeCounts(scope: ReviewScope = {}): Record<string, number> {
  const db = getDb()
  const { where, params } = scopeClause(scope)
  const base = [activeCardWhere('c'), ...where]
  const count = (extra: string, extraParams: any[] = []): number => {
    const cond = [...base, extra].filter(Boolean).join(' AND ')
    return (db.prepare(`SELECT COUNT(*) AS c FROM cards c WHERE ${cond}`).get(...params, ...extraParams) as any).c
  }
  return {
    new: count("c.state = 'new'"),
    review: count("c.state <> 'new' AND c.due_at <= ?", [endOfToday()]),
    wrong: count('c.lapses >= 1'),
    image: count('c.media_id IS NOT NULL'),
    random: count('1=1'),
    total: count('1=1')
  }
}

export interface SessionRow {
  id: number
  mode: string
  scope: string
  queue: number[]
  cursor: number
  answered: number
  started_at: number
  updated_at: number
  finished_at: number | null
  intensity?: string
  surface?: ReviewSurface
}

function rowToSession(r: any): SessionRow {
  return {
    id: r.id,
    mode: r.mode,
    scope: r.scope,
    queue: JSON.parse(r.queue || '[]'),
    cursor: r.cursor,
    answered: r.answered,
    started_at: r.started_at,
    updated_at: r.updated_at,
    finished_at: r.finished_at,
    intensity: r.intensity || 'recall',
    surface: r.surface === 'learn' ? 'learn' : 'review'
  }
}

/** 中断可恢复：同 mode + 同 scope 的未完成会话直接接着用 */
export function startOrResume(
  mode: ReviewMode,
  scope: ReviewScope = {},
  intensity: ReviewIntensity = 'recall',
  surface: ReviewSurface = 'review'
): {
  session: SessionRow
  cards: Card[]
  resumed: boolean
} {
  const db = getDb()
  const scopeKey = JSON.stringify(scope)
  const open = db
    .prepare(
      `SELECT * FROM review_sessions WHERE finished_at IS NULL AND mode = ? AND scope = ? AND intensity = ? AND surface = ?
       ORDER BY updated_at DESC LIMIT 1`
    )
    .get(mode, scopeKey, intensity, surface) as any

  let session: SessionRow
  let resumed = false
  if (open && Date.now() - (open.updated_at || 0) > RESUME_WINDOW) {
    // 隔了一天以上还挂着没做完的会话，直接收尾。
    // 不这么做的话，一周前点开、只做了一张的那一轮会被「续」上，
    // 界面上冒出莫名其妙的「已接上次」，队列也早就不合时宜了。
    db.prepare('UPDATE review_sessions SET finished_at = ? WHERE id = ?').run(Date.now(), open.id)
  }
  if (open && Date.now() - (open.updated_at || 0) <= RESUME_WINDOW) {
    const parsed = rowToSession(open)
    const alive = parsed.queue.filter((id) =>
      db.prepare('SELECT 1 FROM cards WHERE id = ? AND deleted_at IS NULL').get(id)
    )
    if (alive.length > parsed.cursor) {
      session = parsed
      resumed = true
    } else {
      db.prepare('UPDATE review_sessions SET finished_at = ? WHERE id = ?').run(Date.now(), parsed.id)
      session = createSession(mode, scopeKey, scope, intensity, surface)
    }
  } else {
    session = createSession(mode, scopeKey, scope, intensity, surface)
  }

  const cards = session.queue.length
    ? (db
        .prepare(
          `SELECT * FROM cards WHERE id IN (${session.queue.map(() => '?').join(',')})`
        )
        .all(...session.queue) as any[])
    : []
  const byId = new Map(cards.map((c) => [c.id, c]))
  return {
    session,
    cards: session.queue.map((id) => byId.get(id)).filter(Boolean) as Card[],
    resumed
  }
}

/**
 * 「卡片」页续接：取最近一个还没做完的会话（任意 mode / intensity）。
 * 这样点侧边栏的「卡片」回来时，看一遍有前后翻页、背一遍有空格揭晓、考一遍有选项。
 */
export function resumeLatest(): {
  session: SessionRow
  cards: Card[]
  resumed: boolean
} | null {
  const db = getDb()
  const row = db
    .prepare(
      `SELECT * FROM review_sessions WHERE finished_at IS NULL AND updated_at > ?
        ORDER BY updated_at DESC LIMIT 1`
    )
    .get(Date.now() - RESUME_WINDOW) as any
  if (!row) return null
  const session = rowToSession(row)
  if (!session.queue.length || session.cursor >= session.queue.length) return null
  const cards = (
    db
      .prepare(`SELECT * FROM cards WHERE id IN (${session.queue.map(() => '?').join(',')})`)
      .all(...session.queue) as any[]
  ).filter((c) => !c.deleted_at)
  if (!cards.length) return null
  const byId = new Map(cards.map((c) => [c.id, c]))
  const ordered = session.queue.map((id) => byId.get(id)).filter(Boolean) as Card[]
  return { session: { ...session, cursor: Math.min(session.cursor, Math.max(0, ordered.length - 1)) }, cards: ordered, resumed: true }
}

function createSession(
  mode: ReviewMode,
  scopeKey: string,
  scope: ReviewScope,
  intensity: ReviewIntensity,
  surface: ReviewSurface = 'review'
): SessionRow {
  const db = getDb()
  const queue = buildQueue(mode, scope)
  const now = Date.now()
  const r = db
    .prepare(
      `INSERT INTO review_sessions (mode, scope, queue, cursor, answered, started_at, updated_at, intensity, surface)
       VALUES (?,?,?,?,?,?,?,?,?)`
    )
    .run(mode, scopeKey, JSON.stringify(queue), 0, 0, now, now, intensity, surface)
  return {
    id: Number(r.lastInsertRowid),
    mode,
    scope: scopeKey,
    queue,
    cursor: 0,
    answered: 0,
    started_at: now,
    updated_at: now,
    finished_at: null,
    intensity,
    surface
  }
}

const CARD_WRITABLE = [
  'due_at',
  'interval_days',
  'ease',
  'reps',
  'lapses',
  'state',
  'stability',
  'difficulty',
  'algorithm_version',
  'last_review_at',
  'updated_at'
]

function applyRow(cardId: number, snap: any): void {
  const keys = CARD_WRITABLE.filter((k) => snap[k] !== undefined)
  if (!keys.length) return
  getDb()
    .prepare(`UPDATE cards SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
    .run(...keys.map((k) => snap[k]), cardId)
}

export function answer(
  sessionId: number,
  cardId: number,
  rating: Rating,
  opts: {
    elapsedMs?: number
    timedOut?: boolean
    selectedOption?: string
    /** 这一次作答发生在哪种强度下；首页进度只认 'test'（考一遍答对） */
    intensity?: string
    /** 这一轮是学新卡还是复习旧卡 */
    surface?: ReviewSurface
  } = {}
): { card: Card; next: any; undoDepth: number } {
  const db = getDb()
  const card = db.prepare('SELECT * FROM cards WHERE id = ?').get(cardId) as any
  if (!card) throw new Error('卡片不存在')
  const session = db.prepare('SELECT mode, intensity, surface FROM review_sessions WHERE id = ?').get(sessionId) as any
  const intensity: string = opts.intensity || session?.intensity || 'recall'
  const surface: ReviewSurface =
    opts.surface || (session?.surface === 'learn' ? 'learn' : 'review')
  const before = JSON.stringify(card)
  const algo: string = card.algorithm_version || 'sm2-1'

  let next: any
  if (algo.startsWith('fsrs')) {
    const r = scheduleFsrs(
      {
        stability: card.stability || 0,
        difficulty: card.difficulty || 0,
        interval_days: card.interval_days || 0,
        reps: card.reps || 0,
        lapses: card.lapses || 0,
        state: card.state,
        last_review_at: card.last_review_at || null
      },
      rating
    )
    next = r
  } else {
    const r = schedule(
      {
        interval_days: card.interval_days || 0,
        ease: card.ease || 2.5,
        reps: card.reps || 0,
        lapses: card.lapses || 0,
        state: card.state
      },
      rating,
      readConfig().scheduler
    )
    next = r
  }

  const now = Date.now()
  // 答错 → 标记「不熟悉」（之后会更频繁地出现）；答对 → 取消标记
  const unfamiliar = rating === 'again' ? 1 : 0
  db.prepare(
    `UPDATE cards SET due_at=?, interval_days=?, ease=?, reps=?, lapses=?, state=?,
       stability=?, difficulty=?, algorithm_version=?, last_review_at=?, unfamiliar=?, updated_at=? WHERE id=?`
  ).run(
    next.due_at,
    next.interval_days,
    next.ease ?? card.ease ?? 2.5,
    next.reps,
    next.lapses,
    next.state,
    next.stability ?? card.stability ?? 0,
    next.difficulty ?? card.difficulty ?? 0,
    next.algorithm_version ?? card.algorithm_version ?? 'sm2-1',
    now,
    unfamiliar,
    now,
    cardId
  )

  const after = db.prepare('SELECT * FROM cards WHERE id = ?').get(cardId) as any

  // 错题事件：只记“忘记”，带上选择题选了哪个
  if (rating === 'again') {
    const last = db
      .prepare('SELECT rating FROM review_log WHERE card_id = ? ORDER BY id DESC LIMIT 1')
      .get(cardId) as any
    logErrorEvent({
      cardId,
      mode: session?.mode || 'review',
      rating,
      elapsedMs: opts.elapsedMs || 0,
      answerSnapshot: opts.selectedOption != null ? String(opts.selectedOption) : '',
      source: intensity,
      recurrence: last?.rating === 'again'
    })
    maybeMarkLeech(cardId)
  }
  // counted：首页进度条只认这 1——必须在「考一遍」里答对，看一遍/背一遍/答错都不算学过
  const counted = intensity === 'test' && rating !== 'again' ? 1 : 0
  db.prepare(
    `INSERT INTO review_log (card_id, rating, reviewed_at, session_id, prev_json, next_json, algorithm_version, elapsed_ms, timed_out, surface, counted)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    cardId,
    rating,
    now,
    sessionId,
    before,
    JSON.stringify(after),
    next.algorithm_version ?? algo,
    Math.max(0, Math.round(opts.elapsedMs || 0)),
    opts.timedOut ? 1 : 0,
    surface,
    counted
  )

  db.prepare('UPDATE review_sessions SET cursor = cursor + 1, answered = answered + 1, updated_at = ? WHERE id = ?').run(
    now,
    sessionId
  )

  const depth = (
    db.prepare('SELECT COUNT(*) AS c FROM review_log WHERE session_id = ?').get(sessionId) as any
  ).c

  return {
    card: after,
    next: {
      interval_days: next.interval_days,
      due_at: next.due_at,
      state: next.state,
      stability: next.stability ?? null,
      difficulty: next.difficulty ?? null,
      retrievability: next.retrievability ?? null,
      algorithm_version: next.algorithm_version ?? algo
    },
    undoDepth: depth
  }
}

/** 撤销上一次评分；连续调用即可撤连击 */
export function undoLast(sessionId: number): { cardId: number; remaining: number } | null {
  const db = getDb()
  const log = db
    .prepare('SELECT * FROM review_log WHERE session_id = ? ORDER BY id DESC LIMIT 1')
    .get(sessionId) as any
  if (!log || !log.prev_json) return null
  let prev: any
  try {
    prev = JSON.parse(log.prev_json)
  } catch {
    return null
  }
  applyRow(log.card_id, prev)
  db.prepare('DELETE FROM review_log WHERE id = ?').run(log.id)

  /*
   * 撤销不能只回退调度：这一答衍生的副作用也得一起退。
   * 否则「答错→撤销」之后，错题本里会留下一条根本没发生的错误，
   * 「不熟悉」标记和 leech 标记也会赖着不走。
   */
  const extra: string[] = []
  const extraVals: any[] = []
  if (prev.unfamiliar !== undefined) {
    extra.push('unfamiliar = ?')
    extraVals.push(prev.unfamiliar)
  }
  if (prev.leech !== undefined) {
    extra.push('leech = ?')
    extraVals.push(prev.leech)
  }
  if (extra.length) {
    db.prepare(`UPDATE cards SET ${extra.join(', ')} WHERE id = ?`).run(...extraVals, log.card_id)
  }
  // 只删这一次作答对应的事件。事件里的 ts 是 logErrorEvent 内部取的 Date.now()，
  // 比 review_log 的 reviewed_at 晚几毫秒，所以窗口要往两头都留出余量。
  const win = 10_000
  db.prepare(
    `DELETE FROM error_events WHERE id = (
       SELECT id FROM error_events
        WHERE card_id = ? AND ts >= ? AND ts <= ?
        ORDER BY ts DESC LIMIT 1)`
  ).run(log.card_id, log.reviewed_at - win, log.reviewed_at + win)

  db.prepare(
    'UPDATE review_sessions SET cursor = MAX(cursor - 1, 0), answered = MAX(answered - 1, 0), updated_at = ? WHERE id = ?'
  ).run(Date.now(), sessionId)
  const remaining = (
    db.prepare('SELECT COUNT(*) AS c FROM review_log WHERE session_id = ?').get(sessionId) as any
  ).c
  return { cardId: log.card_id, remaining }
}

/** 看一遍：只累加浏览次数，绝不碰 stability / difficulty / due */
export function recordView(cardId: number): { viewCount: number; hint: boolean } {
  const db = getDb()
  db.prepare('UPDATE cards SET view_count = view_count + 1, last_viewed_at = ? WHERE id = ?').run(Date.now(), cardId)
  const row = db.prepare('SELECT view_count FROM cards WHERE id = ?').get(cardId) as any
  const count = row?.view_count || 0
  const key = `viewhint:${cardId}`
  const seen = db.prepare('SELECT v FROM kv WHERE k = ?').get(key)
  let hint = false
  if (count === 3 && !seen) {
    hint = true
    db.prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)').run(key, String(Date.now()))
  }
  return { viewCount: count, hint }
}

export function finishSession(sessionId: number): void {
  getDb().prepare('UPDATE review_sessions SET finished_at = ?, updated_at = ? WHERE id = ?').run(
    Date.now(),
    Date.now(),
    sessionId
  )
}

export function getSession(sessionId: number): SessionRow | null {
  const row = getDb().prepare('SELECT * FROM review_sessions WHERE id = ?').get(sessionId) as any
  return row ? rowToSession(row) : null
}

/** 这张卡「为什么现在出现」——评分、间隔、难度、算法版本全部摊开 */
export function explainCard(cardId: number): any {
  const db = getDb()
  const card = db.prepare('SELECT * FROM cards WHERE id = ?').get(cardId) as any
  if (!card) return null
  const last = db
    .prepare('SELECT rating, reviewed_at, algorithm_version FROM review_log WHERE card_id = ? ORDER BY id DESC LIMIT 1')
    .get(cardId) as any
  const stability = card.stability || 0
  const elapsed = card.last_review_at ? (Date.now() - card.last_review_at) / DAY_MS : null
  const retrievability =
    stability > 0 && elapsed != null ? Math.pow(1 + Math.max(0, elapsed) / (9 * stability), -0.5) : null
  return {
    cardId,
    algorithmVersion: card.algorithm_version,
    state: card.state,
    reps: card.reps,
    lapses: card.lapses,
    intervalDays: card.interval_days,
    dueAt: card.due_at,
    stability: card.stability,
    difficulty: card.difficulty,
    retrievability: retrievability == null ? null : Math.round(retrievability * 1000) / 1000,
    lastRating: last?.rating ?? null,
    lastReviewedAt: last?.reviewed_at ?? null,
    lastAlgorithmVersion: last?.algorithm_version ?? null,
    reason: buildReason(card, retrievability)
  }
}

function buildReason(card: any, retrievability: number | null): string {
  const parts: string[] = []
  if (card.state === 'new') parts.push('新卡，尚未复习')
  else if (card.lapses > 0) parts.push(`已遗忘 ${card.lapses} 次`)
  if (card.stability > 0) parts.push(`记忆稳定性 ${Math.round(card.stability)} 天`)
  if (card.difficulty > 0) parts.push(`难度 ${card.difficulty.toFixed(1)}/10`)
  if (retrievability != null) parts.push(`此刻可回忆概率约 ${Math.round(retrievability * 100)}%`)
  if (card.state !== 'new' && card.due_at <= Date.now()) parts.push('已到期')
  return parts.join(' · ')
}

export function previewNext(cardId: number): Record<Rating, number> | null {
  const db = getDb()
  const card = db.prepare('SELECT * FROM cards WHERE id = ?').get(cardId) as any
  if (!card) return null
  if ((card.algorithm_version || '').startsWith('fsrs')) {
    return previewFsrs({
      stability: card.stability || 0,
      difficulty: card.difficulty || 0,
      interval_days: card.interval_days || 0,
      reps: card.reps || 0,
      lapses: card.lapses || 0,
      state: card.state,
      last_review_at: card.last_review_at || null
    })
  }
  const p = readConfig().scheduler
  const base = {
    interval_days: card.interval_days || 0,
    ease: card.ease || p.initialEase,
    reps: card.reps || 0,
    lapses: card.lapses || 0,
    state: card.state
  }
  return {
    again: schedule(base, 'again', p).interval_days,
    hard: schedule(base, 'hard', p).interval_days,
    good: schedule(base, 'good', p).interval_days,
    easy: schedule(base, 'easy', p).interval_days
  }
}

export function sessionSummary(sessionId: number): any {
  const db = getDb()
  const rows = db
    .prepare('SELECT rating, COUNT(*) AS c FROM review_log WHERE session_id = ? GROUP BY rating')
    .all(sessionId) as any[]
  const map: Record<string, number> = {}
  for (const r of rows) map[r.rating] = r.c
  return { byRating: map, total: Object.values(map).reduce((a, b) => a + b, 0) }
}
