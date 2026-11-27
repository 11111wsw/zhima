import { getDb } from './db'
import { activeCardWhere, endOfToday } from './scope'

export type GoalMode = 'due' | 'fixed' | 'exam'

const KEY = {
  mode: 'goal:mode',
  fixed: 'goal:fixed',
  examDate: 'goal:examDate',
  examName: 'goal:examName',
  muteUntil: 'goal:muteUntil'
}

function get(k: string): string {
  const row = getDb().prepare('SELECT v FROM kv WHERE k = ?').get(k) as any
  return row?.v ?? ''
}

function set(k: string, v: string): void {
  getDb().prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)').run(k, v)
}

export interface GoalConfig {
  mode: GoalMode
  fixed: number
  examDate: number | null
  examName: string
  muteUntil: number | null
}

export function getGoalConfig(): GoalConfig {
  // 每日目标固定为「固定数量」模式，不再提供目标类型切换
  const examDate = Number(get(KEY.examDate) || 0)
  const muteUntil = Number(get(KEY.muteUntil) || 0)
  return {
    mode: 'fixed',
    fixed: Number(get(KEY.fixed) || 25),
    examDate: examDate || null,
    examName: get(KEY.examName) || '',
    muteUntil: muteUntil || null
  }
}

export function setGoalConfig(patch: Partial<GoalConfig>): GoalConfig {
  if (patch.mode) set(KEY.mode, patch.mode)
  if (patch.fixed != null) set(KEY.fixed, String(Math.max(1, Math.round(patch.fixed))))
  if (patch.examDate !== undefined) set(KEY.examDate, patch.examDate ? String(patch.examDate) : '')
  if (patch.examName !== undefined) set(KEY.examName, patch.examName || '')
  if (patch.muteUntil !== undefined) set(KEY.muteUntil, patch.muteUntil ? String(patch.muteUntil) : '')
  return getGoalConfig()
}

