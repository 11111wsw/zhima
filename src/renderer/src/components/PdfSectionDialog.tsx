import { useEffect, useMemo, useRef, useState } from 'react'
import { Btn, Modal } from './ui'
import type { PdfDoc, SectionRow } from '../../../shared/types'

const api = window.api

/**
 * 手动分节：缩略图 + 圈页码范围 + 在这节里制卡。
 *
 * 缩略图由主进程渲染（见 main/thumbs.ts），渲染进程只收小 JPEG：
 * 《内科学》第 10 版整本 185MB，UI 进程一旦去读原始 PDF 就会白屏退出。
 * 这里只按「可见页」批量要图，一屏一屏地加载，982 页也不会卡。
 */
function Thumb(props: {
  pageNo: number
  mark: '' | 'start' | 'end' | 'in'
  src?: string
  onNeed: (page: number) => void
  onClick: () => void
}) {
  const boxRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (props.src) return
    const el = boxRef.current
    if (!el) return
    const scroller = el.closest('.sec-grid-wrap')
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) props.onNeed(props.pageNo)
      },
      { root: scroller instanceof Element ? scroller : null, rootMargin: '240px 0px' }
    )
    io.observe(el)
    return () => io.disconnect()
  }, [props.pageNo, props.src])

  return (
    <div
      ref={boxRef}
      className={`sec-thumb ${props.mark ? `is-${props.mark}` : ''}`}
      onClick={props.onClick}
      title={`第 ${props.pageNo} 页`}
    >
      <div className="sec-thumb-canvas">
        {props.src ? (
          <img src={props.src} alt={`第 ${props.pageNo} 页`} />
        ) : (
          <span className="sec-thumb-wait" />
        )}
      </div>
      <div className="sec-thumb-no">{props.pageNo}</div>
    </div>
  )
}

