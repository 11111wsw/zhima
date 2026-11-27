import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  Clock,
  CornerUpLeft,
  Eye,
  Info,
  Pencil,
  Play,
  RotateCcw
} from 'lucide-react'
import type { Card, CardExplanation, ExamQuestion, Rating, ReviewMode, ReviewSessionRow } from '../../../shared/types'
import { Btn } from '../components/ui'
import CardView from '../components/CardView'
import { FavPicker, FavStar } from '../components/FavPicker'
import { matchAccel, prettyAccel, resolveShortcuts, type ShortcutKey } from '../shortcuts'

interface Props {
  deckId?: number
  deckName?: string
  cardIds?: number[]
  /** 「今日应学」= learn，「今日复习」= review；决定这一轮的作答记到哪套进度里 */
  surface?: 'learn' | 'review'
  /** 侧边栏「卡片」进来：接着上次没做完的那一轮，按原来的强度继续 */
  resume?: boolean
  /** 周报等入口直接开考：跳过选择页，用指定强度和范围开始 */
  autoStart?: { mode: ReviewMode; intensity: 'browse' | 'recall' | 'test' }
  onExit: () => void
  onRefresh: () => Promise<void>
  toast: (text: string, type?: 'info' | 'error') => void
}

type Intensity = 'browse' | 'recall' | 'test'

const INTENSITIES: { id: Intensity; label: string; desc: string }[] = [
  { id: 'browse', label: '看一遍', desc: '直接翻正反面，不计分，不改复习进度' },
  { id: 'recall', label: '背一遍', desc: '先想后揭晓，自己评难度' },
  { id: 'test', label: '考一遍', desc: '四选一，答错自动记为不熟悉' }
]

const MODES: { id: ReviewMode; label: string }[] = [
  { id: 'review', label: '到期复习' },
  { id: 'new', label: '新卡' },
  { id: 'wrong', label: '错题' },
  { id: 'random', label: '随机' },
  { id: 'image', label: '图片卡' }
]

const RATINGS: { key: Rating; label: string; hint: string; cls: string }[] = [
  { key: 'again', label: '忘记', hint: 'Z', cls: 'again' },
  { key: 'hard', label: '困难', hint: 'X', cls: 'hard' },
  { key: 'good', label: '一般', hint: 'C', cls: 'good' },
  { key: 'easy', label: '简单', hint: 'V', cls: 'easy' }
]

function fmt(days: number): string {
  if (!days || days <= 0) return '—'
  // 阈值从细到粗，别把 10 分钟写成「<1 分钟」
  if (days < 1 / 1440) return '<1 分钟'
  if (days < 1 / 24) return `${Math.round(days * 1440)} 分钟`
  if (days < 1) return `${Math.round(days * 24)} 小时`
  if (days < 30) return `${Math.round(days)} 天`
  if (days < 365) return `${Math.round(days / 30)} 个月`
  return `${(days / 365).toFixed(1)} 年`
}

