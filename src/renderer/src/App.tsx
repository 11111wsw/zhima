import { useCallback, useEffect, useRef, useState } from 'react'
import type { AppConfig, Deck, PdfDoc } from '../../shared/types'
import { SideNav, TitleBar } from './components/Chrome'
import { ToastStack, type ToastItem } from './components/ui'
import Home from './views/Home'
import Inbox from './views/Inbox'
import Decks from './views/Decks'
import Errors from './views/Errors'
import MindMap from './views/MindMap'
import ImportView from './views/ImportView'
import Words from './views/Words'
import Settings from './views/Settings'
import Review from './views/Review'
import Reader from './views/Reader'
import Triage from './views/Triage'
import Favorites from './views/Favorites'
import './app.css'

export type View =
  | 'home'
  | 'decks'
  | 'inbox'
  | 'errors'
  | 'import'
  | 'reader'
  | 'words'
  | 'mindmap'
  | 'favorites'
  | 'settings'

const TITLES: Record<View, string> = {
  home: '首页',
  decks: '牌组',
  inbox: '校验',
  errors: '错题',
  import: '导入',
  reader: '阅读',
  words: '查词',
  mindmap: '导图',
  favorites: '收藏',
  settings: '设置'
}

export default function App() {
  const api = window.api
  const [view, setView] = useState<View>('home')
  const [decks, setDecks] = useState<Deck[]>([])
  const [pdfs, setPdfs] = useState<PdfDoc[]>([])
  const [inboxCount, setInboxCount] = useState(0)
  const [config, setConfig] = useState<(AppConfig & { dataDir: string }) | null>(null)
  const [maximized, setMaximized] = useState(false)
  const [review, setReview] = useState<{
    deckId?: number
    deckName?: string
    cardIds?: number[]
    surface?: 'learn' | 'review'
    autoStart?: { mode: 'new' | 'review' | 'wrong' | 'random' | 'image'; intensity: 'browse' | 'recall' | 'test' }
    resume?: boolean
  } | null>(null)
  const [triage, setTriage] = useState(false)
  const [deckFocus, setDeckFocus] = useState<number | null>(null)
  const [reader, setReader] = useState<{ pdfId: number; page: number; highlight?: string; quote?: string } | null>(null)
  const [wordsPdfId, setWordsPdfId] = useState<number | null>(null)
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const toastId = useRef(1)

  const toast = useCallback((text: string, type: 'info' | 'error' = 'info') => {
    const id = toastId.current++
    setToasts((prev) => [...prev, { id, text, type }])
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id))
    }, 2800)
  }, [])

  const refresh = useCallback(async () => {
    const [d, p, c] = await Promise.all([api.decks.list(), api.pdfs.list(), api.inbox.counts()])
    setDecks(d)
    setPdfs(p)
    setInboxCount(c.pending)
  }, [api])

  useEffect(() => {
    refresh()
    api.settings.get().then(setConfig)
    api.win.isMaximized().then(setMaximized)
    const onResize = () => api.win.isMaximized().then(setMaximized)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [api, refresh])

  /* F11 全屏 / Esc 退出全屏：窗口本身是固定小窗，但允许铺满屏幕 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'F11') {
        e.preventDefault()
        api.win.fullscreen()
        return
      }
      if (e.key === 'Escape' && document.fullscreenElement) {
        document.exitFullscreen().catch(() => {})
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [api])

  useEffect(() => {
    const theme = config?.theme ?? 'system'
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = () => {
      if (theme === 'wallpaper') {
        // 壁纸模式下深浅色看壁纸亮度，由下面的壁纸 effect 来定
        document.documentElement.setAttribute('data-theme', 'dark')
        return
      }
      const dark = theme === 'dark' || (theme === 'system' && mq.matches)
      document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light')
    }
    apply()
    mq.addEventListener('change', apply)
    return () => mq.removeEventListener('change', apply)
  }, [config?.theme])

  /* 壁纸：铺成固定背景，并按亮度决定用深色还是浅色文字 */
  useEffect(() => {
    const root = document.documentElement
    if (config?.theme !== 'wallpaper') {
      root.removeAttribute('data-wallpaper')
      root.style.removeProperty('--wallpaper-url')
      return
    }
    let alive = true
    api.wallpaper.data().then((url) => {
      if (!alive || !url) return
      root.style.setProperty('--wallpaper-url', `url("${url}")`)
      root.setAttribute('data-wallpaper', 'on')
      // 取整图平均亮度：亮壁纸配浅色 UI，暗壁纸配深色 UI
      const img = new Image()
      img.onload = () => {
        if (!alive) return
        try {
          const c = document.createElement('canvas')
          const w = (c.width = 32)
          const h = (c.height = 32)
          const ctx = c.getContext('2d')
          if (!ctx) return
          ctx.drawImage(img, 0, 0, w, h)
          const data = ctx.getImageData(0, 0, w, h).data
          let sum = 0
          for (let i = 0; i < data.length; i += 4) {
            sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]
          }
          const avg = sum / (data.length / 4)
          root.setAttribute('data-theme', avg > 140 ? 'light' : 'dark')
        } catch {
          /* 读不出像素就保持深色 */
        }
      }
      img.src = url
    })
    return () => {
      alive = false
    }
  }, [api, config?.theme, config?.wallpaper])

  const updateConfig = useCallback(
    async (patch: Partial<AppConfig>) => {
      await api.settings.set(patch)
      const full = await api.settings.get()
      setConfig(full)
    },
    [api]
  )

  const startReview = (deckId?: number) => {
    const deck = deckId ? decks.find((d) => d.id === deckId) : undefined
    setReview({ deckId, deckName: deck?.name })
  }

  /** 首页「学习新卡」：把抽好的这批新卡直接送进「考一遍」 */
  const startLearn = (cardIds: number[]) => {
    setTriage(false)
    setReview({
      cardIds,
      surface: 'learn',
      deckName: '今日应学',
      autoStart: { mode: 'new', intensity: 'test' }
    })
  }

  /** 首页「复习到期」：到期旧卡进「考一遍」 */
  const startReviewDue = (cardIds: number[]) => {
    setTriage(false)
    setReview({
      cardIds,
      surface: 'review',
      deckName: '今日复习',
      autoStart: { mode: 'review', intensity: 'test' }
    })
  }

  /** 侧边栏「阅读」：进书目页（左栏文献 / 右栏最近阅读），不直接开 PDF */
  const openReader = (pdfId: number, page = 1, highlight?: string, quote?: string) => {
    setReader({ pdfId, page, highlight, quote })
    setView('reader')
  }

  const openWords = (pdfId: number) => {
    setWordsPdfId(pdfId)
    setReview(null)
    setTriage(false)
    setView('words')
  }

  /**
   * 跨页跳转：卡片行的「原文 P12」在 Decks 里派发事件，阅读器自己可能没挂载，
   * 所以统一由 App 接收；阅读页的「去校验」也走同一个通道切页。
   * 依赖留空——里面只调 setState，拿首帧闭包足够。
   */
  useEffect(() => {
    const onOpenSource = (ev: Event) => {
      const d = (ev as CustomEvent<{ pdfId?: number; page?: number; query?: string }>).detail
      if (!d || typeof d.pdfId !== 'number' || d.pdfId <= 0) return
      setReader({
        pdfId: d.pdfId,
        page: Math.max(1, d.page || 1),
        highlight: String(d.query || '').trim().slice(0, 40) || undefined,
        quote: String((d as any).quote || '').trim().slice(0, 200) || undefined
      })
      setReview(null)
      setTriage(false)
      setView('reader')
    }
    const onNavigate = (ev: Event) => {
      const target = (ev as CustomEvent<string>).detail
      if (typeof target !== 'string') return
      // 「过审」不是独立 view，而是 inbox 上叠的一层，单独处理
      if (target === 'triage') {
        setReview(null)
        setTriage(true)
        setView('inbox')
        return
      }
      setReview(null)
      setTriage(false)
      setView(target as View)
    }
    window.addEventListener('zhima:open-source', onOpenSource)
    window.addEventListener('zhima:navigate', onNavigate)
    return () => {
      window.removeEventListener('zhima:open-source', onOpenSource)
      window.removeEventListener('zhima:navigate', onNavigate)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const title = review ? (review.resume ? '复习' : '正在做题') : triage ? '过审' : TITLES[view]

  return (
    <div className="app">
      <TitleBar title={title} maximized={maximized} />
      <div className="body">
        <SideNav
          view={triage ? 'inbox' : view}
          inboxCount={inboxCount}
          onChange={(v) => {
            setReview(null)
            setTriage(false)
            // 从侧栏离开「阅读」时把正在看的那本一起关掉，下次进来仍是书目页
            if (v !== 'reader') setReader(null)
            setView(v)
            // 切页时顺手对一下校验箱角标：快速收集窗、分节制卡这些
            // 都会在别处往收件箱里塞东西，不刷新的话数字会停在旧值
            api.inbox
              .counts()
              .then((c) => setInboxCount(c.pending))
              .catch(() => undefined)
          }}
        />
        <div className="content">
          {triage ? (
            <Triage
              decks={decks}
              onExit={() => {
                setTriage(false)
                refresh()
              }}
              toast={toast}
              onRefresh={refresh}
            />
          ) : review ? (
            <Review
              deckId={review.deckId}
              deckName={review.deckName}
              cardIds={review.cardIds}
              surface={review.surface}
              resume={review.resume}
              autoStart={review.autoStart}
              onExit={() => {
                setReview(null)
                refresh()
              }}
              onRefresh={refresh}
              toast={toast}
            />
          ) : view === 'home' ? (
            <Home
              decks={decks}
              onLearn={startLearn}
              onReviewDue={startReviewDue}
              onPractice={(ids, intensity) =>
                setReview({
                  cardIds: ids,
                  autoStart: { mode: 'random', intensity: intensity || 'test' }
                })
              }
              onResumeSession={() => setReview({ resume: true })}
              onOpenDeck={(id) => {
                setDeckFocus(id)
                setView('decks')
              }}
              onOpenReader={openReader}
              onGo={setView}
            />
          ) : view === 'inbox' ? (
            <Inbox onOpenTriage={() => setTriage(true)} toast={toast} onRefresh={refresh} />
          ) : view === 'decks' ? (
            <Decks
              decks={decks}
              initialDeckId={deckFocus}
              onRefresh={refresh}
              toast={toast}
              onStartReview={startReview}
            />
          ) : view === 'mindmap' ? (
            <MindMap toast={toast} />
          ) : view === 'favorites' ? (
            <Favorites
              toast={toast}
              /* 练整组就是做题：直接进考一遍 */
              onPractice={(ids) =>
                setReview({ cardIds: ids, autoStart: { mode: 'random', intensity: 'test' } })
              }
              onOpenDeck={(id) => {
                setDeckFocus(id)
                setView('decks')
              }}
              onRefresh={refresh}
            />
          ) : view === 'reader' ? (
            <Reader
              pdfs={pdfs}
              decks={decks}
              target={reader}
              onOpen={openReader}
              onClose={() => setReader(null)}
              onGoImport={() => setView('import')}
              toast={toast}
              onRefresh={refresh}
            />
          ) : view === 'errors' ? (
            <Errors
              /* 错题练习就是要做题：直接进「考一遍」，不再让人先选强度、更不该落到背诵页 */
              onPractice={(ids) =>
                setReview({
                  cardIds: ids,
                  deckName: '错题练习',
                  autoStart: { mode: 'wrong', intensity: 'test' }
                })
              }
              toast={toast}
              onRefresh={refresh}
            />
          ) : view === 'import' ? (
            <ImportView
              pdfs={pdfs}
              decks={decks}
              onRefresh={refresh}
              toast={toast}
              onOpenReader={openReader}
              onOpenWords={openWords}
            />
          ) : view === 'words' ? (
            <Words
              pdfs={pdfs}
              decks={decks}
              initialPdfId={wordsPdfId}
              defaultBackMode={config?.batchBack ?? 'empty'}
              toast={toast}
              onRefresh={refresh}
              onOpenReader={openReader}
            />
          ) : (
            <Settings config={config} onConfigChange={updateConfig} toast={toast} onRefresh={refresh} />
          )}
        </div>
      </div>

      <ToastStack items={toasts} />
    </div>
  )
}
