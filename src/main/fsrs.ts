import type { Rating } from '../shared/types'

/** FSRS-4.5 默认权重 */
export const FSRS_VERSION = 'fsrs-4.5'
const W = [
  0.4872, 1.4003, 3.7145, 13.8206, 5.1618, 1.2298, 0.8975, 0.031, 1.6474, 0.1367, 1.0461, 2.1072,
  0.0793, 0.3246, 1.587, 0.2272, 2.8755
]
const DECAY = -0.5
const FACTOR = 19 / 81
const REQUEST_RETENTION = 0.9
const MAX_INTERVAL = 36500
const DAY_MS = 86_400_000

const RATING_VALUE: Record<Rating, number> = { again: 1, hard: 2, good: 3, easy: 4 }

export interface FsrsCardState {
  stability: number
  difficulty: number
  interval_days: number
  reps: number
  lapses: number
  state: string
  last_review_at?: number | null
}

export interface FsrsResult {
  stability: number
  difficulty: number
  interval_days: number
  reps: number
  lapses: number
  state: string
  due_at: number
  last_review_at: number
  retrievability: number
  algorithm_version: string
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))
const round3 = (v: number) => Math.round(v * 1000) / 1000

export function initStability(rating: number): number {
  return Math.max(W[rating - 1], 0.1)
}

export function initDifficulty(rating: number): number {
  return clamp(W[4] - (rating - 3) * W[5], 1, 10)
}

export function retrievability(elapsedDays: number, stability: number): number {
  if (stability <= 0) return 0
  return Math.pow(1 + Math.max(0, elapsedDays) / (9 * stability), DECAY)
}

export function nextDifficulty(difficulty: number, rating: number): number {
  const delta = difficulty - W[6] * (rating - 3)
  return clamp(W[7] * initDifficulty(4) + (1 - W[7]) * delta, 1, 10)
}

export function stabilityAfterRecall(
  difficulty: number,
  stability: number,
  r: number,
  rating: number
): number {
  const hardPenalty = rating === 2 ? W[15] : 1
  const easyBonus = rating === 4 ? W[16] : 1
  const value =
    stability *
    (1 +
      Math.exp(W[8]) *
        (11 - difficulty) *
        Math.pow(stability, -W[9]) *
        (Math.exp(W[10] * (1 - r)) - 1) *
        hardPenalty *
        easyBonus)
  return Math.max(value, 0.1)
}

export function stabilityAfterForget(difficulty: number, stability: number, r: number): number {
  const value =
    W[11] *
    Math.pow(difficulty, -W[12]) *
    (Math.pow(stability + 1, W[13]) - 1) *
    Math.exp(W[14] * (1 - r))
  return Math.max(value, 0.1)
}

export function intervalFromStability(stability: number): number {
  const raw = (stability / FACTOR) * (Math.pow(REQUEST_RETENTION, 1 / DECAY) - 1)
  return clamp(Math.round(raw), 1, MAX_INTERVAL)
}

/** 时长最短的"忘记"间隔：10 分钟（≈0.0069 天） */
const RELEARN_MINUTES = 10

export function scheduleFsrs(
  card: FsrsCardState,
  rating: Rating,
  now: number = Date.now()
): FsrsResult {
  const r = RATING_VALUE[rating]
  const isNew = !card.stability || card.stability <= 0 || card.state === 'new' || card.reps === 0

  let stability: number
  let difficulty: number
  let interval: number
  let reps = (card.reps || 0) + 1
  let lapses = card.lapses || 0
  let state: string
  let retriev: number

  if (isNew) {
    stability = initStability(r)
    difficulty = initDifficulty(r)
    retriev = 0
    interval = REQUEST_RETENTION > 0 ? intervalFromStability(stability) : 1
    state = 'review'
    if (r === 1) {
      interval = RELEARN_MINUTES / (24 * 60)
      state = 'learning'
      lapses += 1
    } else if (r === 2) {
      interval = Math.max(1, Math.round(interval * 0.8))
    }
  } else {
    const elapsedDays =
      card.last_review_at && card.last_review_at > 0
        ? (now - card.last_review_at) / DAY_MS
        : Math.max(0, card.interval_days || 0)
    const prevStability = card.stability
    const prevDifficulty = card.difficulty || initDifficulty(3)
    retriev = clamp(retrievability(elapsedDays, prevStability), 0, 1)

    if (r === 1) {
      stability = stabilityAfterForget(prevDifficulty, prevStability, retriev)
      difficulty = nextDifficulty(prevDifficulty, r)
      lapses += 1
      interval = RELEARN_MINUTES / (24 * 60)
      state = 'learning'
    } else {
      stability = stabilityAfterRecall(prevDifficulty, prevStability, retriev, r)
      difficulty = nextDifficulty(prevDifficulty, r)
      interval = intervalFromStability(stability)
      // 同档位不得比上次更短
      if (r === 2) interval = Math.max(1, Math.round(interval * 0.85))

      /*
       * 同一天里连着复习第二遍时，检索成功率 R ≈ 1，
       * 而稳定性增益项是 (exp(W10·(1-R)) - 1) —— 在 R = 1 时正好为 0。
       * 于是三档算出来的间隔全是 intervalFromStability 的下限 1 天，
       * 界面上「困难 / 一般 / 简单」就都显示「1 天」，等于三个按钮没区别。
       * 这里按档位相对上次间隔补一个下限，并保证严格递增。
       */
      const prevIvl = Math.max(1, Math.round(card.interval_days || 1))
      const floor = r === 2 ? prevIvl : r === 3 ? prevIvl + 1 : Math.max(prevIvl + 2, Math.round(prevIvl * 1.5))
      interval = Math.max(interval, floor)
      state = 'review'
    }
    stability = Math.max(stability, 0.1)
  }

  interval = clamp(interval, RELEARN_MINUTES / (24 * 60), MAX_INTERVAL)

  return {
    stability: round3(stability),
    difficulty: round3(difficulty),
    interval_days: round3(interval),
    reps,
    lapses,
    state,
    due_at: now + Math.round(interval * DAY_MS),
    last_review_at: now,
    retrievability: Math.round(retriev * 1000) / 1000,
    algorithm_version: FSRS_VERSION
  }
}

/** 四档间隔预览（供评分按钮显示） */
export function previewFsrs(card: FsrsCardState): Record<Rating, number> {
  const now = Date.now()
  return {
    again: scheduleFsrs(card, 'again', now).interval_days,
    hard: scheduleFsrs(card, 'hard', now).interval_days,
    good: scheduleFsrs(card, 'good', now).interval_days,
    easy: scheduleFsrs(card, 'easy', now).interval_days
  }
}
