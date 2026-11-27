import { useCallback, useEffect, useMemo, useState } from 'react'
import { BookOpen, Layers, Plus, X } from 'lucide-react'
import type { ChapterRow, Deck, PdfDoc, WordStat } from '../../../shared/types'
import type { WordDetail } from '../../../shared/api'
import { Btn, Empty, Modal, Panel, SearchBox } from '../components/ui'

interface Props {
  pdfs: PdfDoc[]
  decks: Deck[]
  initialPdfId: number | null
  defaultBackMode: 'empty' | 'example'
  toast: (text: string, type?: 'info' | 'error') => void
  onRefresh: () => Promise<void>
  onOpenReader: (pdfId: number, page: number, highlight?: string) => void
}

export default function Words({
  pdfs,
  decks,
  initialPdfId,
  defaultBackMode,
  toast,
  onRefresh,
  onOpenReader
}: Props) {
  const api = window.api
  const [pdfId, setPdfId] = useState<number | null>(initialPdfId ?? pdfs[0]?.id ?? null)
  const [limit, setLimit] = useState(50)
  const [q, setQ] = useState('')
  const [onlyNew, setOnlyNew] = useState(false)
  const [words, setWords] = useState<WordStat[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [detail, setDetail] = useState<WordDetail | null>(null)
  const [deckId, setDeckId] = useState<number | null>(decks[0]?.id ?? null)
  const [backMode, setBackMode] = useState<'empty' | 'example'>(defaultBackMode)
  const [busy, setBusy] = useState(false)
  const [singleModal, setSingleModal] = useState<WordDetail | null>(null)
  const [singleDeck, setSingleDeck] = useState<number | null>(decks[0]?.id ?? null)
  /** 下拉框里选「＋ 新建牌组…」时就地展开输入框：batch = 批量条，single = 单张弹窗 */
  const [newDeckMode, setNewDeckMode] = useState<'batch' | 'single' | null>(null)
  const [newDeckName, setNewDeckName] = useState('')
  const [creatingDeck, setCreatingDeck] = useState(false)
  /** 章节切分：-1 = 全书 */
  const [chapters, setChapters] = useState<ChapterRow[]>([])
  const [chapIdx, setChapIdx] = useState(-1)
  const [chapOpen, setChapOpen] = useState(false)

  useEffect(() => {
    if (initialPdfId) setPdfId(initialPdfId)
  }, [initialPdfId])

  useEffect(() => {
    if (!decks.length) return
    setDeckId((d) => d ?? decks[0].id)
    setSingleDeck((d) => d ?? decks[0].id)
  }, [decks])

  const currentPdf = useMemo(() => pdfs.find((p) => p.id === pdfId) || null, [pdfs, pdfId])

  // 换文档时重新切章；页数少的文档不显示章节选择
  useEffect(() => {
    setChapIdx(-1)
    if (!pdfId) {
      setChapters([])
      return
    }
    let alive = true
    api.pdfs
      .chapters(pdfId)
      .then((rows) => alive && setChapters(rows))
      .catch(() => alive && setChapters([]))
    return () => {
      alive = false
    }
  }, [api, pdfId])

  const chaptersUsable = chapters.length >= 2
  const chap = chaptersUsable && chapIdx >= 0 ? chapters[chapIdx] : null

  const load = useCallback(async () => {
    if (!pdfId) {
      setWords([])
      return
    }
    const list = await api.words.list({
      pdfId,
      limit,
      q,
      onlyNew,
      startPage: chap?.startPage,
      endPage: chap?.endPage
    })
    setWords(list)
  }, [api, pdfId, limit, q, onlyNew, chap?.startPage, chap?.endPage])

  useEffect(() => {
    load()
  }, [load])

  useEffect(() => {
    setSelected(new Set())
  }, [pdfId, limit, onlyNew, q, chapIdx])

  const toggle = (token: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(token)) next.delete(token)
      else next.add(token)
      return next
    })
  }

  const allChecked = words.length > 0 && words.every((w) => selected.has(w.token))

  const generate = async () => {
    if (!pdfId || !deckId || !selected.size) return
    setBusy(true)
    try {
      const tokens = Array.from(selected)
      const details = await Promise.all(tokens.map((t) => api.words.detail(pdfId, t)))
      const items = details.filter(Boolean).map((d) => {
        const ex = d!.examples[0]
        return {
          front: d!.token,
          example: ex ? `${ex.sentence}` : '',
          sourcePdfId: pdfId,
          sourcePage: ex?.page_no ?? d!.first_page,
          sourceTitle: currentPdf?.title || ''
        }
      })
      const r = (await api.cards.batchCreate({ deckId, backMode, items })) as {
        added: number
        skipped?: number
      }
      const skipped = r.skipped ?? 0
      toast(skipped > 0 ? `已生成 ${r.added} 张，跳过重复 ${skipped} 张` : `已生成 ${r.added} 张`)
      setSelected(new Set())
      await Promise.all([load(), onRefresh()])
    } catch (e: any) {
      toast(e?.message || '生成失败', 'error')
    } finally {
      setBusy(false)
    }
  }

  const createSingle = async () => {
    if (!singleModal || !singleDeck || !pdfId) return
    const ex = singleModal.examples[0]
    await api.cards.create({
      deckId: singleDeck,
      front: singleModal.token,
      back: '',
      example: ex ? ex.sentence : '',
      sourcePdfId: pdfId,
      sourcePage: ex?.page_no ?? singleModal.first_page,
      sourceTitle: currentPdf?.title || ''
    })
    setSingleModal(null)
    toast('卡片已保存')
    await Promise.all([load(), onRefresh()])
  }

  /** 两处「＋ 新建牌组…」共用：建好后刷新牌组列表，并把选择切到新牌组 */
  const createDeckInline = async () => {
    const scope = newDeckMode
    if (!scope || creatingDeck) return
    const name = newDeckName.trim()
    if (!name) {
      toast('请先填写牌组名称', 'error')
      return
    }
    setCreatingDeck(true)
    try {
      const deck = await api.decks.create(name)
      // 父组件的 refresh 会重新拉 decks，下拉列表里立刻就有新牌组
      await onRefresh()
      if (scope === 'batch') setDeckId(deck.id)
      else setSingleDeck(deck.id)
      setNewDeckMode(null)
      setNewDeckName('')
      toast(`已新建牌组「${deck.name}」`)
    } catch (e: any) {
      toast(e?.message || '新建牌组失败', 'error')
    } finally {
      setCreatingDeck(false)
    }
  }

  if (!pdfs.length) {
    return (
      <Panel title="词表">
        <Empty text="还没有导入 PDF" hint="先在「导入」页添加 PDF，再回来查词制卡" />
      </Panel>
    )
  }

  return (
    <>
      <div className="words-layout">
      <Panel
        title="词表"
        actions={
          <select
            className="field"
            style={{ width: 260, height: 32 }}
            value={pdfId ?? ''}
            onChange={(e) => setPdfId(Number(e.target.value))}
          >
            {pdfs.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title}
              </option>
            ))}
          </select>
        }
      >
        <SearchBox value={q} onChange={setQ} placeholder="搜索词…" />
        <div className="row" style={{ flexWrap: 'wrap' }}>
          {[50, 100, 200].map((n) => (
            <button
              key={n}
              className={`chip ${limit === n ? 'active' : ''}`}
              onClick={() => setLimit(n)}
            >
              前 {n} 个
            </button>
          ))}
          <button
            className={`chip ${onlyNew ? 'active' : ''}`}
            onClick={() => setOnlyNew((v) => !v)}
          >
            只看未制卡
          </button>
          {chaptersUsable && (
            <button
              className={`chip ${chap ? 'active' : ''}`}
              onClick={() => setChapOpen((v) => !v)}
              title="长篇 PDF 按章筛选词表"
            >
              <BookOpen size={12} strokeWidth={1.5} style={{ marginRight: 4 }} />
              {chap ? `${chap.title}` : '全书'}
            </button>
          )}
          <div className="spacer" />
          <span style={{ fontSize: 12, color: 'var(--muted)' }}>
            {chap
              ? `第 ${chap.startPage}–${chap.endPage} 页 · 本章 ${chap.tokenCount} 个词条`
              : `共 ${currentPdf?.token_count ?? 0} 个词条`}{' '}
            · 已选 {selected.size}
          </span>
        </div>

        {/* 章节选择：点开后再选，平时只占一行 */}
        {chaptersUsable && chapOpen && (
          <div className="chap-panel">
            <div className="chap-head">
              <span>选择章节（{chapters.length} 章）</span>
              <div className="spacer" />
              <Btn variant="ghost" onClick={() => setChapOpen(false)}>
                收起
              </Btn>
            </div>
            <div className="chap-list">
              <button
                className={`chap-item ${chapIdx === -1 ? 'active' : ''}`}
                onClick={() => {
                  setChapIdx(-1)
                  setChapOpen(false)
                }}
              >
                <span className="chap-title">全书</span>
                <span className="chap-meta">{currentPdf?.page_count ?? 0} 页 · {currentPdf?.token_count ?? 0} 词条</span>
              </button>
              {chapters.map((c) => (
                <button
                  key={c.idx}
                  className={`chap-item ${chapIdx === c.idx ? 'active' : ''}`}
                  onClick={() => {
                    setChapIdx(c.idx)
                    setChapOpen(false)
                  }}
                >
                  <span className="chap-title">{c.title}</span>
                  <span className="chap-meta">
                    第 {c.startPage}–{c.endPage} 页 · {c.tokenCount} 词条
                    {c.topWords.length ? ` · ${c.topWords.slice(0, 3).join('、')}` : ''}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* 批量制卡工具条：放在列表上方，勾选后立刻就能改设置 */}
        {selected.size > 0 && (
          <div className="row batch-bar" style={{ flexWrap: 'wrap' }}>
            <span style={{ fontSize: 13 }}>已选 {selected.size} 个词</span>
            <div className="spacer" />
            <span style={{ fontSize: 12, color: 'var(--muted)' }}>背面</span>
            <div className="segmented">
              <button className={backMode === 'empty' ? 'active' : ''} onClick={() => setBackMode('empty')}>
                留空
              </button>
              <button className={backMode === 'example' ? 'active' : ''} onClick={() => setBackMode('example')}>
                例句
              </button>
            </div>
            <select
              className="field"
              style={{ width: 180, height: 32 }}
              value={deckId ?? ''}
              onChange={(e) => {
                const v = e.target.value
                if (v === '__new__') {
                  // 不把 deckId 设成特殊值，只是就地展开输入框
                  setNewDeckName('')
                  setNewDeckMode('batch')
                  return
                }
                setDeckId(Number(v))
              }}
            >
              {decks.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
              <option value="__new__">＋ 新建牌组…</option>
            </select>
            {newDeckMode === 'batch' && (
              <div className="row" style={{ gap: 6 }}>
                <input
                  className="field"
                  style={{ width: 150, height: 32 }}
                  placeholder="新牌组名称"
                  autoFocus
                  value={newDeckName}
                  onChange={(e) => setNewDeckName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      createDeckInline()
                    } else if (e.key === 'Escape') {
                      setNewDeckMode(null)
                      setNewDeckName('')
                    }
                  }}
                />
                <Btn onClick={createDeckInline} disabled={creatingDeck}>
                  {creatingDeck ? '创建中…' : '创建'}
                </Btn>
                <Btn
                  variant="ghost"
                  onClick={() => {
                    setNewDeckMode(null)
                    setNewDeckName('')
                  }}
                >
                  取消
                </Btn>
              </div>
            )}
            <Btn variant="primary" onClick={generate} disabled={busy}>
              <Layers size={14} strokeWidth={1.5} />
              生成卡片
            </Btn>
          </div>
        )}

        <div className="word-table">
          <div className="word-head">
            <input
              type="checkbox"
              className="check"
              checked={allChecked}
              onChange={(e) => {
                if (e.target.checked) setSelected(new Set(words.map((w) => w.token)))
                else setSelected(new Set())
              }}
            />
            <span>词</span>
            <span>出现次数</span>
            <span>首次出现</span>
            <span>已制卡</span>
          </div>
          {words.length === 0 ? (
            <Empty text={chap ? '这一章没有匹配的词' : '没有匹配的词'} />
          ) : (
            words.map((w) => (
              <div key={w.token} className="word-row" onClick={() => api.words.detail(pdfId!, w.token).then(setDetail)}>
                <input
                  type="checkbox"
                  className="check"
                  checked={selected.has(w.token)}
                  onClick={(e) => e.stopPropagation()}
                  onChange={() => toggle(w.token)}
                />
                <span className="word-token">
                  {w.token}
                  {w.is_proper ? (
                    <span className="tag" style={{ marginLeft: 8 }}>
                      专名
                    </span>
                  ) : null}
                </span>
                <span className="word-num">{w.count}</span>
                <span className="word-num">P{w.first_page}</span>
                <span className="word-num">{(w.card_count ?? 0) > 0 ? `${w.card_count} 张` : '—'}</span>
              </div>
            ))
          )}
        </div>
      </Panel>

      {detail && (
        <div className="drawer inline">
          <div className="row">
            <span style={{ fontSize: 17, fontWeight: 600 }}>{detail.token}</span>
            <span className="tag">{detail.count} 次</span>
            {detail.card_count > 0 && <span className="tag primary">已有 {detail.card_count} 张卡片</span>}
            <div className="spacer" />
            <button className="icon-btn" onClick={() => setDetail(null)}>
              <X size={16} strokeWidth={1.5} />
            </button>
          </div>
          <div className="row" style={{ fontSize: 12, color: 'var(--muted)' }}>
            <span>首次出现：第 {detail.first_page} 页</span>
          </div>
          <div className="divider" />
          <div style={{ fontSize: 12, color: 'var(--muted)' }}>原文例句</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {detail.examples.map((ex, i) => (
              <button
                key={i}
                className="list-row clickable"
                style={{ height: 'auto', minHeight: 56, alignItems: 'flex-start', padding: '10px 8px' }}
                onClick={() => onOpenReader(pdfId!, ex.page_no, ex.sentence)}
                title="点击跳到 PDF 对应页并高亮"
              >
                <div className="thumb" style={{ width: 32, height: 32, borderRadius: 8 }}>
                  <BookOpen size={15} strokeWidth={1.5} />
                </div>
                <div className="list-main">
                  <div style={{ fontSize: 12, lineHeight: 1.7, whiteSpace: 'normal', textAlign: 'left' }}>
                    {ex.sentence}
                  </div>
                  <div className="list-sub">第 {ex.page_no} 页</div>
                </div>
              </button>
            ))}
          </div>
          <div className="spacer" />
          <Btn
            variant="primary"
            onClick={() => {
              setSingleModal(detail)
              setSingleDeck(deckId ?? decks[0]?.id ?? null)
              setNewDeckMode(null)
              setNewDeckName('')
            }}
          >
            <Plus size={14} strokeWidth={1.5} />
            为这个词制卡
          </Btn>
        </div>
      )}
      </div>

      {singleModal && (
        <Modal
          title={`制卡 · ${singleModal.token}`}
          onClose={() => {
            setSingleModal(null)
            setNewDeckMode(null)
            setNewDeckName('')
          }}
          footer={
            <>
              <Btn
                onClick={() => {
                  setSingleModal(null)
                  setNewDeckMode(null)
                  setNewDeckName('')
                }}
              >
                取消
              </Btn>
              <Btn variant="primary" onClick={createSingle}>
                保存
              </Btn>
            </>
          }
        >
          <div className="form-row">
            <label className="form-label">正面</label>
            <input className="field" value={singleModal.token} readOnly />
          </div>
          <div className="form-row">
            <label className="form-label">例句（来自 {currentPdf?.title}）</label>
            <textarea
              className="field"
              rows={3}
              value={singleModal.examples[0]?.sentence || ''}
              readOnly
            />
          </div>
          <div className="form-row">
            <label className="form-label">牌组</label>
            <select
              className="field"
              value={singleDeck ?? ''}
              onChange={(e) => {
                const v = e.target.value
                if (v === '__new__') {
                  setNewDeckName('')
                  setNewDeckMode('single')
                  return
                }
                setSingleDeck(Number(v))
              }}
            >
              {decks.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
              <option value="__new__">＋ 新建牌组…</option>
            </select>
          </div>
          {newDeckMode === 'single' && (
            <div className="row" style={{ gap: 6 }}>
              <input
                className="field"
                placeholder="新牌组名称"
                autoFocus
                value={newDeckName}
                onChange={(e) => setNewDeckName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    createDeckInline()
                  } else if (e.key === 'Escape') {
                    setNewDeckMode(null)
                    setNewDeckName('')
                  }
                }}
              />
              <Btn onClick={createDeckInline} disabled={creatingDeck}>
                {creatingDeck ? '创建中…' : '创建'}
              </Btn>
              <Btn
                variant="ghost"
                onClick={() => {
                  setNewDeckMode(null)
                  setNewDeckName('')
                }}
              >
                取消
              </Btn>
            </div>
          )}
        </Modal>
      )}
    </>
  )
}
