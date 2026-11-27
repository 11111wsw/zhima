import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as pdfjsLib from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import {
  ArrowLeft,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  FileText,
  History,
  Languages,
  PanelLeft,
  Plus,
  Sparkles,
  StickyNote,
  X
} from 'lucide-react'
import type { Deck, PdfDoc } from '../../../shared/types'
import { Btn, Empty, Panel, SearchBox } from '../components/ui'

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl

interface Props {
  pdfs: PdfDoc[]
  decks: Deck[]
  /** 要打开的那本书；null 表示停在书目页 */
  target: { pdfId: number; page: number; highlight?: string; quote?: string } | null
  onOpen: (pdfId: number, page?: number, highlight?: string, quote?: string) => void
  onClose: () => void
  onGoImport: () => void
  toast: (text: string, type?: 'info' | 'error') => void
  onRefresh: () => Promise<void>
}

interface Picked {
  /** 选中的那段文字（进「答案」框） */
  text: string
  /** 选中的文字所在的整句（存为出处） */
  sentence: string
  page: number
  bbox: { x: number; y: number; w: number; h: number } | null
}

/** 上次读到哪：readerState 里只存一本，但列表里要标出所有书的最近翻动时间 */
interface ReadMark {
  pdfId: number
  page: number
  at: number
}

const MARK_KEY = 'zhima.readMarks'

/** 触控板横滑：累计位移超过这个值才翻一页（太小会被惯性滚动连带翻页） */
const SWIPE_THRESHOLD = 80

/** 翻页冷却：一次滑动只翻一页，400ms 内不再响应 */
const SWIPE_COOLDOWN = 400

/** 焦点是否在可编辑控件里：在里面按方向键多半是想移动光标，不能抢 */
function typingIn(el: EventTarget | null): boolean {
  const node = el as HTMLElement | null
  if (!node || !node.tagName) return false
  const tag = node.tagName.toLowerCase()
  return tag === 'input' || tag === 'textarea' || tag === 'select' || node.isContentEditable === true
}

/** 把输入框里的页码/张数夹成 [lo, hi] 之间的整数，非法值退回 fallback */
function clampInt(v: unknown, lo: number, hi: number, fallback: number): number {
  const n = Math.round(Number(v))
  if (!Number.isFinite(n)) return fallback
  const max = Math.max(lo, hi)
  return Math.min(Math.max(lo, n), max)
}

/** 和中进程一致：汉字比字母多就当中文（中文→解释概念，英文→翻译） */
function looksZh(s: string): boolean {
  const zh = (s.match(/[\u4e00-\u9fa5]/g) || []).length
  const en = (s.match(/[A-Za-z]/g) || []).length
  return zh > en
}

function loadMarks(): ReadMark[] {
  try {
    const raw = localStorage.getItem(MARK_KEY)
    const arr = raw ? (JSON.parse(raw) as ReadMark[]) : []
    return Array.isArray(arr) ? arr.filter((m) => m && typeof m.pdfId === 'number') : []
  } catch {
    return []
  }
}

function saveMarks(list: ReadMark[]) {
  try {
    localStorage.setItem(MARK_KEY, JSON.stringify(list.slice(0, 40)))
  } catch {
    /* 存不下就只影响「最近阅读」排序，不影响阅读本身 */
  }
}

function mul(a: number[], b: number[]): number[] {
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5]
  ]
}

function extractSentence(pageText: string, needle: string): string {
  const compact = needle.replace(/\s+/g, ' ').trim()
  if (!compact) return ''
  const probe = compact.length > 24 ? compact.slice(0, 24) : compact
  const flat = pageText.replace(/\s+/g, ' ')
  const idx = flat.indexOf(probe)
  if (idx < 0) return compact
  let start = idx
  while (start > 0 && !/[。！？.!?\n]/.test(flat[start - 1])) start -= 1
  let end = idx + compact.length
  while (end < flat.length && !/[。！？.!?\n]/.test(flat[end])) end += 1
  if (end < flat.length) end += 1
  const sentence = flat.slice(start, end).trim()
  const cleaned = sentence.replace(/^(第\s*\d+\s*[章节]|Chapter\s+\d+)\s*/i, '')
  return cleaned.length > 320 ? cleaned.slice(0, 320) : cleaned
}

