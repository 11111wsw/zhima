import { useCallback, useEffect, useState } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  BookOpen,
  Clock,
  FileText,
  Shuffle,
  Search,
  Sparkles,
  Star,
  Upload
} from 'lucide-react'
import type { Deck, JumpItem } from '../../../shared/types'
import type { View } from '../App'
import { Btn, Empty, Panel } from '../components/ui'

interface GoalSnap {
  learnTarget: number
  learnDone: number
  reviewTarget: number
  reviewDone: number
  newPool: number
  message: string
}

/** 快捷入口的图标按类型指定，同一种跳转永远长一个样 */
const JUMP_ICON: Record<JumpItem['kind'], typeof BookOpen> = {
  resumeReader: BookOpen,
  resumeCard: FileText,
  resumeSession: Clock,
  inbox: Sparkles,
  favorite: Star,
  randomDeck: Shuffle
}

export default function Home(props: {
  decks: Deck[]
  onLearn: (cardIds: number[]) => void
  onReviewDue: (cardIds: number[]) => void
  onPractice: (cardIds: number[], intensity?: 'browse' | 'test') => void
  /** 快捷入口「接着上次的题」：真的续接上一轮没做完的会话 */
  onResumeSession: () => void
  onOpenDeck: (deckId: number) => void
  onOpenReader: (pdfId: number, page: number) => void
  onGo: (v: View) => void
}) {
  const api = window.api
  const [goal, setGoal] = useState<GoalSnap | null>(null)
  const [leech, setLeech] = useState(0)
  const [weekly, setWeekly] = useState<any>(null)
  const [busy, setBusy] = useState(false)
  const [jumps, setJumps] = useState<JumpItem[]>([])

  const loadGoal = useCallback(() => {
    api.goal.snapshot().then(setGoal)
  }, [api])

  /** 快捷入口每次进首页都重抽一次：候选池由主进程按「现在真的能跳过去」筛好 */
  const loadJumps = useCallback(() => {
    api.jumps
      .options(4)
      .then(setJumps)
      .catch(() => setJumps([]))
  }, [api])

  useEffect(() => {
    loadGoal()
    loadJumps()
    api.leech.count().then(setLeech)
    api.weekly.report().then(setWeekly)
  }, [api, loadGoal, loadJumps])

  // 窗口重新获得焦点时刷新，做完一轮回到首页数字能立刻跟上；顺带换一批入口
  useEffect(() => {
    const onFocus = () => {
      loadGoal()
      loadJumps()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [loadGoal, loadJumps])

  const learnTarget = goal?.learnTarget ?? 0
  const learnDone = goal?.learnDone ?? 0
  const reviewTarget = goal?.reviewTarget ?? 0
  const reviewDone = goal?.reviewDone ?? 0

  const learnLeft = Math.max(0, learnTarget - learnDone)
  const reviewLeft = Math.max(0, reviewTarget - reviewDone)

  const learnPct = learnTarget === 0 ? 100 : Math.min(100, Math.round((learnDone / learnTarget) * 100))
  const reviewPct = reviewTarget === 0 ? 100 : Math.min(100, Math.round((reviewDone / reviewTarget) * 100))

  const recentDecks = props.decks.slice(0, 6)

  const startLearn = async () => {
    setBusy(true)
    try {
      const ids = await api.goal.learnQueue()
      if (!ids.length) {
        props.onGo('decks')
        return
      }
      props.onLearn(ids)
    } finally {
      setBusy(false)
    }
  }

  const startReview = async () => {
    setBusy(true)
    try {
      const ids = await api.goal.reviewQueue()
      if (!ids.length) return
      props.onReviewDue(ids)
    } finally {
      setBusy(false)
    }
  }

  /** 点快捷入口：每种 kind 对应一个明确动作，点了一定有反应 */
  const doJump = (j: JumpItem) => {
    switch (j.kind) {
      case 'resumeReader':
        if (j.pdfId) props.onOpenReader(j.pdfId, j.page || 1)
        return
      case 'resumeCard':
      case 'favorite':
        // 「回看」「随机翻」就是看一眼：直接进看一遍，不再先问一遍强度
        if (j.cardId) props.onPractice([j.cardId], 'browse')
        return
      case 'resumeSession':
        // 真的去接那一轮（原来的实现只是重新抽一批到期卡，和「还剩 N 张」对不上）
        props.onResumeSession()
        return
      case 'inbox':
        props.onGo('inbox')
        return
      case 'randomDeck':
        if (j.deckId) props.onOpenDeck(j.deckId)
        return
      default:
        return
    }
  }

  return (
    <div className="home">
      <div className="home-col">
        <Panel
          title="今日进度"
          className="home-hero"
          actions={
            leech > 0 ? (
              <button className="chip" onClick={() => props.onGo('errors')}>
                <AlertTriangle size={12} strokeWidth={1.5} /> {leech} 张顽固卡
              </button>
            ) : undefined
          }
        >
          <div className="goal-block">
            <div className="goal-head">
              <span className="goal-name">
                <BookOpen size={14} strokeWidth={1.5} />
                今日应学
              </span>
              <span className="goal-num">
                {learnDone}/{learnTarget}
              </span>
            </div>
            <div className="progress-track">
              <div className="progress-fill" style={{ width: `${learnPct}%` }} />
            </div>
          </div>

          <div className="goal-block">
            <div className="goal-head">
              <span className="goal-name">
                <Sparkles size={14} strokeWidth={1.5} />
                今日复习
              </span>
              <span className="goal-num">
                {reviewDone}/{reviewTarget}
              </span>
            </div>
            <div className="progress-track">
              <div className="progress-fill alt" style={{ width: `${reviewPct}%` }} />
            </div>
          </div>

          <div className="row" style={{ marginTop: 14 }}>
            <div className="spacer" />
            <div className="row" style={{ gap: 8 }}>
              <Btn onClick={startReview} disabled={busy || reviewLeft === 0}>
                复习到期 {reviewLeft > 0 ? reviewLeft : ''}
              </Btn>
              <Btn variant="primary" onClick={startLearn} disabled={busy}>
                学习新卡 {learnLeft > 0 ? learnLeft : ''}
              </Btn>
            </div>
          </div>
        </Panel>

        <Panel
          title="最近牌组"
          className="home-grow"
          actions={
            <Btn variant="ghost" onClick={() => props.onGo('decks')}>
              全部
              <ArrowRight size={14} strokeWidth={1.5} />
            </Btn>
          }
        >
          {recentDecks.length === 0 ? (
            <Empty text="还没有牌组" action={<Btn onClick={() => props.onGo('decks')}>去牌组新建</Btn>} />
          ) : (
            <div className="list">
              {recentDecks.map((d) => (
                <button key={d.id} className="list-row clickable" onClick={() => props.onOpenDeck(d.id)}>
                  <div className="thumb">
                    <Sparkles size={18} strokeWidth={1.5} />
                  </div>
                  <div className="list-main">
                    <div className="list-title">{d.name}</div>
                    <div className="list-sub">
                      到期 {d.due_count ?? 0} · 共 {d.card_count ?? 0} 张
                    </div>
                  </div>
                  <div className="list-actions">
                    <ArrowRight size={15} strokeWidth={1.5} style={{ color: 'var(--muted)' }} />
                  </div>
                </button>
              ))}
            </div>
          )}
        </Panel>
      </div>

      <div className="home-col">
        <Panel title="本周学习" className="home-grow">
          {!weekly ? (
            <Empty text="读取中…" />
          ) : (
            <div className="weekly-wrap">
              <div className={`weekly-headline ${weekly.state}`}>{weekly.headline}</div>
              {weekly.evidence && <div className="weekly-evidence">{weekly.evidence}</div>}

              <div className="weekly-actions">
                {weekly.actions.map((a: any, i: number) => (
                  <button
                    key={i}
                    className="weekly-action"
                    onClick={() => {
                      if (a.cardIds?.length) {
                        props.onPractice(a.cardIds)
                        return
                      }
                      if (a.target === 'review') {
                        startReview()
                        return
                      }
                      if (a.target === 'inbox') {
                        props.onGo('inbox')
                        return
                      }
                      if (a.target === 'decks') {
                        props.onGo('decks')
                        return
                      }
                      props.onGo('home')
                    }}
                  >
                    <span className="weekly-action-label">{a.label}</span>
                    <span className="weekly-action-hint">{a.hint}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </Panel>

        <Panel
          title="快捷入口"
          className="home-quick"
          actions={
            <Btn variant="ghost" onClick={loadJumps} title="换一批">
              <Shuffle size={13} strokeWidth={1.5} />
              换一批
            </Btn>
          }
        >
          <div className="quick-list">
            {jumps.map((j) => {
              const Icon = JUMP_ICON[j.kind] || ArrowRight
              return (
                <button
                  key={`${j.kind}-${j.cardId ?? j.pdfId ?? j.deckId ?? ''}`}
                  className="quick-row"
                  onClick={() => doJump(j)}
                >
                  <span className="quick-row-icon">
                    <Icon size={15} strokeWidth={1.5} />
                  </span>
                  <span className="quick-row-main">
                    <span className="quick-row-label">{j.label}</span>
                    <span className="quick-row-hint">{j.hint}</span>
                  </span>
                  <ArrowRight size={14} strokeWidth={1.5} className="quick-row-go" />
                </button>
              )
            })}
            <button className="quick-btn" onClick={startLearn}>
              <BookOpen size={16} strokeWidth={1.5} />
              学新卡
            </button>
            <button className="quick-btn" onClick={() => props.onGo('import')}>
              <Upload size={16} strokeWidth={1.5} />
              导入文档
            </button>
            <button className="quick-btn" onClick={() => props.onGo('words')}>
              <Search size={16} strokeWidth={1.5} />
              查词
            </button>
            <button className="quick-btn" onClick={() => props.onGo('favorites')}>
              <Star size={16} strokeWidth={1.5} />
              收藏
            </button>
          </div>
        </Panel>
      </div>
    </div>
  )
}