export function PdfSectionDialog(props: {
  doc: PdfDoc
  onClose: () => void
  toast: (msg: string, kind?: 'error') => void
  /** 往校验箱里塞了新草稿之后通知外面刷新，否则侧栏「校验」的角标不会动 */
  onCardsAdded?: () => void
}) {
  const total = props.doc.page_count || 1
  const [thumbs, setThumbs] = useState<Record<number, string>>({})
  const [sections, setSections] = useState<SectionRow[]>([])
  const [range, setRange] = useState<{ start: number; end: number } | null>(null)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState('')
  // 每个节各记一个「要生成几张」，机器制卡与 AI 制卡都按这个数来
  const [countFor, setCountFor] = useState<Record<number, number>>({})
  const [manual, setManual] = useState<{
    sectionId: number
    front: string
    back: string
    page: string
  } | null>(null)

  const pending = useRef<Set<number>>(new Set())
  const asked = useRef<Set<number>>(new Set())
  const timer = useRef<any>(null)
  const alive = useRef(true)
  const wrapRef = useRef<HTMLDivElement>(null)

  /** 把某一页滚到视野中间（填页码、或刚建完节时用） */
  const scrollToPage = (page: number) => {
    const wrap = wrapRef.current
    if (!wrap) return
    const el = wrap.querySelectorAll('.sec-thumb')[page - 1] as HTMLElement | undefined
    if (el) el.scrollIntoView({ block: 'center' })
  }

  const refresh = async () => {
    try {
      setSections(await api.sections.list(props.doc.id))
    } catch {
      /* 列不出节不影响页面本身 */
    }
  }

  const flush = async () => {
    timer.current = null
    const batch = [...pending.current].slice(0, 16)
    if (batch.length === 0) return
    for (const p of batch) pending.current.delete(p)
    try {
      const got = await api.pdfs.thumbs(props.doc.id, batch)
      if (!alive.current) return
      setThumbs((prev) => {
        const next = { ...prev }
        for (const [k, v] of Object.entries(got || {})) next[Number(k)] = v
        return next
      })
    } catch {
      /* 单批失败不重试，滚回来会再要一次 */
    }
    if (pending.current.size > 0 && !timer.current) timer.current = setTimeout(flush, 120)
  }

  const need = (page: number) => {
    if (asked.current.has(page)) return
    asked.current.add(page)
    pending.current.add(page)
    if (!timer.current) timer.current = setTimeout(flush, 150)
  }

  useEffect(() => {
    alive.current = true
    refresh()
    // 打开就停在第 1 页：Chromium 的滚动锚定会把位置留在上一次的地方
    requestAnimationFrame(() => {
      if (wrapRef.current) wrapRef.current.scrollTop = 0
    })
    return () => {
      alive.current = false
      if (timer.current) clearTimeout(timer.current)
      // 释放主进程那份 pdfjs 实例（185MB 的教材不能一直挂着）
      api.pdfs.thumbsRelease().catch(() => undefined)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.doc.id])

  const pages = useMemo(() => Array.from({ length: total }, (_, i) => i + 1), [total])
  const lo = range ? Math.min(range.start, range.end) : 0
  const hi = range ? Math.max(range.start, range.end) : 0
  const picked = range ? hi - lo + 1 : 0

  const clickPage = (p: number) => {
    setRange((r) => {
      if (!r) return { start: p, end: p }
      if (r.start === r.end) {
        if (p === r.start) return r
        return p < r.start ? { start: p, end: r.start } : { start: r.start, end: p }
      }
      // 已经有完整区间：再点一下就是重新开始
      return { start: p, end: p }
    })
  }

  /*
   * 起止页输入框单独存「用户正在敲的字符串」。
   * 之前是直接把 min/max 归一化后的 lo/hi 绑到两个框上：
   * 起始页一旦填得比终止页大，lo 立刻变成原来的终止页，
   * 你敲的数字就「跳」到右边那个框里 —— 表现就是起始页改不动、只能改终止页。
   */
  const [edges, setEdges] = useState<{ s: string; e: string }>({ s: '', e: '' })
  useEffect(() => {
    setEdges(range ? { s: String(range.start), e: String(range.end) } : { s: '', e: '' })
  }, [range?.start, range?.end])

  const commitEdge = (which: 'start' | 'end', raw: string) => {
    const v = String(raw || '').trim()
    const num = Number(v)
    if (!v || !Number.isFinite(num)) {
      // 清空或乱填：退回当前真实值，不要硬塞成 1
      setEdges(
        range
          ? { s: String(range.start), e: String(range.end) }
          : { s: '', e: '' }
      )
      return
    }
    const n = Math.min(Math.max(1, Math.round(num)), total)
    setRange((r) => {
      const base = r ?? { start: n, end: n }
      return which === 'start' ? { start: n, end: base.end } : { start: base.start, end: n }
    })
    scrollToPage(n)
  }

  const saveSection = async () => {
    if (!range) {
      props.toast('先在缩略图上点一下起始页', 'error')
      return
    }
    setBusy('save')
    try {
      const sec = await api.sections.create({
        pdfId: props.doc.id,
        name: name.trim(),
        startPage: lo,
        endPage: hi
      })
      setName('')
      setRange(null)
      await refresh()
      props.toast(`已新建「${sec.name}」（第 ${sec.start_page}–${sec.end_page} 页）`)
    } catch (e: any) {
      props.toast(e?.message || '保存失败', 'error')
    } finally {
      setBusy('')
    }
  }

  const runAuto = async (sec: SectionRow) => {
    setBusy(`auto-${sec.id}`)
    try {
      const r = await api.sections.autoCards(sec.id, { words: 15, sentences: 15 })
      await refresh()
      const totalMade = r.words + r.sentences
      if (totalMade > 0) props.onCardsAdded?.()
      if (totalMade === 0) {
        props.toast('这一节里没找到够格做卡的词句，试试扩大页范围')
      } else {
        props.toast(
          `「${sec.name}」生成 ${totalMade} 张待校验（术语 ${r.words} · 考点句 ${r.sentences}）`
        )
      }
    } catch (e: any) {
      props.toast(e?.message || '自动制卡失败', 'error')
    } finally {
      setBusy('')
    }
  }

  /** 机器制卡：按这一节的页范围抽术语/考点句，张数由输入框决定 */
  const runMachine = async (sec: SectionRow) => {
    const n = Math.max(1, Math.min(200, countFor[sec.id] ?? 10))
    const words = Math.max(1, Math.round(n * 0.6))
    const sentences = Math.max(1, n - words)
    setBusy(`machine-${sec.id}`)
    try {
      const r = await api.sections.autoCards(sec.id, { words, sentences })
      await refresh()
      const made = r.words + r.sentences
      if (made > 0) props.onCardsAdded?.()
      props.toast(
        made > 0
          ? `「${sec.name}」机器制卡 ${made} 张待校验（术语 ${r.words} · 考点句 ${r.sentences}）`
          : '这一节里没找到够格做卡的词句，试试扩大页范围'
      )
    } catch (e: any) {
      props.toast(e?.message || '机器制卡失败', 'error')
    } finally {
      setBusy('')
    }
  }

  /** AI 制卡：把这一节的页交给模型，按张数出卡（范围就是节的页码范围） */
  const runAi = async (sec: SectionRow) => {
    const n = Math.max(1, Math.min(200, countFor[sec.id] ?? 10))
    setBusy(`ai-${sec.id}`)
    const off = api.ai.onProgress((p) => props.toast(p.message))
    try {
      const r = await api.ai.cards({
        pdfId: props.doc.id,
        from: sec.start_page,
        to: sec.end_page,
        count: n
      })
      await refresh()
      if (r.created > 0) props.onCardsAdded?.()
      const tail = r.shortfall > 0 ? `，差 ${r.shortfall} 张（这节里能独立成卡的点不够，或模型判重）` : ''
      props.toast(
        r.created > 0
          ? `「${sec.name}」AI 制卡：要求 ${r.requested} 张，实际 ${r.created} 张${tail}`
          : `AI 没出卡：${(r.errors && r.errors[0]) || '换个页范围或减少张数再试'}`,
        r.created > 0 ? undefined : 'error'
      )
    } catch (e: any) {
      props.toast(e?.message || 'AI 制卡失败', 'error')
    } finally {
      off?.()
      setBusy('')
    }
  }

  const runRemove = async (sec: SectionRow) => {
    setBusy(`del-${sec.id}`)
    try {
      await api.sections.remove(sec.id)
      await refresh()
      props.toast(`已删除「${sec.name}」，卡片仍然留在校验箱和牌组里`)
    } catch (e: any) {
      props.toast(e?.message || '删除失败', 'error')
    } finally {
      setBusy('')
    }
  }

  const submitManual = async () => {
    if (!manual) return
    if (!manual.front.trim()) {
      props.toast('正面不能为空', 'error')
      return
    }
    setBusy('manual')
    try {
      await api.sections.createCard(
        manual.sectionId,
        manual.front,
        manual.back,
        Number(manual.page) || null
      )
      setManual(null)
      await refresh()
      props.onCardsAdded?.()
      props.toast('已加入校验箱，过审后进牌组')
    } catch (e: any) {
      props.toast(e?.message || '保存失败', 'error')
    } finally {
      setBusy('')
    }
  }

  return (
    <Modal
      title={`分节制卡 · ${props.doc.title}`}
      onClose={props.onClose}
      width={1020}
      footer={
        <>
          <span className="sec-hint">
            点一页当起点，再点一页当终点；也可以直接填页码。制出来的卡都先进校验箱。
          </span>
          <Btn onClick={props.onClose}>关闭</Btn>
          <Btn variant="primary" onClick={saveSection} disabled={!range || busy === 'save'}>
            {busy === 'save' ? '保存中…' : '保存为节'}
          </Btn>
        </>
      }
    >
      <div className="sec-layout">
        <div className="sec-grid-wrap" ref={wrapRef}>
          <div className="sec-grid">
            {pages.map((p) => (
              <Thumb
                key={p}
                pageNo={p}
                src={thumbs[p]}
                onNeed={need}
                mark={
                  !range ? '' : p === lo ? 'start' : p === hi ? 'end' : p > lo && p < hi ? 'in' : ''
                }
                onClick={() => clickPage(p)}
              />
            ))}
          </div>
        </div>

        <div className="sec-side">
          <div className="sec-block">
            <div className="sec-label">当前选区</div>
            {range ? (
              <div className="sec-range">
                第 <b>{lo}</b> – <b>{hi}</b> 页 · 共 {picked} 页
              </div>
            ) : (
              <div className="sec-range sec-muted">还没选</div>
            )}
            <div className="sec-edges">
              <input
                className="field"
                type="number"
                min={1}
                max={total}
                value={edges.s}
                placeholder="起"
                onChange={(e) => setEdges((p) => ({ ...p, s: e.target.value }))}
                onBlur={(e) => commitEdge('start', e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && commitEdge('start', (e.target as HTMLInputElement).value)}
              />
              <span>–</span>
              <input
                className="field"
                type="number"
                min={1}
                max={total}
                value={edges.e}
                placeholder="止"
                onChange={(e) => setEdges((p) => ({ ...p, e: e.target.value }))}
                onBlur={(e) => commitEdge('end', e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && commitEdge('end', (e.target as HTMLInputElement).value)}
              />
            </div>
            <input
              className="field"
              placeholder={range ? `第 ${lo}–${hi} 页` : '节名（可留空）'}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <Btn
              variant="primary"
              onClick={saveSection}
              disabled={!range || busy === 'save'}
              style={{ width: '100%' }}
            >
              {busy === 'save' ? '保存中…' : '保存为节'}
            </Btn>
          </div>

          <div className="sec-block sec-sections">
            <div className="sec-label">已分的节（{sections.length}）</div>
            {sections.length === 0 && <div className="sec-muted">还没有节</div>}
            {sections.map((s) => (
              <div key={s.id} className="sec-item">
                <div className="sec-item-top">
                  <span className="sec-item-name" title={s.name}>
                    {s.name}
                  </span>
                  <span className="sec-item-pages">
                    p{s.start_page}–{s.end_page}
                  </span>
                </div>
                <div className="sec-item-acts">
                  <span className="sec-count">
                    生成
                    <input
                      className="sec-count-input"
                      type="number"
                      min={1}
                      max={200}
                      value={countFor[s.id] ?? 10}
                      onChange={(e) =>
                        setCountFor((prev) => ({ ...prev, [s.id]: Math.max(1, Number(e.target.value) || 1) }))
                      }
                    />
                    张
                  </span>
                  <button
                    className="sec-mini"
                    onClick={() => runMachine(s)}
                    disabled={busy === `machine-${s.id}` || busy.startsWith('ai-')}
                  >
                    {busy === `machine-${s.id}` ? '生成中…' : '机器制卡'}
                  </button>
                  <button
                    className="sec-mini"
                    onClick={() => runAi(s)}
                    disabled={busy === `ai-${s.id}` || busy.startsWith('machine-')}
                  >
                    {busy === `ai-${s.id}` ? '模型在读…' : 'AI 制卡'}
                  </button>
                  <button
                    className="sec-mini"
                    onClick={() =>
                      setManual({ sectionId: s.id, front: '', back: '', page: String(s.start_page) })
                    }
                  >
                    手动加卡
                  </button>
                  <button
                    className="sec-mini sec-mini-danger"
                    onClick={() => runRemove(s)}
                    disabled={busy === `del-${s.id}`}
                  >
                    删除
                  </button>
                  {s.pending_count > 0 && (
                    <span className="sec-item-pending">待审 {s.pending_count}</span>
                  )}
                </div>
              </div>
            ))}
          </div>

          {manual && (
            <div className="sec-block sec-manual">
              <div className="sec-label">手动加一张卡</div>
              <input
                className="field"
                placeholder="正面：要问什么"
                value={manual.front}
                onChange={(e) => setManual({ ...manual, front: e.target.value })}
              />
              <textarea
                className="field"
                rows={3}
                placeholder="背面：答案"
                value={manual.back}
                onChange={(e) => setManual({ ...manual, back: e.target.value })}
              />
              <div className="sec-edges">
                <input
                  className="field"
                  type="number"
                  placeholder="页码"
                  value={manual.page}
                  onChange={(e) => setManual({ ...manual, page: e.target.value })}
                />
                <Btn onClick={() => setManual(null)}>取消</Btn>
                <Btn variant="primary" onClick={submitManual} disabled={busy === 'manual'}>
                  存入校验箱
                </Btn>
              </div>
            </div>
          )}
        </div>
      </div>
    </Modal>
  )
}
