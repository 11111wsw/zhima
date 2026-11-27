import { getDb } from './db'
import { cluster } from './rootcause'

/**
 * 周报：不是仪表盘，只回答三个问题——
 *   1. 这周最值得改的一件事（有且只有一条）
 *   2. 哪块知识在退化（具体 entity / 章节）
 *   3. 下周做什么（可执行的三件事）
 * 正文 ≤ 300 字；数据不足或本周没用就直接说，不许为了产出报告而编结论。
 */

const WEEK = 7 * 24 * 3600 * 1000

export interface WeeklyReport {
  ok: boolean
  /** idle=本周没用；insufficient=数据不够；ok=正常出报 */
  state: 'ok' | 'idle' | 'insufficient'
  headline: string
  evidence: string
  regressed: { name: string; thisWeek: number; lastWeek: number; cardIds: number[] }[]
  actions: { label: string; hint: string; cardIds?: number[]; target?: 'review' | 'inbox' | 'decks' }[]
  stats: {
    reviewedThisWeek: number
    errorEventsThisWeek: number
    activeDays: number
    weeksCompared: number
    learnedThisWeek?: number
    newThisWeek?: number
    dueNow?: number
  }
}

function ts(daysAgo: number): number {
  return Date.now() - daysAgo * 24 * 3600 * 1000
}

export function buildWeeklyReport(): WeeklyReport {
  const db = getDb()
  const now = Date.now()
  const weekStart = now - WEEK

  /**
   * 口径必须和首页一致：只有「考一遍」答对（counted = 1）才算学会。
   * 之前这里用 COUNT(DISTINCT card_id) 统计所有作答行，结果把答错的、
   * 背一遍自评的都算进「学了 N 张」，和首页进度条对不上——那是假的。
   *
   * 另外：删卡是硬删除，review_log / error_events 不会跟着走，
   * 库里会留下一批指向已不存在卡片的历史行。统计一律 JOIN cards，
   * 否则已删掉的那 109 条会把周报数字吹上去。
   */
  const joined =
    'FROM review_log l JOIN cards c ON c.id = l.card_id AND c.deleted_at IS NULL WHERE l.reviewed_at >= ?'
  const learnedThisWeek = (
    db
      .prepare(`SELECT COUNT(DISTINCT l.card_id) AS c ${joined} AND l.counted = 1`)
      .get(weekStart) as any
  ).c as number
  // 复习次数：只算旧卡（surface = 'review'）的作答，不把学新卡混进来
  const reviewedThisWeek = (
    db.prepare(`SELECT COUNT(*) AS c ${joined} AND l.surface = 'review'`).get(weekStart) as any
  ).c as number
  // 本周尝试过的卡（含答错的），用来说清「练了多少」
  const touchedThisWeek = (
    db.prepare(`SELECT COUNT(DISTINCT l.card_id) AS c ${joined}`).get(weekStart) as any
  ).c as number
  // 本周答错次数
  const wrongThisWeek = (
    db.prepare(`SELECT COUNT(*) AS c ${joined} AND l.rating = 'again'`).get(weekStart) as any
  ).c as number
  // 本周新导入/新建的卡
  const newThisWeek = (
    db.prepare('SELECT COUNT(*) AS c FROM cards WHERE deleted_at IS NULL AND created_at >= ?').get(weekStart) as any
  ).c as number
  // 活跃天数 = 有作答记录的天数（答错也算当天在用），不是「答对的天数」
  const dayRows = db.prepare(`SELECT l.reviewed_at ${joined}`).all(weekStart) as any[]
  const activeDays = new Set(dayRows.map((r) => new Date(r.reviewed_at).toDateString())).size

  const endOfToday = (() => {
    const d = new Date()
    d.setHours(23, 59, 59, 999)
    return d.getTime()
  })()
  const dueNow = (
    db
      .prepare(
        `SELECT COUNT(*) AS c FROM cards WHERE deleted_at IS NULL AND state <> 'new' AND due_at <= ?`
      )
      .get(endOfToday) as any
  ).c as number

  const stats = {
    reviewedThisWeek,
    errorEventsThisWeek: wrongThisWeek,
    activeDays,
    weeksCompared: 0,
    learnedThisWeek,
    newThisWeek,
    dueNow
  }

  // 这周完全没动
  if (touchedThisWeek === 0) {
    return {
      ok: false,
      state: 'idle',
      headline: '本周还没有复习记录',
      evidence: dueNow > 0 ? `当前待复习 ${dueNow} 张` : '当前没有到期卡片',
      regressed: [],
      actions: [{ label: '做 5 张试试', hint: '直接进入考一遍，答错记为不熟悉', target: 'review' }],
      stats
    }
  }

  // 练了但一张都没答对：如实说，不用「学了 N 张」粉饰
  const headline =
    learnedThisWeek > 0
      ? `本周学会 ${learnedThisWeek} 张，复习 ${reviewedThisWeek} 次`
      : `本周练了 ${touchedThisWeek} 张，还没有答对过`

  const evidence =
    `活跃 ${activeDays} 天` +
    ` · 答错 ${wrongThisWeek} 次` +
    (newThisWeek ? ` · 新增 ${newThisWeek} 张` : '') +
    ` · 待复习 ${dueNow} 张`

  const actions: { label: string; hint: string; cardIds?: number[]; target?: 'review' | 'inbox' | 'decks' }[] = []
  if (dueNow > 0) actions.push({ label: `复习到期的 ${dueNow} 张`, hint: '直接进入考一遍，答错记为不熟悉', target: 'review' })
  else actions.push({ label: '学几张新卡', hint: '到牌组里挑一个开始', target: 'decks' })
  // 校验箱空着就不要再劝人去清理：点了什么都看不到，纯属白跑
  const pendingInbox = (
    db.prepare("SELECT COUNT(*) AS c FROM inbox_items WHERE status = 'pending'").get() as any
  ).c as number
  if (pendingInbox > 0) {
    actions.push({ label: '清理校验箱', hint: `${pendingInbox} 条草稿待核验`, target: 'inbox' })
  }

  return {
    ok: true,
    state: 'ok',
    headline,
    evidence,
    regressed: [],
    actions,
    stats
  }
}