function startOfToday(): number {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/** 今日到期的旧卡（不含新卡），这就是「今日复习」的应做量 */
function countDue(): number {
  const db = getDb()
  return (
    db
      .prepare(
        `SELECT COUNT(*) AS c FROM cards c
          WHERE ${activeCardWhere('c')} AND c.state <> 'new' AND c.due_at <= ?`
      )
      .get(endOfToday()) as any
  ).c
}

/** 还没学过的新卡总数，用来给「今日应学」抽卡 */
function countNewPool(): number {
  const db = getDb()
  return (
    db.prepare(`SELECT COUNT(*) AS c FROM cards c WHERE ${activeCardWhere('c')} AND c.state = 'new'`).get() as any
  ).c
}

/**
 * 今天已经在「考一遍」里答对的张数。
 * surface='learn' → 学新卡；surface='review' → 复习旧卡。两套进度互不干扰。
 */
function countCounted(surface: 'learn' | 'review'): number {
  const db = getDb()
  return (
    db
      .prepare(
        `SELECT COUNT(DISTINCT l.card_id) AS c FROM review_log l
           JOIN cards c ON c.id = l.card_id AND c.deleted_at IS NULL
          WHERE l.counted = 1 AND l.surface = ? AND l.reviewed_at >= ?`
      )
      .get(surface, startOfToday()) as any
  ).c
}

/** 今天有哪些卡已经在「考一遍」里答对过（按 surface 分），首页据此过滤队列 */
export function countedCardIds(surface: 'learn' | 'review'): number[] {
  const db = getDb()
  const rows = db
    .prepare(
      `SELECT DISTINCT card_id FROM review_log
        WHERE counted = 1 AND surface = ? AND reviewed_at >= ?`
    )
    .all(surface, startOfToday()) as any[]
  return rows.map((r) => r.card_id)
}

export interface GoalSnapshot {
  mode: GoalMode
  /** 今日要学的新卡张数（= 设置里的每日目标，抽不满时按实际可学张数） */
  learnTarget: number
  /** 今日已经学掉的新卡张数（考一遍答对才算） */
  learnDone: number
  /** 今日该复习的旧卡张数（FSRS 推断的到期量） */
  reviewTarget: number
  /** 今日已经复习掉的旧卡张数（考一遍答对才算） */
  reviewDone: number
  /** 新卡池还剩多少张没学 */
  newPool: number
  /** 还没做完的张数（应学 + 复习的目标减去各自已完成的） */
  remaining: number
  /** 兼容旧字段：首页首格直接显示这个数 */
  fixed: number
  /** 兼容旧字段，等于 learnTarget + reviewTarget */
  target: number
  /** 兼容旧字段，等于 learnDone + reviewDone */
  done: number
  dueNow: number
  muted: boolean
  message: string
  exam?: { days: number; need: number; name: string }
}

/** 目标固定按「每天学多少张新卡」+「今天到期多少张旧卡」两段算，断签不做惩罚性提示 */
export function goalSnapshot(): GoalSnapshot {
  const cfg = getGoalConfig()
  const dueNow = countDue()
  const newPool = countNewPool()
  const muted = !!(cfg.muteUntil && cfg.muteUntil > Date.now())

  // 抽不满就按实际能抽到的算，避免出现「目标 25 张、实际只有 3 张」这种永远做不完的进度
  const learnTarget = Math.min(Math.max(1, cfg.fixed), Math.max(newPool, 0))
  const reviewTarget = dueNow

  const learnDone = countCounted('learn')
  const reviewDone = countCounted('review')
  const totalTarget = learnTarget + reviewTarget
  const totalDone = learnDone + reviewDone
  const remaining = Math.max(0, totalTarget - totalDone)

  let message = ''
  if (newPool === 0 && dueNow === 0) {
    message = '全部卡片都学过了，今天没有要做的。'
  } else if (remaining === 0) {
    message = '今日应学和复习都做完了，想继续就继续。'
  }

  return {
    mode: 'fixed',
    learnTarget,
    learnDone,
    reviewTarget,
    reviewDone,
    newPool,
    fixed: learnTarget,
    target: totalTarget,
    done: totalDone,
    dueNow,
    remaining,
    muted,
    message
  }
}

/**
 * 「今日应学」的队列：从没学过的新卡里抽「每日目标」张。
 * 今天已经在考一遍里答对的会自动排除，所以做完一批再点一次会接着抽下一批。
 */
export function learnQueue(): number[] {
  const db = getDb()
  const cfg = getGoalConfig()
  const limit = Math.max(1, cfg.fixed)
  const rows = db
    .prepare(
      `SELECT c.id FROM cards c
        WHERE ${activeCardWhere('c')} AND c.state = 'new'
        ORDER BY COALESCE(c.unfamiliar, 0) DESC, c.id ASC
        LIMIT ?`
    )
    .all(limit * 3) as any[]
  return rows.map((r) => r.id).slice(0, limit)
}

/**
 * 「今日复习」的队列：FSRS 判定的到期旧卡（state ≠ new 且已到期）。
 * 同样排除今天已经答对过的，避免进度条卡住不动。
 */
export function reviewQueue(): number[] {
  const db = getDb()
  const rows = db
    .prepare(
      `SELECT c.id FROM cards c
        WHERE ${activeCardWhere('c')} AND c.state <> 'new' AND c.due_at <= ?
        ORDER BY COALESCE(c.unfamiliar, 0) DESC, c.due_at ASC, c.id ASC
        LIMIT 300`
    )
    .all(endOfToday()) as any[]
  return rows.map((r) => r.id)
}

export function muteFor(days: number): GoalConfig {
  if (days <= 0) return setGoalConfig({ muteUntil: null })
  return setGoalConfig({ muteUntil: Date.now() + days * 86_400_000 })
}

export function unmute(): GoalConfig {
  return setGoalConfig({ muteUntil: null })
}