function fmtSize(bytes: number): string {
  if (!bytes) return '—'
  const mb = bytes / 1024 / 1024
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`
}

function fmtAgo(at: number): string {
  if (!at) return ''
  const d = Date.now() - at
  if (d < 60_000) return '刚刚'
  if (d < 3600_000) return `${Math.floor(d / 60_000)} 分钟前`
  if (d < 86_400_000) return `${Math.floor(d / 3600_000)} 小时前`
  if (d < 30 * 86_400_000) return `${Math.floor(d / 86_400_000)} 天前`
  return new Date(at).toLocaleDateString('zh-CN')
}

export default function Reader(props: Props) {
  const api = window.api
  const [q, setQ] = useState('')
  const [marks, setMarks] = useState<ReadMark[]>(() => loadMarks())

  // 后端记录的「上次读到」优先级最高，把它并进本地标记里
  useEffect(() => {
    api.reader
      .last()
      .then((last: any) => {
        if (!last?.pdfId) return
        setMarks((prev) => {
          const next = prev.filter((m) => m.pdfId !== last.pdfId)
          next.unshift({ pdfId: last.pdfId, page: last.page || 1, at: last.at || Date.now() })
          saveMarks(next)
          return next
        })
      })
      .catch(() => {})
  }, [api])

  const rememberHere = useCallback((pdfId: number, page: number) => {
    setMarks((prev) => {
      const hit = prev.find((m) => m.pdfId === pdfId)
      const next = prev.filter((m) => m.pdfId !== pdfId)
      next.unshift({ pdfId, page, at: Date.now() })
      // 短时间内重复翻页不必每次都写盘
      const changed = !hit || hit.page !== page || Date.now() - hit.at > 5000
      if (changed) saveMarks(next)
      return next
    })
  }, [])

  /**
   * 卡片列表在别的页面，「回到原文」只能靠全局事件把 (pdfId, page) 递过来。
   * 监听只挂一次：回调/书库都从 ref 取最新值，免得 App 每渲染一次就重挂一遍。
   */
  const latest = useRef(props)
  latest.current = props

  useEffect(() => {
    const onOpenSource = (e: Event) => {
      const detail = (e as CustomEvent<{ pdfId?: number; page?: number; query?: string }>).detail
      const { pdfs, onOpen, toast } = latest.current
      // 事件来自别的页面，先校验再开，别把坏页码喂给阅读器
      const pdfId = Number(detail?.pdfId)
      if (!Number.isFinite(pdfId) || pdfId <= 0) return
      const doc = pdfs.find((p) => p.id === pdfId)
      if (!doc) {
        toast('这本书已不在文献库里，可能被删除了', 'error')
        return
      }
      onOpen(
        pdfId,
        clampInt(detail?.page ?? 1, 1, doc.page_count || 1, 1),
        String(detail?.query || '').trim().slice(0, 40) || undefined
      )
    }
    window.addEventListener('zhima:open-source', onOpenSource)
    return () => window.removeEventListener('zhima:open-source', onOpenSource)
  }, [])

  const [recentShots, setRecentShots] = useState<string[]>([])
  const [bookCards, setBookCards] = useState<{ id: number; front: string; page: number }[]>([])
  const firstMark = marks[0]
  useEffect(() => {
    let alive = true
    setRecentShots([])
    if (!firstMark) return
    const page = Math.max(1, firstMark.page)
    const pages = Array.from(new Set([Math.max(1, page - 1), page]))
    window.api.cards
      .list({ limit: 400 })
      .then((list) => {
        if (!alive) return
        setBookCards(
          list
            .filter((c) => c.source_pdf_id === firstMark.pdfId)
            .slice(0, 2)
            .map((c) => ({ id: c.id, front: c.front, page: Number(c.source_page) || 0 }))
        )
      })
      .catch(() => {})
    window.api.pdfs
      .thumbs(firstMark.pdfId, pages)
      .then((r) => {
        if (!alive) return
        setRecentShots(
          pages.map((n) => r?.[String(n)] || '').filter((x): x is string => typeof x === 'string' && !!x)
        )
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [firstMark?.pdfId, firstMark?.page])

  if (props.target) {
    return (
      <div className="reader">
        <ReaderPager
          key={`${props.target.pdfId}:${props.target.page}:${props.target.highlight || ''}`}
          pdfId={props.target.pdfId}
          title={props.pdfs.find((p) => p.id === props.target!.pdfId)?.title || 'PDF'}
          initialPage={props.target.page}
          highlight={props.target.highlight}
            quote={props.target.quote}
          decks={props.decks}
          onClose={props.onClose}
          onRemember={rememberHere}
          toast={props.toast}
          onRefresh={props.onRefresh}
        />
      </div>
    )
  }

  const kw = q.trim().toLowerCase()
  const docs = kw ? props.pdfs.filter((p) => p.title.toLowerCase().includes(kw)) : props.pdfs
  const recent = marks
    .map((m) => ({ mark: m, doc: props.pdfs.find((p) => p.id === m.pdfId) }))
    .filter((x) => x.doc)
    .slice(0, 6)

  return (
    <div className="read-wrap">
      <Panel
        title={`导入的文献 · ${docs.length}${kw ? ` / 共 ${props.pdfs.length}` : ''}`}
        className="read-docs"
      >
        {props.pdfs.length === 0 ? (
          <Empty
            text="还没有导入文献"
            hint="导入文档后就能在这里读，选中文字可复制、翻译、制卡"
          />
        ) : (
          <>
            <SearchBox value={q} onChange={setQ} placeholder="搜索文献标题…" />
            {docs.length === 0 ? (
              <Empty text="没有匹配的文献" />
            ) : (
              <div className="list read-list">
                {docs.map((p) => {
                  const mark = marks.find((m) => m.pdfId === p.id)
                  return (
                    <button
                      key={p.id}
                      className="list-row clickable"
                      onClick={() => props.onOpen(p.id, mark?.page || 1)}
                      title="打开阅读（接着上次那一页）"
                    >
                      <div className="thumb">
                        <FileText size={18} strokeWidth={1.5} />
                      </div>
                      <div className="list-main">
                        <div className="list-title">{p.title}</div>
                        <div className="list-sub">
                          {p.page_count} 页 · {fmtSize(p.file_size)}
                          {p.token_count ? ` · ${p.token_count} 词` : ''}
                          {p.status === 'missing' ? ' · 文件已丢失' : ''}
                        </div>
                      </div>
                      <div className="list-actions">
                        {mark && <span className="read-page-tag">P{mark.page}</span>}
                        <ChevronRight size={15} strokeWidth={1.5} style={{ color: 'var(--muted)' }} />
                      </div>
                    </button>
                  )
                })}
              </div>
            )}
          </>
        )}
      </Panel>

      <Panel title="最近阅读" className="read-recent">
        {recent.length === 0 ? (
          <Empty text="还没有阅读记录" hint="读过的书会留在这里，下次接着上次那一页读" />
        ) : (
          (() => {
            const mark = recent[0].mark
            const doc = recent[0].doc!
            const total = Math.max(1, doc.page_count)
            const pct = Math.min(100, Math.max(1, Math.round((mark.page / total) * 100)))
            return (
              <div className="recent-card">
                <div className="recent-shots">
                  {recentShots.length === 0 ? (
                    <div className="recent-shot">
                      <FileText size={22} strokeWidth={1.4} />
                    </div>
                  ) : (
                    recentShots.map((src, i) => (
                      <div className="recent-shot" key={i}>
                        <img src={src} alt="" />
                      </div>
                    ))
                  )}
                </div>
                <div className="recent-title">{doc.title}</div>
                <div className="recent-bar" aria-hidden>
                  <span style={{ width: pct + '%' }} />
                </div>
                <div className="recent-meta">
                  读到第 {mark.page} / {total} 页 · 进度 {pct}%
                </div>
                <div className="recent-sub">
                  还剩 {Math.max(0, total - mark.page)} 页 · 共 {doc.token_count || 0} 个词条
                </div>
                <div className="recent-when">
                  <Clock size={11} strokeWidth={1.5} style={{ verticalAlign: '-1px' }} /> {fmtAgo(mark.at)}看过
                </div>
                {bookCards.length > 0 && (
                  <div className="recent-books">
                    <div className="rb-title">这本书最近做的卡</div>
                    {bookCards.map((c) => (
                      <div
                        key={c.id}
                        className="rb-row"
                        onClick={() => c.page > 0 && props.onOpen(doc.id, c.page)}
                        title={c.page > 0 ? '跳到这张卡的原文' : ''}
                      >
                        <span className="rb-front">{c.front}</span>
                        {c.page > 0 && <span className="rb-page">原文 P{c.page}</span>}
                      </div>
                    ))}
                  </div>
                )}
                <div className="recent-actions">
                  <Btn variant="primary" onClick={() => props.onOpen(doc.id, mark.page)}>
                    <BookOpen size={14} strokeWidth={1.6} />
                    继续阅读
                  </Btn>
                  <Btn onClick={() => props.onOpen(doc.id, 1)}>从头读</Btn>
                </div>
              </div>
            )
          })()
        )}
      </Panel>
    </div>
  )
}

/* ------------------------------------------------------------------ */

function ReaderPager({
  pdfId,
  title,
  initialPage,
  highlight,
  quote,
  decks,
  onClose,
  onRemember,
  toast,
  onRefresh
}: {
  pdfId: number
  title: string
  initialPage: number
  highlight?: string
  quote?: string
  decks: Deck[]
  onClose: () => void
  onRemember: (pdfId: number, page: number) => void
  toast: (text: string, type?: 'info' | 'error') => void
  onRefresh: () => Promise<void>
}) {
  const api = window.api
  const [doc, setDoc] = useState<any>(null)
  const [page, setPage] = useState(initialPage || 1)
  const [total, setTotal] = useState(0)
  const [scale, setScale] = useState(1.25)
  /** 右键选中的内容 */
  const [picked, setPicked] = useState<Picked | null>(null)
  /** 右键菜单位置 */
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  /** 快速制卡窗：问题 / 答案 */
  const [form, setForm] = useState<{ front: string; back: string } | null>(null)
  /** 翻译/解释窗：原文 / 结果 */
  const [tr, setTr] = useState<{
    src: string
    out: string
    loading: boolean
    error?: string
    note?: string
    mode?: 'translate' | 'explain'
  } | null>(null)
  const [deckId, setDeckId] = useState<number | null>(decks[0]?.id ?? null)
  const [saving, setSaving] = useState(false)

  /** 页码框：平时是按钮，点一下变成输入框 */
  const [pageEditing, setPageEditing] = useState(false)
  const [pageDraft, setPageDraft] = useState('')
  /** Esc 取消后紧跟的 blur 不应该再提交一次，否则取消就失效了 */
  const pageCancelRef = useRef(false)

  /** AI 制卡弹窗：页范围 + 想要几张 */
  const [aiOpen, setAiOpen] = useState(false)
  const [aiFrom, setAiFrom] = useState('1')
  const [aiTo, setAiTo] = useState('1')
  const [aiCount, setAiCount] = useState('20')
  const [aiBusy, setAiBusy] = useState(false)
  /** 后端推来的进度文案（p.message） */
  const [aiMsg, setAiMsg] = useState('')
  /** 后端返回的真实入库张数，不能拿用户填的张数顶替 */
  const [aiCreated, setAiCreated] = useState<number | null>(null)
  const [aiAsk, setAiAsk] = useState<{ requested: number; shortfall: number } | null>(null)
  const [aiErr, setAiErr] = useState('')
  /** 生成成功但部分页失败时的提示（不是致命错误） */
  const [aiNote, setAiNote] = useState('')

  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const layerRef = useRef<HTMLDivElement | null>(null)
  const renderTaskRef = useRef<any>(null)
  /** 正文滚动区（横滑翻页、跳页后回顶都要用它） */
  const mainRef = useRef<HTMLDivElement | null>(null)
  /** 横滑累计位移 / 上次翻页时间，用来做阈值 + 冷却 */
  const wheelAccRef = useRef(0)
  const lastFlipRef = useRef(0)

  /* ---------------- 翻页 / 页码跳转 ---------------- */

  /** 跳页后把正文滚回页首：只渲染一页，不滚的话视线还停在上一页的位置 */
  const scrollToPageTop = useCallback(() => {
    requestAnimationFrame(() => {
      mainRef.current?.scrollTo({ top: 0, behavior: 'auto' })
    })
  }, [])

  /** 跳到指定页，越界时夹到 [1,total] */
  const goPage = useCallback(
    (n: number) => {
      const max = total || 1
      const next = Math.min(Math.max(1, Math.round(n) || 1), max)
      setPage(next)
      scrollToPageTop()
    },
    [total, scrollToPageTop]
  )

  /** 相对翻页：键盘、按钮、横滑都走这里，统一做边界夹取 */
  const flipPage = useCallback(
    (dir: 1 | -1) => {
      setPage((p) => Math.min(Math.max(1, p + dir), total || 1))
      scrollToPageTop()
    },
    [total, scrollToPageTop]
  )

  /** 提交页码输入：非法或越界一律夹到 [1,total]，空值保持原页 */
  const commitPage = () => {
    if (!pageEditing) return
    setPageEditing(false)
    if (pageCancelRef.current) {
      pageCancelRef.current = false
      setPageDraft(String(page))
      return
    }
    const raw = Number(pageDraft)
    if (!Number.isFinite(raw) || raw <= 0) {
      setPageDraft(String(page))
      return
    }
    goPage(raw)
  }

  /* ---------------- 缩略图目录 ---------------- */
  const [thumbsOpen, setThumbsOpen] = useState(false)
  const [thumbMap, setThumbMap] = useState<Record<number, string>>({})
  const thumbRailRef = useRef<HTMLDivElement | null>(null)
  const thumbAsked = useRef<Set<number>>(new Set())

  /**
   * 缩略图由主进程的离屏窗口渲染（见 main/thumbs.ts），渲染进程只拿 JPEG。
   * 一本 980 页的教材不可能一次全画：只提前要当前页前后各 6 页，
   * 滚动到边上再续一批。
   */
  const wantThumbs = useCallback(
    async (pages: number[]) => {
      if (!pdfId || !total) return
      const need = pages.filter((p) => p >= 1 && p <= total && !thumbAsked.current.has(p))
      if (!need.length) return
      need.forEach((p) => thumbAsked.current.add(p))
      try {
        const got = await api.pdfs.thumbs(pdfId, need)
        // 主进程返回的 key 是字符串页码，这里统一成数字方便按 page 取
        const norm: Record<number, string> = {}
        for (const [k, v] of Object.entries(got || {})) norm[Number(k)] = v as string
        setThumbMap((prev) => ({ ...prev, ...norm }))
      } catch {
        need.forEach((p) => thumbAsked.current.delete(p))
      }
    },
    [api, pdfId, total]
  )

  /**
   * 预热：文献一打开就把离屏渲染窗口建起来。
   * 不预热的话，第一次点「缩略图目录」要等 8–10 秒（建窗口 + 加载 pdfjs），
   * 客户会以为功能坏了。
   */
  useEffect(() => {
    if (!pdfId || !total) return
    api.pdfs.thumbs(pdfId, [Math.min(page, total)]).catch(() => undefined)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pdfId, total])

  useEffect(() => {
    if (!thumbsOpen || !total) return
    const from = Math.max(1, page - 6)
    const to = Math.min(total, page + 6)
    const arr: number[] = []
    for (let p = from; p <= to; p++) arr.push(p)
    wantThumbs(arr)
  }, [thumbsOpen, page, total, wantThumbs])

  // 展开目录时把当前页滚到视野中间
  useEffect(() => {
    if (!thumbsOpen) return
    const el = thumbRailRef.current
    if (!el || !total) return
    requestAnimationFrame(() => {
      const item = el.querySelector('.rd-thumb.on') as HTMLElement | null
      if (item) el.scrollTop = Math.max(0, item.offsetTop - el.clientHeight / 2 + item.clientHeight / 2)
    })
  }, [thumbsOpen, total])

  // 离开阅读页就把主进程那份 pdfjs 实例放掉（教材几百 MB，不能常驻）
  useEffect(() => {
    return () => {
      api.pdfs.thumbsRelease().catch(() => undefined)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const onThumbScroll = () => {
    const el = thumbRailRef.current
    if (!el || !total) return
    // 一屏大概 6 个，滚到一半就把下面 30 页排上
    const approx = Math.round((el.scrollTop / (el.scrollHeight || 1)) * total)
    const from = Math.max(1, approx - 6)
    const to = Math.min(total, approx + 30)
    const arr: number[] = []
    for (let p = from; p <= to; p++) arr.push(p)
    wantThumbs(arr)
  }


  /**
   * 触控板左右滑动翻页。
   * 只拦「横向为主」的滚动：垂直滚动仍然留给正文和缩放（捏合会带 ctrlKey，直接放过）。
   * 用累计位移 + 400ms 冷却，避免一次惯性滑动连翻好几页。
   */
  useEffect(() => {
    const el = mainRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return // 捏合缩放，不碰
      const horizontal = Math.abs(e.deltaX) > Math.abs(e.deltaY)
      // Shift+滚轮：浏览器一般折算成 deltaX，但部分鼠标仍只给 deltaY
      const rawDx = horizontal ? e.deltaX : e.shiftKey ? e.deltaY : 0
      // 有的鼠标按「行/页」上报，换算成像素再比阈值，否则永远凑不满 80
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 100 : 1
      const dx = rawDx * unit
      if (!dx) return
      e.preventDefault()
      const now = Date.now()
      // 冷却期内不累计：这段惯性位移直接丢掉，保证一次滑动最多翻一页
      if (now - lastFlipRef.current < SWIPE_COOLDOWN) {
        wheelAccRef.current = 0
        return
      }
      // 反向立刻清零，免得来回滑的位移互相抵消后又凑够一次翻页
      if (dx * wheelAccRef.current < 0) wheelAccRef.current = 0
      wheelAccRef.current += dx
      if (Math.abs(wheelAccRef.current) < SWIPE_THRESHOLD) return
      const dir: 1 | -1 = wheelAccRef.current > 0 ? 1 : -1
      wheelAccRef.current = 0
      lastFlipRef.current = now
      flipPage(dir)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [flipPage])

  // 记住读到哪一页（书目页的「最近阅读」和首页快捷入口都靠它）
  useEffect(() => {
    if (page > 0) {
      api.reader.setLast(pdfId, page).catch(() => {})
      onRemember(pdfId, page)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pdfId, page])

  useEffect(() => {
    let alive = true
    ;(async () => {
      try {
        const data = await api.pdfs.read(pdfId)
        const base = new URL('.', window.location.href)
        const d = await pdfjsLib.getDocument({
          data,
          cMapUrl: new URL('pdfjs/cmaps/', base).href,
          cMapPacked: true,
          standardFontDataUrl: new URL('pdfjs/standard_fonts/', base).href
        }).promise
        if (!alive) {
          d.destroy()
          return
        }
        setDoc(d)
        setTotal(d.numPages)
        setPage(Math.min(Math.max(1, initialPage || 1), d.numPages))
      } catch (e: any) {
        toast(e?.message || 'PDF 加载失败', 'error')
      }
    })()
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pdfId])

  useEffect(() => {
    if (!doc || !canvasRef.current || !layerRef.current) return
    let cancelled = false
    ;(async () => {
      try {
        const p = await doc.getPage(page)
        const viewport = p.getViewport({ scale })
        const dpr = window.devicePixelRatio || 1
        const canvas = canvasRef.current!
        const ctx = canvas.getContext('2d')!
        canvas.width = Math.floor(viewport.width * dpr)
        canvas.height = Math.floor(viewport.height * dpr)
        canvas.style.width = `${viewport.width}px`
        canvas.style.height = `${viewport.height}px`
        const layer = layerRef.current!
        layer.innerHTML = ''
        layer.style.width = `${viewport.width}px`
        layer.style.height = `${viewport.height}px`

        if (renderTaskRef.current) {
          try {
            renderTaskRef.current.cancel()
          } catch {
            /* ignore */
          }
        }
        const task = p.render({
          canvasContext: ctx,
          viewport,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined
        } as any)
        renderTaskRef.current = task
        await task.promise
        if (cancelled) return

        const tc = await p.getTextContent()
        const hl = (highlight || '').replace(/\s+/g, ' ').trim()
        // 整页只标一处：先在全页文本里定出最该标的那一段，
        // 避免「神经」这类 2 字片段把整页都点亮。
        const pageItems = tc.items as any[]
        const pageText = pageItems.map((i) => (typeof i.str === 'string' ? i.str : '')).join('')
        const pick = (() => {
          if (hl.length < 2) return null
          // 先拿卡片正面（通常就是那个词）整段精确命中，一个字都不多标；
          // 不行再用当时选中的原文，按标点切段逐段试。
          const direct = hl.replace(/\s+/g, '')
          if (direct.length >= 2) {
            const at = pageText.indexOf(direct)
            if (at >= 0) return { piece: direct, at }
          }
          const segs = (quote || '')
            .split(/[，。？！,.;；:：、\n]/)
            .map((x) => x.replace(/\s+/g, '').trim())
            .filter((x) => x.length >= 2)
            .sort((a, b) => b.length - a.length)
          for (const c of segs) {
            const at = pageText.indexOf(c)
            if (at >= 0) return { piece: c, at }
          }
          const key = (hl.split(/[，。？！,.;；:：、]/)[0] || hl).trim() || hl
          for (let k = Math.min(key.length, 24); k >= 3; k -= 1) {
            const piece = key.slice(0, k)
            const at = pageText.indexOf(piece)
            if (at >= 0) return { piece, at }
          }
          // 兜底：最长公共子串（至少 4 字），只取一处
          let best = { len: 0, a: 0, b: 0 }
          const A = key.slice(0, 40)
          const B = pageText.slice(0, 4000)
          const dp = new Array(B.length + 1).fill(0)
          for (let x = 1; x <= A.length; x += 1) {
            let prev = 0
            for (let y = 1; y <= B.length; y += 1) {
              const cur = dp[y]
              dp[y] = A[x - 1] === B[y - 1] ? prev + 1 : 0
              if (dp[y] > best.len) best = { len: dp[y], a: x - dp[y], b: y - dp[y] }
              prev = cur
            }
          }
          if (best.len < 2) return null
          const len = Math.min(best.len, 12)
          return { piece: A.slice(best.a, best.a + len), at: best.b }
        })()
        let offset = 0

        for (const item of tc.items as any[]) {
          const str: string = item.str
          if (!str || !str.trim()) continue
          const tx = mul(viewport.transform, item.transform)
          const fontHeight = Math.hypot(tx[2], tx[3])
          if (!fontHeight) continue
          const span = document.createElement('span')
          span.textContent = str
          // 回跳标亮：只有包含目标段的那个 span 才标，位置也跟着 offset 走。
          const spanStart = offset
          offset += str.length
          const hit =
            pick && pick.at >= spanStart && pick.at + pick.piece.length <= spanStart + str.length
              ? { at: pick.at - spanStart, len: pick.piece.length }
              : null
          if (hit) {
            const mark = document.createElement('span')
            mark.className = 'pdf-hl'
            mark.dataset.hl = '1'
            mark.textContent = str.slice(hit.at, hit.at + hit.len)
            span.textContent = ''
            span.appendChild(document.createTextNode(str.slice(0, hit.at)))
            span.appendChild(mark)
            span.appendChild(document.createTextNode(str.slice(hit.at + hit.len)))
          }
          span.style.left = `${tx[4]}px`
          span.style.top = `${tx[5] - fontHeight}px`
          span.style.fontSize = `${fontHeight}px`
          span.style.lineHeight = '1'
          const angle = Math.atan2(tx[1], tx[0])
          layer.appendChild(span)
          const target = item.width * scale
          const measured = span.getBoundingClientRect().width
          const scaleX = measured > 0 && target > 0 ? target / measured : 1
          span.style.transformOrigin = '0 0'
          span.style.transform = `${angle ? `rotate(${angle}rad) ` : ''}scaleX(${scaleX})`
        }
        const first = layer.querySelector('[data-hl="1"]') as HTMLElement | null
        if (first) {
          first.scrollIntoView({ block: 'center', behavior: 'smooth' })
        }
      } catch (e: any) {
        if (e?.name !== 'RenderingCancelledException') {
          /* 静默：渲染取消属正常流程 */
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [doc, page, scale, highlight, quote])

  /** 把当前选区记下来（文字 + 所在句 + 页码 + 位置） */
  const rememberSelection = useCallback(async (): Promise<Picked | null> => {
    const raw = window.getSelection()?.toString() || ''
    const text = raw.replace(/\s+/g, ' ').trim()
    if (!text) return null
    const pageText = await api.pdfs.forPage(pdfId, page)
    const sentence = extractSentence(pageText, text) || text
    let bbox: Picked['bbox'] = null
    try {
      const sel = window.getSelection()
      const range = sel && sel.rangeCount ? sel.getRangeAt(0) : null
      const pageEl = document.querySelector('.pdf-page') as HTMLElement | null
      if (range && pageEl) {
        const r = range.getBoundingClientRect()
        const p = pageEl.getBoundingClientRect()
        if (p.width && p.height) {
          bbox = {
            x: Math.round(((r.left - p.left) / p.width) * 1000) / 10,
            y: Math.round(((r.top - p.top) / p.height) * 1000) / 10,
            w: Math.round((r.width / p.width) * 1000) / 10,
            h: Math.round((r.height / p.height) * 1000) / 10
          }
        }
      }
    } catch {
      bbox = null
    }
    const p: Picked = { text, sentence, page, bbox }
    setPicked(p)
    return p
  }, [api, pdfId, page])

  const openCardForm = async (p?: Picked | null) => {
    const cur = p || picked || (await rememberSelection())
    if (!cur) {
      toast('先选中一段文字', 'error')
      return
    }
    setMenu(null)
    setForm({ front: '', back: cur.text })
  }

  const openTranslate = async (p?: Picked | null) => {
    const cur = p || picked || (await rememberSelection())
    if (!cur) {
      toast('先选中一段文字', 'error')
      return
    }
    setMenu(null)
    // 英文→翻译文段；中文→解释名词概念，标题和按钮跟着变
    setTr({ src: cur.text, out: '', loading: false, mode: looksZh(cur.text) ? 'explain' : 'translate' })
  }

  const copySelection = async (p?: Picked | null) => {
    const cur = p || picked
    if (!cur) return
    try {
      await navigator.clipboard.writeText(cur.text)
      toast('已复制')
    } catch {
      toast('复制失败', 'error')
    }
    setMenu(null)
  }

  const runTranslate = async () => {
    if (!tr) return
    const cur = tr
    const src = cur.src.trim()
    if (!src) return
    setTr({ ...cur, loading: true, error: undefined, note: undefined, out: '' })
    try {
      // 走软件内置模型：英文→中文译文；中文→名词解释
      const r = await api.translate.run(src)
      setTr({
        src: cur.src,
        out: r.translation || '',
        loading: false,
        error: r.error,
        note: r.note,
        mode: r.mode || (looksZh(src) ? 'explain' : 'translate')
      })
    } catch (e: any) {
      setTr({
        src: cur.src,
        out: '',
        loading: false,
        error: String(e?.message || e || '翻译失败'),
        mode: looksZh(src) ? 'explain' : 'translate'
      })
    }
  }

  const saveCard = async () => {
    if (!form || !deckId || saving) return
    const front = form.front.trim()
    const back = form.back.trim()
    if (!front) {
      toast('给这张卡写个问题', 'error')
      return
    }
    setSaving(true)
    try {
      const cur = picked
      const created = await api.cards.create({
        deckId,
        front,
        back,
        example: cur?.sentence || '',
        tags: '',
        sourcePdfId: pdfId,
        sourcePage: cur?.page ?? page,
        sourceTitle: title,
        payload: {
          source: {
            fileId: pdfId,
            page: cur?.page ?? page,
            bbox: cur?.bbox,
            quotedText: cur?.sentence || '',
            chapterPath: ''
          }
        }
      })
      if (!created?.id) throw new Error('保存失败')
      setForm(null)
      setPicked(null)
      window.getSelection()?.removeAllRanges()
      toast('已制卡')
      await onRefresh()
    } catch (e: any) {
      toast(e?.message || '保存失败', 'error')
    } finally {
      setSaving(false)
    }
  }

  /** 打开这本书的原文件（卡片出处那行的「打开原文件」） */
  const openSourceFile = async () => {
    try {
      const ok = await api.pdfs.openSource(pdfId)
      if (!ok) toast('打不开原文件，可能已被移动或删除', 'error')
    } catch (e: any) {
      toast(e?.message || '打开原文件失败', 'error')
    }
  }

  /** 打开 AI 制卡窗：页范围默认当前页 ~ 总页数，张数默认 20 */
  const openAiCards = () => {
    setAiFrom(String(page))
    setAiTo(String(total || page))
    setAiCount('20')
    setAiMsg('')
    setAiCreated(null)
    setAiErr('')
    setAiNote('')
    setAiOpen(true)
  }

  // 只在窗口开着时订阅进度，关掉就退订，避免重复回调
  useEffect(() => {
    if (!aiOpen) return
    const off = api.ai.onProgress((p) => {
      // 直接展示后端文案，里面带着真实进度和已出张数
      setAiMsg(p.message || '')
    })
    return off
  }, [aiOpen, api])

  const runAiCards = async () => {
    if (aiBusy || !total) return
    const from = clampInt(aiFrom, 1, total, page)
    const to = clampInt(aiTo, from, total, total)
    const count = clampInt(aiCount, 1, 200, 20)
    setAiFrom(String(from))
    setAiTo(String(to))
    setAiCount(String(count))
    setAiBusy(true)
    setAiErr('')
    setAiNote('')
    setAiCreated(null)
    setAiAsk(null)
    setAiMsg('正在准备…')
    try {
      const r = await api.ai.cards({ pdfId, from, to, count })
      // 显示后端真正写进校验箱的条数，不是用户填的 count
      setAiCreated(r.created)
      setAiAsk({ requested: r.requested ?? count, shortfall: r.shortfall ?? Math.max(0, count - r.created) })
      setAiMsg('')
      if (r.errors && r.errors.length) setAiNote(r.errors[0])
      if (r.created > 0) await onRefresh()
    } catch (e: any) {
      // AI 没配置时后端抛的是中文提示，原样显示
      setAiErr(e?.message || '生成失败')
    } finally {
      setAiBusy(false)
    }
  }

  /**
   * 去校验：本文件只有阅读器，拿不到 App 的页面切换回调（setView / setTriage），
   * 所以发一个全局事件把「切到校验页」交给外层处理。
   */
  const goTriage = () => {
    setAiOpen(false)
    window.dispatchEvent(new CustomEvent('zhima:navigate', { detail: 'triage' }))
  }

  // 键盘：Ctrl+D 制卡、Esc 关窗、←/→ 与 PageUp/PageDown 翻页
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key.toLowerCase() === 'd') {
        e.preventDefault()
        if (!form && !tr && !aiOpen) openCardForm()
        return
      }
      if (e.key === 'Escape') {
        if (menu) {
          setMenu(null)
          return
        }
        if (form) {
          setForm(null)
          return
        }
        if (tr) {
          setTr(null)
          return
        }
        if (aiOpen) {
          if (!aiBusy) setAiOpen(false)
          return
        }
        onClose()
        return
      }
      // 弹窗开着、或在输入框里打字、或带修饰键：方向键留给用户自己
      if (aiOpen || form || tr || menu) return
      if (typingIn(e.target) || e.ctrlKey || e.metaKey || e.altKey) return
      if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault()
        flipPage(-1)
      } else if (e.key === 'ArrowRight' || e.key === 'PageDown') {
        e.preventDefault()
        flipPage(1)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menu, form, tr, onClose, picked, page, aiOpen, aiBusy, flipPage])

  // 点空白处关掉右键菜单
  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    window.addEventListener('mousedown', close)
    window.addEventListener('scroll', close, true)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('scroll', close, true)
    }
  }, [menu])

  const menuStyle = menu
    ? {
        position: 'fixed' as const,
        left: Math.min(menu.x, window.innerWidth - 150),
        top: Math.min(menu.y, window.innerHeight - 130),
        zIndex: 80
      }
    : undefined

  /** 翻译窗当前是「解释中文名词」还是「翻译英文文段」 */
  const trZh = !!tr && looksZh(tr.src)

  return (
    <>
      <div className="reader-bar">
        <Btn variant="ghost" onClick={onClose} title="回到文献列表">
          <ArrowLeft size={15} strokeWidth={1.5} />
          书目
        </Btn>
        <span style={{ fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {title}
        </span>
        <div className="spacer" />
        <span className="read-tip">选中文字后右键：复制 / 翻译（英文）/ 解释（中文）/ 制卡</span>
        <button
          className={`icon-btn ${thumbsOpen ? 'on' : ''}`}
          onClick={() => setThumbsOpen((v) => !v)}
          title={thumbsOpen ? '收起缩略图' : '缩略图目录'}
        >
          <PanelLeft size={16} strokeWidth={1.5} />
        </button>
        <Btn variant="ghost" onClick={openAiCards} disabled={!total} title="按页范围让 AI 批量生成待审卡">
          <Sparkles size={14} strokeWidth={1.5} />
          AI 制卡
        </Btn>
        <button className="icon-btn" onClick={() => flipPage(-1)} title="上一页（← / PageUp）">
          <ChevronLeft size={16} strokeWidth={1.5} />
        </button>
        {pageEditing ? (
          <input
            className="field"
            style={{ width: 64, height: 26, padding: '0 6px', fontSize: 12, textAlign: 'center' }}
            inputMode="numeric"
            value={pageDraft}
            autoFocus
            onFocus={(e) => e.target.select()}
            onChange={(e) => setPageDraft(e.target.value.replace(/[^\d]/g, ''))}
            onBlur={commitPage}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                commitPage()
              } else if (e.key === 'Escape') {
                // 取消：标记一下，随后的 blur 不再提交
                e.preventDefault()
                e.stopPropagation()
                pageCancelRef.current = true
                setPageDraft(String(page))
                setPageEditing(false)
              }
            }}
            title="输入页码后回车跳转，Esc 取消"
          />
        ) : (
          <button
            className="icon-btn"
            style={{ width: 'auto', minWidth: 54, padding: '0 8px', fontSize: 12, color: 'var(--muted)' }}
            onClick={() => {
              setPageDraft(String(page))
              pageCancelRef.current = false
              setPageEditing(true)
            }}
            title="点击输入页码跳转"
          >
            {page} / {total || '—'}
          </button>
        )}
        <button className="icon-btn" onClick={() => flipPage(1)} title="下一页（→ / PageDown）">
          <ChevronRight size={16} strokeWidth={1.5} />
        </button>
        <button className="icon-btn" onClick={() => setScale((s) => Math.max(0.6, +(s - 0.15).toFixed(2)))}>
          −
        </button>
        <button className="icon-btn" onClick={() => setScale((s) => Math.min(2.6, +(s + 0.15).toFixed(2)))}>
          <Plus size={15} strokeWidth={1.5} />
        </button>
      </div>

      <div className="reader-body">
        {thumbsOpen && (
          <aside className="reader-thumbs" ref={thumbRailRef} onScroll={onThumbScroll}>
            {Array.from({ length: total || 0 }, (_, i) => i + 1).map((p) => (
              <button
                key={p}
                className={`rd-thumb ${p === page ? 'on' : ''}`}
                onClick={() => goPage(p)}
                title={`第 ${p} 页`}
              >
                {thumbMap[p] ? (
                  <img src={thumbMap[p]} alt="" draggable={false} />
                ) : (
                  <span className="rd-thumb-ph">{p}</span>
                )}
                <span className="rd-thumb-no">{p}</span>
              </button>
            ))}
          </aside>
        )}
        <div className="reader-main" ref={mainRef}>
          {!doc ? (
            <div className="empty">正在加载 PDF…</div>
          ) : (
            <div
              className="pdf-page"
              onContextMenu={(e) => {
                const text = (window.getSelection()?.toString() || '').replace(/\s+/g, ' ').trim()
                if (!text) return // 没选文字就走系统菜单
                e.preventDefault()
                rememberSelection().then((p) => {
                  if (p) setMenu({ x: e.clientX, y: e.clientY })
                })
              }}
            >
              <canvas ref={canvasRef} />
              <div className="text-layer" ref={layerRef} />
            </div>
          )}
        </div>
      </div>

      {/* 右键菜单 */}
      {menu && (
        <div className="ctx-menu" style={menuStyle} onMouseDown={(e) => e.stopPropagation()}>
          <button className="ctx-item" onClick={() => copySelection()}>
            <Copy size={13} strokeWidth={1.5} />
            复制
          </button>
          <button className="ctx-item" onClick={() => openTranslate()}>
            <Languages size={13} strokeWidth={1.5} />
            {picked && looksZh(picked.text) ? '解释' : '翻译'}
          </button>
          <button className="ctx-item" onClick={() => openCardForm()}>
            <StickyNote size={13} strokeWidth={1.5} />
            制卡
          </button>
        </div>
      )}

      {/* 快速制卡 */}
      {form && (
        <div className="r-modal-mask" onMouseDown={() => setForm(null)}>
          <div className="r-modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="r-modal-head">
              <span>快速制卡</span>
              <div className="spacer" />
              <button className="icon-btn" onClick={() => setForm(null)}>
                <X size={15} strokeWidth={1.5} />
              </button>
            </div>
            <input
              className="field"
              placeholder="问题 / 名字"
              value={form.front}
              onChange={(e) => setForm({ ...form, front: e.target.value })}
              autoFocus
            />
            <textarea
              className="field"
              rows={4}
              placeholder="答案 / 定义 / 相关用法"
              value={form.back}
              onChange={(e) => setForm({ ...form, back: e.target.value })}
            />
            {/* 卡片出处：这张卡就是由本页选中文字生成的，可以回跳或直接开原文件 */}
            {picked && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--muted)' }}>
                <span>出处 · 第 {picked.page} 页</span>
                <button
                  className="icon-btn"
                  style={{ width: 'auto', height: 24, padding: '0 8px', fontSize: 12 }}
                  onClick={() => {
                    setForm(null)
                    goPage(picked.page)
                  }}
                  title="关掉弹窗并翻到出处那一页"
                >
                  回到原文 P{picked.page}
                </button>
                {/* 本页的卡片来源恒为 PDF，所以直接给「打开原文件」 */}
                <button
                  className="icon-btn"
                  style={{ width: 'auto', height: 24, padding: '0 8px', fontSize: 12 }}
                  onClick={openSourceFile}
                  title="用系统默认程序打开这本书的原始文件"
                >
                  打开原文件
                </button>
              </div>
            )}
            <div className="r-modal-foot">
              <span style={{ fontSize: 12, color: 'var(--muted)' }}>保存到</span>
              <select
                className="field"
                style={{ height: 32, width: 200 }}
                value={deckId ?? ''}
                onChange={(e) => setDeckId(Number(e.target.value))}
              >
                {decks.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
              <div className="spacer" />
              <Btn variant="primary" onClick={saveCard} disabled={saving || !form.front.trim() || !deckId}>
                {saving ? '保存中…' : '制卡'}
              </Btn>
            </div>
          </div>
        </div>
      )}

      {/* AI 制卡 */}
      {aiOpen && (
        <div
          className="r-modal-mask"
          onMouseDown={() => {
            if (!aiBusy) setAiOpen(false)
          }}
        >
          <div className="r-modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="r-modal-head">
              <span>AI 制卡</span>
              <div className="spacer" />
              <button
                className="icon-btn"
                onClick={() => {
                  if (!aiBusy) setAiOpen(false)
                }}
                title={aiBusy ? '生成中，先等这批跑完' : '关闭'}
              >
                <X size={15} strokeWidth={1.5} />
              </button>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <div style={{ flex: 1, fontSize: 12, color: 'var(--muted)' }}>
                起始页
                <input
                  className="field"
                  style={{ marginTop: 4 }}
                  type="number"
                  min={1}
                  max={total || 1}
                  value={aiFrom}
                  disabled={aiBusy}
                  onChange={(e) => setAiFrom(e.target.value)}
                />
              </div>
              <div style={{ flex: 1, fontSize: 12, color: 'var(--muted)' }}>
                结束页
                <input
                  className="field"
                  style={{ marginTop: 4 }}
                  type="number"
                  min={1}
                  max={total || 1}
                  value={aiTo}
                  disabled={aiBusy}
                  onChange={(e) => setAiTo(e.target.value)}
                />
              </div>
              <div style={{ flex: 1, fontSize: 12, color: 'var(--muted)' }}>
                想要几张
                <input
                  className="field"
                  style={{ marginTop: 4 }}
                  type="number"
                  min={1}
                  max={200}
                  value={aiCount}
                  disabled={aiBusy}
                  onChange={(e) => setAiCount(e.target.value)}
                />
              </div>
            </div>
            <div style={{ fontSize: 12, color: 'var(--muted)', lineHeight: 1.7 }}>
              模型只读第 {aiFrom || '?'}–{aiTo || '?'} 页；生成的卡先进「校验」，确认后才入库。
            </div>
            {aiBusy && <div className="r-modal-out">{aiMsg || '正在生成…'}</div>}
            {!aiBusy && aiCreated !== null && (
              <div className="r-modal-out">
                要求 {aiAsk?.requested ?? aiCount} 张 · 实际生成 {aiCreated} 张
                {aiAsk && aiAsk.shortfall > 0
                  ? `（差 ${aiAsk.shortfall} 张：这段内容能独立成卡的知识点不够，或模型判为重复；可扩大页码范围、减少张数再试）`
                  : ''}
                {aiCreated === 0 ? '（这些页可能已经有卡了，换个范围或调大张数再试）' : ''}
              </div>
            )}
            {aiNote && <div style={{ fontSize: 12, color: 'var(--muted)' }}>{aiNote}</div>}
            {aiErr && <div style={{ fontSize: 12, color: 'var(--danger)' }}>{aiErr}</div>}
            <div className="r-modal-foot">
              {aiCreated !== null && !aiBusy && (
                <Btn onClick={goTriage} title="切到校验页逐条过审">
                  去校验
                </Btn>
              )}
              <div className="spacer" />
              <Btn variant="primary" onClick={runAiCards} disabled={aiBusy || !total}>
                {aiBusy ? '生成中…' : '开始生成'}
              </Btn>
            </div>
          </div>
        </div>
      )}

      {/* 翻译 / 名词解释 */}
      {tr && (
        <div className="r-modal-mask" onMouseDown={() => setTr(null)}>
          <div className="r-modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="r-modal-head">
              <span>{trZh ? '名词解释' : '翻译'}</span>
              <span className="tr-head-tip">
                {trZh ? '中文选中 → 让 AI 解释这个概念' : '英文选中 → 让 AI 译成中文'}
              </span>
              <div className="spacer" />
              <button className="icon-btn" onClick={() => setTr(null)}>
                <X size={15} strokeWidth={1.5} />
              </button>
            </div>
            <textarea
              className="field"
              rows={3}
              value={tr.src}
              onChange={(e) => {
                const v = e.target.value
                // 换语言就把模式跟着换，避免标题停在「解释」却要翻英文
                setTr({ ...tr, src: v, mode: looksZh(v) ? 'explain' : 'translate' })
              }}
              autoFocus
            />
            <div className="r-modal-out">
              {tr.loading ? (trZh ? '正在解释…' : '正在翻译…') : tr.out || tr.error || ''}
            </div>
            {!tr.loading && tr.note && (
              <div className="tr-meta">
                {tr.note}
                {tr.out && tr.note.includes('离线') && (
                  <span className="tr-meta-note">专业术语与语法不保证准确，仅供快速通读</span>
                )}
              </div>
            )}
            <div className="r-modal-foot">
              <div className="spacer" />
              <Btn variant="primary" onClick={runTranslate} disabled={tr.loading || !tr.src.trim()}>
                {tr.loading ? (trZh ? '解释中…' : '翻译中…') : trZh ? '开始解释' : '开始翻译'}
              </Btn>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
