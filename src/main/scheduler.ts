import type { Rating, SchedulerParams } from '../shared/types'

export interface SchedInput {
  interval_days: number
  ease: number
  reps: number
  lapses: number
  state: string
}

export interface SchedOutput {
  interval_days: number
  ease: number
  reps: number
  lapses: number
  state: string
  due_at: number
}

const DAY_MS = 86_400_000

/**
 * 简化 SM-2：同一张卡在相同基数下，困难 < 良好 < 简单 的间隔严格递增，
 * 忘记则回落到短间隔（默认 10 分钟）。参数全部来自配置文件，可重置。
 */
export function schedule(
  card: SchedInput,
  rating: Rating,
  p: SchedulerParams,
  now: number = Date.now()
): SchedOutput {
  const base = card.state === 'new' ? 0 : card.interval_days || 0
  let ease = card.ease || p.initialEase
  let lapses = card.lapses || 0
  let interval: number

  if (rating === 'again') {
    lapses += 1
    ease = Math.max(p.minEase, ease - 0.2)
    interval = p.lapseInterval
  } else if (base <= 0) {
    const first = Math.max(1, Math.round(p.startInterval))
    const goodIvl = Math.max(first + 1, 2)
    if (rating === 'hard') interval = first
    else if (rating === 'good') interval = goodIvl
    else interval = Math.max(goodIvl + 2, Math.round(first * p.easyBonus) + 2)
    ease = clampEase(ease + delta(rating), p)
  } else {
    // 以 base 推三档，强制严格递增，保证单调性
    const hardIvl = Math.max(base + 1, Math.round(base * p.hardFactor))
    const goodIvl = Math.max(hardIvl + 1, Math.round(base * ease))
    const easyIvl = Math.max(goodIvl + 1, Math.round(base * ease * p.easyBonus))
    interval = rating === 'hard' ? hardIvl : rating === 'good' ? goodIvl : easyIvl
    ease = clampEase(ease + delta(rating), p)
  }

  interval = Math.min(interval, p.maxInterval)
  const state: string = interval < 0.5 ? 'learning' : 'review'

  return {
    interval_days: interval,
    ease,
    reps: (card.reps || 0) + 1,
    lapses,
    state,
    due_at: now + Math.round(interval * DAY_MS)
  }
}

function delta(rating: Rating): number {
  if (rating === 'hard') return -0.15
  if (rating === 'easy') return 0.15
  return 0.05
}

function clampEase(ease: number, p: SchedulerParams): number {
  return Math.min(p.maxEase, Math.max(p.minEase, Math.round(ease * 1000) / 1000))
}

/** 供 UI 预览四档按钮对应的间隔文案 */
export function previewIntervals(card: SchedInput, p: SchedulerParams): Record<Rating, number> {
  const now = Date.now()
  return {
    again: schedule(card, 'again', p, now).interval_days,
    hard: schedule(card, 'hard', p, now).interval_days,
    good: schedule(card, 'good', p, now).interval_days,
    easy: schedule(card, 'easy', p, now).interval_days
  }
}

export function formatInterval(days: number): string {
  if (Number.isNaN(days) || days <= 0) return '—'
  if (days < 1 / 1440) return '<1 分钟'
  if (days < 1 / 24) return `${Math.round(days * 1440)} 分钟`
  if (days < 1) return `${Math.round(days * 24)} 小时`
  if (days < 30) return `${Math.round(days)} 天`
  if (days < 365) return `${Math.round(days / 30)} 个月`
  return `${(days / 365).toFixed(1)} 年`
}