export default function Review({
  deckId,
  deckName,
  cardIds,
  surface = 'review',
  resume,
  autoStart,
  onExit,
  onRefresh,
  toast
}: Props) {
  const api = window.api
  const [stage, setStage] = useState<'intensity' | 'mode' | 'session'>('intensity')
  const [intensity, setIntensity] = useState<Intensity>(autoStart?.intensity || 'recall')
  const [counts, setCounts] = useState({
    new: 0,
    review: 0,
    wrong: 0,
    random: 0,
    image: 0,
    total: 0
  })
  const [session, setSession] = useState<ReviewSessionRow | null>(null)
  const [cards, setCards] = useState<Card[]>([])
  const [cursor, setCursor] = useState(0)
  const [revealed, setRevealed] = useState(false)
  const [examQ, setExamQ] = useState<ExamQuestion | null>(null)
  /** 考一遍：cardId → 选了第几个。答完停在原地，由用户手动切下一题 */
  const [answeredIdx, setAnsweredIdx] = useState<Record<number, number>>({})
  const [examFallback, setExamFallback] = useState(false)
  const [examLoading, setExamLoading] = useState(false)
  const [sc, setSc] = useState<Record<ShortcutKey, string>>(() => resolveShortcuts())

  useEffect(() => {
    api.settings.get().then((c: any) => setSc(resolveShortcuts(c?.shortcuts))).catch(() => {})
  }, [api])
  const [previews, setPreviews] = useState<Record<Rating, number> | null>(null)
  const [explain, setExplain] = useState<CardExplanation | null>(null)
  const [showWhy, setShowWhy] = useState(false)
  const [resumed, setResumed] = useState(false)
  const [undoDepth, setUndoDepth] = useState(0)
  const [hint, setHint] = useState('')
  /* 做题时也能顺手收藏：星标亮不亮 + 是否打开选择器 */
  const [favOn, setFavOn] = useState(false)
  const [favOpen, setFavOpen] = useState(false)
  const busyRef = useRef(false)
  const startRef = useRef(Date.now())

  const reviewScope = useMemo(() => (deckId ? { deckId } : {}), [deckId])
  const reloadCounts = useCallback(() => {
    api.review2.modes(reviewScope).then(setCounts)
  }, [api, reviewScope])

  useEffect(() => {
    reloadCounts()
  }, [reloadCounts])

  const autoRef = useRef(false)
  useEffect(() => {
    if (autoRef.current) return
    // 周报「复习到期的 N 张」：直接开考，不再让人多选一次
    if (autoStart) {
      autoRef.current = true
      start(autoStart.mode, autoStart.intensity)
      return
    }
    if (!cardIds || !cardIds.length) return
    autoRef.current = true
    const run = async () => {
      const scope: Record<string, unknown> = { cardIds }
      const r = await api.review2.start('wrong', scope, 'recall')
      setSession(r.session)
      setCards(r.cards)
      setCursor(r.session.cursor)
      setResumed(r.resumed)
      setUndoDepth(Math.max(0, r.session.answered))
      setStage('session')
    }
    run()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cardIds, autoStart])

  /* 侧边栏「卡片」：接着上次没做完的那一轮（保留原来的强度），没有就退回最近看过的一张卡 */
  useEffect(() => {
    if (!resume) return
    let alive = true
    ;(async () => {
      const r = await api.review2.resumeLatest()
      if (!alive) return
      if (r) {
        setIntensity((r.session as any).intensity || 'recall')
        setSession(r.session)
        setCards(r.cards)
        setCursor(Math.min(r.session.cursor, Math.max(0, r.cards.length - 1)))
        setResumed(true)
        setUndoDepth(Math.max(0, r.session.answered))
        setStage('session')
        return
      }
      // 自由浏览：优先接着上次那张卡，取不到就随便挑一张开个头
      const last = await api.cardNav.last()
      let c = last ? await api.cards.get(last.cardId) : null
      if (!c) {
        const few = await api.cards.list({ limit: 1 })
        c = few[0] || null
      }
      if (!alive) return
      if (!c) {
        setStage('intensity')
        return
      }
      setIntensity('browse')
      setCards([c])
      setCursor(0)
      setStage('session')
    })()
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resume])

  const card = cards[cursor]
  const chosen = card ? (answeredIdx[card.id] ?? null) : null

  const loadMeta = useCallback(
    async (c: Card | undefined) => {
      if (!c) {
        setPreviews(null)
        setExplain(null)
        return
      }
      const [p, ex] = await Promise.all([api.review2.preview(c.id), api.review2.explain(c.id)])
      setPreviews(p)
      setExplain(ex)
    },
    [api]
  )

  useEffect(() => {
    if (stage !== 'session') return
    loadMeta(cards[cursor])
    // 记住最近看过的卡（侧边栏「卡片」能跳回来）
    if (cards[cursor]) api.cardNav.setLast(cards[cursor].id).catch(() => {})
    // 换卡时把星标状态一并刷新，免得上张卡的收藏状态串到这张
    const cid = cards[cursor]?.id
    if (cid) {
      api.fav
        .cardGroups(cid)
        .then((gs) => setFavOn(gs.length > 0))
        .catch(() => setFavOn(false))
    } else {
      setFavOn(false)
    }
    const cur = cards[cursor]
    setRevealed(intensity === 'browse' || (!!cur && answeredIdx[cur.id] != null))
    startRef.current = Date.now()
    // 只累计浏览次数（用于「看一遍」的进度），不再弹任何提示
    if (intensity === 'browse' && cards[cursor]) {
      api.review2.view(cards[cursor].id)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage, cursor, cards, intensity, loadMeta, api])

  const submit = useCallback(
    async (rating: Rating) => {
      if (!session || busyRef.current) return
      const c = cards[cursor]
      if (!c) return
      busyRef.current = true
      try {
        await api.review2.answer(session.id, c.id, rating, {
          elapsedMs: Date.now() - startRef.current,
          intensity,
          surface
        } as any)
        setUndoDepth((d) => d + 1)
        setCursor((v) => v + 1)
        await onRefresh()
      } finally {
        busyRef.current = false
      }
    },
    [api, session, cards, cursor, onRefresh, intensity, surface]
  )

  /* 考一遍：进会话时先预热一批题目（AI 生成），再逐张取缓存好的题 */
  useEffect(() => {
    if (stage !== 'session' || intensity !== 'test' || examFallback) return
    const ids = cards.map((c) => c.id).slice(0, 15)
    if (!ids.length) return
    api.exam
      .warm(ids, 10)
      .then((r) => {
        if (r.needApi) setExamFallback(true)
      })
      .catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage, intensity, cards.length > 0, examFallback])

  useEffect(() => {
    if (stage !== 'session' || intensity !== 'test' || !card || examFallback) return
    let alive = true
    setExamQ(null)
    setExamLoading(true)
    api.exam
      .get(card.id)
      .then((q) => {
        if (!alive) return
        if (q.options.length >= 3) setExamQ(q)
        else setExamQ(q) // 也保留（界面会显示 needApi 提示）
      })
      .catch(() => alive && setExamQ(null))
      .finally(() => alive && setExamLoading(false))
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage, intensity, card?.id, examFallback])

  /* 考一遍：作答后只记录评分（写调度 + 标不熟悉），停在原地等用户手动切下一题 */
  const recordExam = useCallback(
    async (idx: number) => {
      const c = cards[cursor]
      if (!c || !session || busyRef.current) return
      if (answeredIdx[c.id] != null) return
      const ok = !!examQ?.options?.[idx]?.correct
      setAnsweredIdx((m) => ({ ...m, [c.id]: idx }))
      setRevealed(true)
      busyRef.current = true
      try {
        await api.review2.answer(session.id, c.id, ok ? 'good' : 'again', {
          elapsedMs: Date.now() - startRef.current,
          selectedOption: idx + 1,
          intensity: 'test',
          surface
        } as any)
        setUndoDepth((d) => d + 1)
        await onRefresh()
      } finally {
        busyRef.current = false
      }
    },
    [api, cards, cursor, session, answeredIdx, examQ, onRefresh, surface]
  )

  const pickOption = (i: number) => {
    if (chosen !== null || !examQ?.options?.[i]) return
    recordExam(i)
  }

  const gotoNext = () => {
    if (cursor < cards.length - 1) setCursor((v) => v + 1)
    else finish()
  }
  const gotoPrev = () => setCursor((v) => Math.max(0, v - 1))

  const start = async (mode: ReviewMode, intens: Intensity = intensity) => {
    const scope: Record<string, unknown> = cardIds?.length ? { cardIds } : deckId ? { deckId } : {}
    const r = await api.review2.start(mode, scope, intens, surface)
    setSession(r.session)
    setCards(r.cards)
    setCursor(r.session.cursor)
    setResumed(r.resumed)
    setUndoDepth(Math.max(0, r.session.answered))
    setStage('session')
    if (!r.session.queue.length) toast('这个范围下暂时没有卡片', 'error')
  }

  const undo = useCallback(async () => {
    if (!session) return
    const r = await api.review2.undo(session.id)
    if (!r) {
      toast('没有可撤销的评分', 'error')
      return
    }
    const s = await api.review2.session(session.id)
    if (s) {
      setSession(s)
      setCursor(s.cursor)
      setUndoDepth(s.answered)
    }
    setRevealed(false)
    toast(`已撤销（还可撤 ${r.remaining} 次）`)
    await onRefresh()
  }, [api, session, toast, onRefresh])

  const finish = async () => {
    if (session) await api.review2.finish(session.id)
    await onRefresh()
    setStage('intensity')
    setSession(null)
    reloadCounts()
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (stage !== 'session') return
      // 收藏窗开着时不接管按键，否则在新建议名输入框里打 z/v 会直接给卡片评分
      if (favOpen) return
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        undo()
        return
      }
      if (e.key === 'i' || e.key === 'I') {
        setShowWhy((v) => !v)
        return
      }
      if (intensity === 'browse') {
        // 看一遍：上一张 / 下一张（可配置）
        if (matchAccel(e, sc.prevCard)) {
          e.preventDefault()
          setCursor((v) => Math.max(0, v - 1))
          return
        }
        if (matchAccel(e, sc.nextCard)) {
          e.preventDefault()
          setCursor((v) => Math.min(cards.length, v + 1))
          return
        }
        if (matchAccel(e, sc.reveal)) e.preventDefault()
        return
      }
      // 考一遍（AI 选项）：1–4 / A–D 选择；上一张 / 下一张 / 下一题 用可配置键
      if (intensity === 'test' && (examQ?.options?.length ?? 0) >= 3 && !examFallback) {
        const k = e.key.toLowerCase()
        const idx =
          ['1', '2', '3', '4'].indexOf(k) >= 0
            ? ['1', '2', '3', '4'].indexOf(k)
            : ['a', 'b', 'c', 'd'].indexOf(k)
        if (idx >= 0 && chosen === null) {
          e.preventDefault()
          pickOption(idx)
          return
        }
        if (matchAccel(e, sc.prevCard)) {
          e.preventDefault()
          gotoPrev()
          return
        }
        if (matchAccel(e, sc.nextCard) || matchAccel(e, sc.examNext)) {
          e.preventDefault()
          gotoNext()
          return
        }
        return
      }
      if (matchAccel(e, sc.reveal)) {
        e.preventDefault()
        if (!revealed) setRevealed(true)
        return
      }
      if (!revealed) return
      if (intensity === 'test') {
        if (matchAccel(e, sc.rateAgain)) submit('again')
        if (matchAccel(e, sc.rateGood)) submit('good')
        return
      }
      const pairs: [string, Rating][] = [
        [sc.rateAgain, 'again'],
        [sc.rateHard, 'hard'],
        [sc.rateGood, 'good'],
        [sc.rateEasy, 'easy']
      ]
      for (const [acc, rating] of pairs) {
        if (matchAccel(e, acc)) {
          submit(rating)
          return
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [stage, revealed, intensity, submit, undo, cards.length, sc, cursor, examQ, chosen, examFallback, favOpen])

  if (stage === 'intensity') {
    return (
      <div className="setup-wrap">
        <div className="setup-panel">
          <div className="setup-head">
            <div className="setup-kicker">复习</div>
            <h2 className="setup-title">{deckName || '全部卡片'}</h2>
            <div className="setup-sub">共 {counts.total} 张卡 · 选一种强度开始</div>
          </div>
          <div className="setup-grid three">
            {INTENSITIES.map((it) => (
              <button
                key={it.id}
                className="mode-card setup-mode"
                onClick={() => {
                  setIntensity(it.id)
                  setStage('mode')
                }}
              >
                <div className="mode-label">
                  {it.id === 'browse' ? (
                    <Eye size={15} strokeWidth={1.5} />
                  ) : it.id === 'test' ? (
                    <Clock size={15} strokeWidth={1.5} />
                  ) : (
                    <Pencil size={15} strokeWidth={1.5} />
                  )}
                  {it.label}
                </div>
                <div className="mode-desc">{it.desc}</div>
              </button>
            ))}
          </div>
          <div className="setup-foot">
            <span className="setup-hint">看一遍：← → 翻卡　背一遍：空格揭晓、Z X C V 评分　考一遍：1–4 选答案、← → 换题</span>
            <div className="spacer" />
            <Btn variant="ghost" onClick={onExit}>
              返回
            </Btn>
          </div>
        </div>
      </div>
    )
  }

  if (stage === 'mode') {
    const label = INTENSITIES.find((i) => i.id === intensity)?.label
    return (
      <div className="setup-wrap">
        <div className="setup-panel">
          <div className="setup-head">
            <div className="setup-kicker">{label}</div>
            <h2 className="setup-title">选范围</h2>
            <div className="setup-sub">
              {deckName ? `${deckName} · 共 ${counts.total} 张` : `共 ${counts.total} 张`}
            </div>
          </div>
          <div className="setup-grid">
            {MODES.map((m) => {
              const n = (counts as Record<string, number>)[m.id] ?? 0
              return (
                <button key={m.id} className="mode-card" onClick={() => start(m.id)} disabled={n === 0}>
                  <div className="mode-label">
                    <Play size={14} strokeWidth={1.5} />
                    {m.label}
                  </div>
                  <div className="mode-count">{n}</div>
                </button>
              )
            })}
          </div>
          <div className="setup-foot">
            <Btn variant="ghost" onClick={() => setStage('intensity')}>
              返回
            </Btn>
            <div className="spacer" />
            <Btn variant="ghost" onClick={onExit}>
              退出
            </Btn>
          </div>
        </div>
      </div>
    )
  }

  if (!card) {
    return (
      <div className="setup-wrap">
        <div className="setup-panel setup-done">
          <div className="setup-kicker">复习</div>
          <h2 className="setup-title">这一轮过完了</h2>
          <div className="setup-sub">共 {cards.length} 张</div>
          <div className="setup-foot center">
            <Btn onClick={finish}>再来一轮</Btn>
            <Btn variant="primary" onClick={onExit}>
              退出
            </Btn>
          </div>
        </div>
      </div>
    )
  }

  const examMode = intensity === 'test' && !examFallback && (examQ?.options?.length ?? 0) >= 3

  return (
    <div className="review-wrap">
      <div className="review-top">
        <Btn variant="ghost" onClick={onExit}>
          <ArrowLeft size={15} strokeWidth={1.5} />
          退出
        </Btn>
        <span>卡片</span>
        {deckName && <span>{deckName}</span>}
        {resumed && <span className="tag primary">已接上次</span>}
        <div className="spacer" />
        <span>{`${cursor + 1} / ${cards.length}`}</span>
        <FavStar active={favOn} onClick={() => setFavOpen(true)} title={favOn ? '已收藏' : '收藏这张卡'} />
        {intensity !== 'browse' && (
          <Btn variant="ghost" onClick={undo} disabled={undoDepth === 0} title="Ctrl+Z">
            <CornerUpLeft size={14} strokeWidth={1.5} />
            {undoDepth}
          </Btn>
        )}
      </div>

      <div className="card-stage">
        {examMode && examQ ? (
          <div className="exam-block">
            <div className="exam-meta">
              {examQ.topic && <span className="exam-chip">{examQ.topic}</span>}
              {examQ.difficulty && <span className="exam-chip">{examQ.difficulty}</span>}
              <span className="exam-chip">
                {examQ.source === 'ai'
                  ? examQ.verified
                    ? 'AI 出题 · 已自检'
                    : 'AI 出题'
                  : examQ.source === 'card'
                    ? '卡片自带'
                    : '规则生成'}
              </span>
            </div>
            <div className="exam-question">{examQ.question || card?.front}</div>
            <div className="exam-options">
              {examQ.options.map((o, i) => {
                const state =
                  chosen === null ? '' : o.correct ? 'right' : chosen === i ? 'wrong' : 'dim'
                return (
                  <button
                    key={i}
                    className={`exam-opt ${state}`}
                    onClick={() => pickOption(i)}
                    disabled={chosen !== null}
                  >
                    <span className="exam-key">{String.fromCharCode(65 + i)}</span>
                    <span className="exam-opt-text">{o.text}</span>
                  </button>
                )
              })}
            </div>
            {chosen !== null &&
              (() => {
                const ok = chosen >= 0 && !!examQ.options[chosen]?.correct
                const answerText = examQ.options.find((o) => o.correct)?.text || ''
                const why =
                  examQ.explain ||
                  examQ.options.find((o) => o.correct)?.why ||
                  ''
                return (
                  <div className={`exam-result ${ok ? 'ok' : 'bad'}`}>
                    <div className="exam-result-title">
                      {ok ? '回答正确' : `正确答案是 ${String.fromCharCode(65 + examQ.answerIndex)}`}
                      {!ok && answerText && <span className="exam-answer-text">{answerText}</span>}
                    </div>
                    {why && <div className="exam-result-why">{why}</div>}
                    {examQ.source === 'rule' && (
                      <div className="exam-result-note">（本题按库内同类卡片生成，仅供自测）</div>
                    )}
                    {examQ.source === 'card' && (
                      <div className="exam-result-note">（本题直接使用卡片自带的选项）</div>
                    )}
                    {!!examQ.refs?.length && (
                      <div className="exam-refs">
                        <span className="exam-refs-title">出题参考</span>
                        {examQ.refs.map((r, i) => (
                          <a
                            key={`${r.url}-${i}`}
                            className="exam-ref"
                            href={r.url}
                            target="_blank"
                            rel="noreferrer"
                            title={r.snippet || r.title}
                          >
                            {i + 1}. {r.title || r.url}
                          </a>
                        ))}
                      </div>
                    )}
                  </div>
                )
              })()}
          </div>
        ) : (
          <>
            <CardView card={card} revealed={revealed} />

          </>
        )}

        {intensity === 'test' && !examMode && examQ?.needApi && (
          <div className="exam-needapi">
            <div className="exam-needapi-title">这一张没有可用的选项</div>
            <div className="exam-needapi-body">{examQ.error}</div>
            <div className="exam-needapi-actions">
              <Btn onClick={() => setExamFallback(true)}>改为自评对错（背一遍模式）</Btn>
            </div>
          </div>
        )}

        {showWhy && explain && (
          <div className="why-box">
            <div className="why-title">
              <Info size={13} strokeWidth={1.5} /> 调度依据
            </div>
            <div className="why-body">{explain.reason}</div>
            <div className="why-grid">
              <span>算法</span>
              <span className="mono">{explain.algorithmVersion}</span>
              <span>状态</span>
              <span className="mono">{explain.state}</span>
              <span>上次评分</span>
              <span className="mono">{explain.lastRating || '—'}</span>
              <span>当前间隔</span>
              <span className="mono">{fmt(explain.intervalDays)}</span>
              <span>稳定性</span>
              <span className="mono">{explain.stability ? explain.stability.toFixed(2) : '—'}</span>
              <span>难度</span>
              <span className="mono">{explain.difficulty ? explain.difficulty.toFixed(2) : '—'}</span>
              <span>可回忆</span>
              <span className="mono">
                {explain.retrievability == null ? '—' : `${Math.round(explain.retrievability * 100)}%`}
              </span>
            </div>
          </div>
        )}
      </div>

      {hint && intensity === 'browse' && (
        <div className="hint-bar" onClick={() => setHint('')}>
          {hint}
        </div>
      )}

      {intensity === 'browse' ? (
        <div className="rating-row">
          <button
            className="rating-btn"
            onClick={() => setCursor((v) => Math.max(0, v - 1))}
            disabled={cursor === 0}
            title="上一张（←）"
          >
            <span className="k">上一张</span>
            <span className="v">←</span>
          </button>
          <button
            className="rating-btn"
            onClick={() => setCursor((v) => Math.min(cards.length, v + 1))}
            title="下一张（→）"
          >
            <span className="k">{cursor >= cards.length - 1 ? '完成本轮' : '下一张'}</span>
            <span className="v">→</span>
          </button>
        </div>
      ) : examMode ? (
        chosen === null ? (
          <div className="exam-foot">
            {examLoading
              ? '正在出题…'
              : `点选项作答，也可按 1–4 / A–D　·　上一张 ${prettyAccel(sc.prevCard)}　下一张 ${prettyAccel(sc.nextCard)}`}
          </div>
        ) : (
          <div className="rating-row">
            <button className="rating-btn" onClick={gotoPrev} disabled={cursor === 0}>
              <span className="k">上一张</span>
              <span className="v">{prettyAccel(sc.prevCard)}</span>
            </button>
            <button className="rating-btn good" onClick={gotoNext}>
              <span className="k">{cursor >= cards.length - 1 ? '完成本轮' : '下一张'}</span>
              <span className="v">{prettyAccel(sc.nextCard)}</span>
            </button>
          </div>
        )
      ) : intensity === 'test' ? (
        <div className="rating-row">
          {revealed ? (
            <>
              <button className="rating-btn again" onClick={() => submit('again')}>
                <span className="k">
                  错 <span style={{ fontSize: 11, color: 'var(--muted)' }}>Z</span>
                </span>
                <span className="v">进错题</span>
              </button>
              <button className="rating-btn good" onClick={() => submit('good')}>
                <span className="k">
                  对 <span style={{ fontSize: 11, color: 'var(--muted)' }}>X</span>
                </span>
                <span className="v">通过</span>
              </button>
            </>
          ) : (
            <button className="rating-btn" onClick={() => setRevealed(true)}>
              <span className="k">揭晓</span>
              <span className="v">空格</span>
            </button>
          )}
        </div>
      ) : revealed ? (
        <div className="rating-row">
          {RATINGS.map((r) => (
            <button key={r.key} className={`rating-btn ${r.cls}`} onClick={() => submit(r.key)}>
              <span className="k">
                {r.label}{' '}
                <span style={{ color: 'var(--muted)', fontSize: 11 }}>
                  {prettyAccel(
                    sc[{ again: 'rateAgain', hard: 'rateHard', good: 'rateGood', easy: 'rateEasy' }[r.key] as ShortcutKey]
                  )}
                </span>
              </span>
              <span className="v">{previews ? fmt(previews[r.key]) : '—'}</span>
            </button>
          ))}
        </div>
      ) : (
        <div className="rating-row">
          <button className="rating-btn" onClick={() => setRevealed(true)}>
            <span className="k">揭晓</span>
            <span className="v">空格</span>
          </button>
        </div>
      )}

      <div className="row" style={{ fontSize: 12, color: 'var(--muted)' }}>
        <button className="btn ghost" onClick={() => setShowWhy((v) => !v)}>
          {showWhy ? <ChevronUp size={13} strokeWidth={1.5} /> : <ChevronDown size={13} strokeWidth={1.5} />}
          调度依据
        </button>
        <div className="spacer" />
        <Btn variant="ghost" onClick={finish}>
          <RotateCcw size={13} strokeWidth={1.5} />
          结束本轮
        </Btn>
      </div>

      {favOpen && card && (
        <FavPicker
          cardId={card.id}
          cardFront={card.front}
          onClose={() => setFavOpen(false)}
          toast={toast}
          onChanged={async () => {
            const gs = await api.fav.cardGroups(card.id)
            setFavOn(gs.length > 0)
          }}
        />
      )}
    </div>
  )
}
