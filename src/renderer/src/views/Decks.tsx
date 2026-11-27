import { useEffect, useMemo, useState } from 'react'
import { BookOpen, CheckSquare, Download, ListChecks, PackageOpen, Pencil, Play, Plus, Printer, Share2, ShieldCheck, Square, Trash2, Upload } from 'lucide-react'
import type { Card, Deck } from '../../../shared/types'
import { Btn, Empty, Modal, Panel, SearchBox } from '../components/ui'
import CardEditor from '../components/CardEditor'
import PrintSheetDialog from '../components/PrintSheetDialog'
import SourceJump from '../components/SourceJump'
import { FavPicker, FavStar } from '../components/FavPicker'

interface Props {
  decks: Deck[]
  initialDeckId?: number | null
  onRefresh: () => Promise<void>
  toast: (text: string, type?: 'info' | 'error') => void
  onStartReview: (deckId?: number) => void
}

const TYPE_LABEL: Record<string, string> = {
  basic: '文本',
  image: '图片',
  occlusion: '遮挡',
  mcq: '选择',
  table: '对比表',
  case: '病例',
  audio: '音频'
}

function quoteOf(c: Card): string {
  try {
    const payload = c.payload ? (typeof c.payload === 'string' ? JSON.parse(c.payload) : c.payload) : null
    const src = payload?.source || {}
    return String(payload?.quote || src.quotedText || src.quote || '').trim()
  } catch {
    return ''
  }
}

export default function Decks({ decks, initialDeckId, onRefresh, toast, onStartReview }: Props) {
  const api = window.api
  const [q, setQ] = useState('')
  const [selectedId, setSelectedId] = useState<number | null>(null)
  /** 批量管理：勾选若干张后一次性删掉 */
  const [batchMode, setBatchMode] = useState(false)
  const [picked, setPicked] = useState<Set<number>>(new Set())
  const [cards, setCards] = useState<Card[]>([])
  const [cardQ, setCardQ] = useState('')
  const [modal, setModal] = useState<
    | null
    | { type: 'newDeck' }
    | { type: 'renameDeck'; deck: Deck }
    | { type: 'deleteDeck'; deck: Deck }
    | { type: 'newCard' }
    | { type: 'editCard'; card: Card }
    | { type: 'deleteCard'; card: Card }
  >(null)
  const [form, setForm] = useState({ name: '', front: '', back: '', example: '', tags: '' })
  const [busy, setBusy] = useState(false)
  const [mcq, setMcq] = useState<any>(null)
  const [verdicts, setVerdicts] = useState<Record<number, any>>({})
  const [verdict, setVerdict] = useState<any>(null)
  const [verifying, setVerifying] = useState(false)
  const [printOpen, setPrintOpen] = useState(false)
  const [mpPreview, setMpPreview] = useState<any>(null)
  const [mpFile, setMpFile] = useState('')
  const [mpBusy, setMpBusy] = useState(false)
  const [mpPicked, setMpPicked] = useState<Set<string>>(new Set())
  /** 卡片 id → 是否在任意收藏组里（列表上的星标亮不亮） */
  const [favOf, setFavOf] = useState<Record<number, boolean>>({})
  const [favCard, setFavCard] = useState<Card | null>(null)

  const exportMedpack = async () => {
    if (!selected) return
    const name = window.prompt('署名（会写进每张卡，接收方改不掉）', '')
    if (name === null) return
    const target = await api.medpack.pickSave(`${selected.name}.medpack`)
    if (!target) return
    setMpBusy(true)
    try {
      const r = await api.medpack.export({
        deckId: selected.id,
        name: selected.name,
        author: name.trim(),
        outPath: target
      })
      toast(`已导出 ${r.cardCount} 张卡${r.mediaCount ? ` + ${r.mediaCount} 张图` : ''}的共享包`)
      if (r.skipped.length) toast(r.skipped[0], 'error')
    } finally {
      setMpBusy(false)
    }
  }

  const pickMedpack = async () => {
    const file = await api.medpack.pick()
    if (!file) return
    setMpBusy(true)
    try {
      const pv = await api.medpack.inspect(file)
      setMpFile(file)
      setMpPreview(pv)
      setMpPicked(new Set())
    } catch (e: any) {
      toast(e?.message || '这个包打不开', 'error')
    } finally {
      setMpBusy(false)
    }
  }

  const doImportMedpack = async () => {
    if (!mpPreview || !selected) return
    setMpBusy(true)
    try {
      const r = await api.medpack.import(mpFile, {
        deckId: selected.id,
        chapters: mpPicked.size ? [...mpPicked] : undefined,
        preview: mpPreview
      })
      toast(`导入完成：新增 ${r.added} 张（跳过重复 ${r.skippedDuplicate} 张）`)
      for (const line of r.report) toast(line)
      setMpPreview(null)
      await loadCards()
      await onRefresh()
    } catch (e: any) {
      toast(e?.message || '导入失败', 'error')
    } finally {
      setMpBusy(false)
    }
  }
  const [mcqBusy, setMcqBusy] = useState(false)

  const makeMcq = async (cardId: number) => {
    setMcqBusy(true)
    try {
      const r = await api.distractors.generate(cardId)
      if ('error' in r) {
        toast(r.error, 'error')
        return
      }
      setMcq(r)
    } finally {
      setMcqBusy(false)
    }
  }


  const removePicked = async () => {
    if (!picked.size) return
    if (!window.confirm(`删除选中的 ${picked.size} 张卡片？只删卡片，牌组和书都还在。`)) return
    let done = 0
    for (const id of Array.from(picked)) {
      try {
        await api.cards.remove(id)
        done += 1
      } catch {
        /* 单张失败不影响其它 */
      }
    }
    setPicked(new Set())
    setBatchMode(false)
    toast(`已删除 ${done} 张`)
    await loadCards()
  }

  const selected = useMemo(() => decks.find((d) => d.id === selectedId) || null, [decks, selectedId])
  useEffect(() => {
    setBatchMode(false)
    setPicked(new Set())
  }, [selectedId])

  useEffect(() => {
    if (selectedId == null && decks.length) setSelectedId(decks[0].id)
    if (selectedId != null && decks.length && !decks.some((d) => d.id === selectedId)) {
      setSelectedId(decks[0].id)
    }
  }, [decks, selectedId])

  // 从首页「最近牌组」点进来时，直接选中所点的那个牌组
  useEffect(() => {
    if (initialDeckId != null) setSelectedId(initialDeckId)
  }, [initialDeckId])

  const loadCards = async () => {
    if (!selectedId) {
      setCards([])
      return
    }
    const list = await api.cards.list({ deckId: selectedId, q: cardQ, limit: 800 })
    setCards(list)
    setVerdicts(await api.provenance.deckVerdicts(selectedId))
    // 星标状态：一次批量问清这批卡各自在几个收藏组里，不逐张往返
    const counts = await api.fav.cardFavCounts(list.map((c) => c.id))
    const marks: Record<number, boolean> = {}
    for (const c of list) marks[c.id] = (counts[c.id] || 0) > 0
    setFavOf(marks)
  }

  /** 收藏窗关闭后，把星标状态刷新一遍 */
  const reloadFavMarks = async () => {
    const counts = await api.fav.cardFavCounts(cards.map((c) => c.id))
    const marks: Record<number, boolean> = {}
    for (const c of cards) marks[c.id] = (counts[c.id] || 0) > 0
    setFavOf(marks)
  }

  const runVerify = async () => {
    if (!selectedId) return
    setVerifying(true)
    try {
      const r = await api.provenance.verifyDeck(selectedId, { mode: 'auto' })
      toast(
        `已核对 ${r.checked} 张${r.skipped ? `（跳过 ${r.skipped} 张普通卡抽样）` : ''}：` +
          `有出处 ${r.byVerdict.supported || 0}、部分 ${r.byVerdict.partial || 0}、无出处 ${r.byVerdict.unsupported || 0}` +
          '（本地原文匹配）'
      )
      setVerdicts(await api.provenance.deckVerdicts(selectedId))
    } finally {
      setVerifying(false)
    }
  }

  useEffect(() => {
    loadCards()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, cardQ])

  const filteredDecks = useMemo(() => {
    const kw = q.trim().toLowerCase()
    if (!kw) return decks
    return decks.filter((d) => d.name.toLowerCase().includes(kw))
  }, [decks, q])

  const openNewCard = () => {
    setForm({ name: '', front: '', back: '', example: '', tags: '' })
    setModal({ type: 'newCard' })
  }

  const submitDeck = async () => {
    if (!form.name.trim()) return
    setBusy(true)
    try {
      if (modal?.type === 'newDeck') {
        const d = await api.decks.create(form.name)
        await onRefresh()
        setSelectedId(d.id)
        toast('牌组已创建')
      } else if (modal?.type === 'renameDeck') {
        await api.decks.rename(modal.deck.id, form.name)
        await onRefresh()
        toast('牌组已重命名')
      }
      setModal(null)
    } catch (e: any) {
      toast(e?.message || '操作失败', 'error')
    } finally {
      setBusy(false)
    }
  }

  const doDeleteDeck = async (deck: Deck) => {
    await api.decks.remove(deck.id)
    setModal(null)
    await onRefresh()
    toast('牌组已删除')
  }

  const doDeleteCard = async (card: Card) => {
    await api.cards.remove(card.id)
    setModal(null)
    await Promise.all([loadCards(), onRefresh()])
    toast('卡片已删除')
  }

  const exportApkg = async (deck: Deck) => {
    const r = await api.apkg.exportDeck(deck.id)
    if (r) toast(`已导出 ${r.count} 张卡片${r.media ? `、${r.media} 张图片` : ''}`)
  }

  const importApkg = async () => {
    try {
      const r = await api.apkg.importFile()
      if (r) {
        await onRefresh()
        toast(`已导入 ${r.added} 张卡片到「${r.deckName}」`)
      }
    } catch (e: any) {
      toast(e?.message || '导入失败', 'error')
    }
  }

  return (
    <>
      <Panel
        title="我的牌组"
        actions={
          <>
            <Btn onClick={importApkg}>
              <Upload size={14} strokeWidth={1.5} />
              导入 apkg
            </Btn>
            <Btn
              variant="primary"
              onClick={() => {
                setForm({ name: '', front: '', back: '', example: '', tags: '' })
                setModal({ type: 'newDeck' })
              }}
            >
              <Plus size={14} strokeWidth={1.5} />
              新建牌组
            </Btn>
          </>
        }
      >
        <SearchBox value={q} onChange={setQ} placeholder="搜索牌组…" />
        {filteredDecks.length === 0 ? (
          <Empty text="没有匹配的牌组" hint="新建一个牌组开始制卡" />
        ) : (
          <div className="deck-grid">
            {filteredDecks.map((d) => (
              <button
                key={d.id}
                className={`deck-card ${selectedId === d.id ? 'selected' : ''}`}
                onClick={() => setSelectedId(d.id)}
                onDoubleClick={() => onStartReview(d.id)}
                title="单击查看卡片，双击开始复习"
              >
                <div className="deck-cover">
                  <span className="deck-cover-letter">{d.name.slice(0, 1)}</span>
                  {(d.due_count ?? 0) > 0 && <span className="deck-badge">{d.due_count}</span>}
                </div>
                <div className="deck-info">
                  <div className="deck-name">{d.name}</div>
                  <div className="deck-meta">
                    {d.card_count ?? 0} 张卡片 · 到期 {d.due_count ?? 0}
                  </div>
                </div>
              </button>
            ))}
          </div>
        )}
      </Panel>

      {selected && (
        <Panel
          title={
            cardQ.trim()
              ? `${selected.name} · 筛选 ${cards.length} / 共 ${selected.card_count ?? 0} 张卡片`
              : `${selected.name} · ${selected.card_count ?? 0} 张卡片`
          }
          actions={
            <>
              <Btn onClick={() => onStartReview(selected.id)}>
                <Play size={14} strokeWidth={1.5} />
                复习
              </Btn>
              <Btn onClick={runVerify} disabled={verifying}>
                <ShieldCheck size={14} strokeWidth={1.5} />
                {verifying ? '核对中…' : '核对出处'}
              </Btn>
              <Btn onClick={exportMedpack} disabled={mpBusy}>
                <Share2 size={14} strokeWidth={1.5} />
                导出共享包
              </Btn>
              <Btn onClick={pickMedpack} disabled={mpBusy}>
                <PackageOpen size={14} strokeWidth={1.5} />
                导入共享包
              </Btn>
              <Btn onClick={() => setPrintOpen(true)}>
                <Printer size={14} strokeWidth={1.5} />
                打印复习册
              </Btn>
              <Btn onClick={() => exportApkg(selected)}>
                <Download size={14} strokeWidth={1.5} />
                导出 apkg
              </Btn>
              <Btn
                onClick={() => {
                  setForm({ name: selected.name, front: '', back: '', example: '', tags: '' })
                  setModal({ type: 'renameDeck', deck: selected })
                }}
              >
                <Pencil size={14} strokeWidth={1.5} />
                重命名
              </Btn>
              <Btn variant="danger" onClick={() => setModal({ type: 'deleteDeck', deck: selected })}>
                <Trash2 size={14} strokeWidth={1.5} />
                删除
              </Btn>
              {batchMode ? (
                <>
                  <Btn variant="danger" onClick={removePicked} disabled={!picked.size}>
                    <Trash2 size={14} strokeWidth={1.5} />
                    删除选中{picked.size ? ` (${picked.size})` : ''}
                  </Btn>
                  <Btn
                    onClick={() => {
                      setBatchMode(false)
                      setPicked(new Set())
                    }}
                  >
                    退出批量
                  </Btn>
                </>
              ) : (
                <Btn
                  onClick={() => {
                    setBatchMode(true)
                    setPicked(new Set())
                  }}
                >
                  <ListChecks size={14} strokeWidth={1.5} />
                  批量管理
                </Btn>
              )}
              <Btn variant="primary" onClick={openNewCard}>
                <Plus size={14} strokeWidth={1.5} />
                新建卡片
              </Btn>
            </>
          }
        >
          <SearchBox value={cardQ} onChange={setCardQ} placeholder="搜索卡片（正面 / 背面 / 例句 / 标签）…" />
          {cards.length === 0 ? (
            <Empty
              text="这个牌组还没有卡片"
              hint="可以在「查词」页批量生成，或在 PDF 里选中文字后右键制卡"
              action={<Btn onClick={openNewCard}>手动新建</Btn>}
            />
          ) : (
            <div className="list">
              {cards.map((c) => (
                <div
                  key={c.id}
                  className={`list-row ${batchMode ? 'clickable' : ''} ${picked.has(c.id) ? 'active-row' : ''}`}
                  onClick={
                    batchMode
                      ? () => {
                          setPicked((prev) => {
                            const n = new Set(prev)
                            n.has(c.id) ? n.delete(c.id) : n.add(c.id)
                            return n
                          })
                        }
                      : undefined
                  }
                >
                  {batchMode && (
                    <button
                      className="icon-btn"
                      title={picked.has(c.id) ? '取消选择' : '选择'}
                      onClick={(e) => {
                        e.stopPropagation()
                        setPicked((prev) => {
                          const n = new Set(prev)
                          n.has(c.id) ? n.delete(c.id) : n.add(c.id)
                          return n
                        })
                      }}
                    >
                      {picked.has(c.id) ? <CheckSquare size={15} strokeWidth={1.7} /> : <Square size={15} strokeWidth={1.3} />}
                    </button>
                  )}
                  <div className="thumb">
                    <BookOpen size={18} strokeWidth={1.5} />
                  </div>
                  <div className="list-main">
                    {/* 牌组列表只给一眼预览，不带标记痕迹；高亮/标红只在看一遍/背一遍/考一遍里显示 */}
                    <div className="list-title">{c.front}</div>
                    <div className="list-sub">{c.back || c.example || '（无背面）'}</div>
                  </div>
                  <div className="list-actions">
                    {/* 有原文锚点才显示；没有就由组件自己返回 null */}
                    <SourceJump
                      pdfId={c.source_pdf_id}
                      page={c.source_page}
                      title={c.source_title}
                      query={c.front}
                      quote={quoteOf(c)}
                    />
                    {verdicts[c.id] && (
                      <button
                        className={`verdict-badge ${verdicts[c.id].verdict}`}
                        title="点击看出处核对结果"
                        onClick={() => setVerdict(verdicts[c.id])}
                      >
                        {verdicts[c.id].verdict === 'supported'
                          ? '有出处'
                          : verdicts[c.id].verdict === 'partial'
                            ? '部分'
                            : verdicts[c.id].verdict === 'unsupported'
                              ? '无出处'
                              : '未绑定'}
                      </button>
                    )}
                    {c.tags
                      ? c.tags
                          .split(/[,\s]+/)
                          .filter(Boolean)
                          .slice(0, 2)
                          .map((t) => (
                            <span key={t} className="tag">
                              {t}
                            </span>
                          ))
                      : null}
                    {c.state !== 'new' && (
                      <span className="word-num" style={{ marginRight: 8 }}>
                        到期 {new Date(c.due_at).toLocaleDateString('zh-CN')}
                      </span>
                    )}
                    <button
                      className="icon-btn"
                      title="出选择题（干扰项来自库内卡片）"
                      disabled={mcqBusy}
                      onClick={() => makeMcq(c.id)}
                    >
                      <ListChecks size={15} strokeWidth={1.5} />
                    </button>
                    <FavStar active={!!favOf[c.id]} onClick={() => setFavCard(c)} />
                    <button
                      className="icon-btn"
                      title="编辑"
                      onClick={() => {
                        setForm({
                          name: '',
                          front: c.front,
                          back: c.back,
                          example: c.example,
                          tags: c.tags
                        })
                        setModal({ type: 'editCard', card: c })
                      }}
                    >
                      <Pencil size={15} strokeWidth={1.5} />
                    </button>
                    <button
                      className="icon-btn"
                      title="删除"
                      onClick={() => setModal({ type: 'deleteCard', card: c })}
                    >
                      <Trash2 size={15} strokeWidth={1.5} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
          {cards.length >= 800 && (
            <div className="list-trunc-note">
              已列出前 800 张（共 {selected.card_count ?? 0} 张）。用上方搜索框按正面 / 背面 / 例句 / 标签定位其余卡片。
            </div>
          )}
        </Panel>
      )}

      {(modal?.type === 'newDeck' || modal?.type === 'renameDeck') && (
        <Modal
          title={modal.type === 'newDeck' ? '新建牌组' : '重命名牌组'}
          onClose={() => setModal(null)}
          footer={
            <>
              <Btn onClick={() => setModal(null)}>取消</Btn>
              <Btn variant="primary" onClick={submitDeck} disabled={busy || !form.name.trim()}>
                确定
              </Btn>
            </>
          }
        >
          <div className="form-row">
            <label className="form-label">牌组名称</label>
            <input
              className="field"
              autoFocus
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              placeholder="例如：雅思核心词"
            />
          </div>
        </Modal>
      )}

      {(modal?.type === 'newCard' || modal?.type === 'editCard') && selectedId && (
        <CardEditor
          deckId={selectedId}
          initial={modal.type === 'editCard' ? modal.card : null}
          onClose={() => setModal(null)}
          onSaved={async () => {
            await loadCards()
            await onRefresh()
          }}
          toast={toast}
        />
      )}

      {mpPreview && (
        <Modal
          title={`导入预览 · ${mpPreview.manifest.name}`}
          onClose={() => setMpPreview(null)}
          width={680}
          footer={
            <>
              <Btn onClick={() => setMpPreview(null)}>取消</Btn>
              <Btn variant="primary" onClick={doImportMedpack} disabled={mpBusy || !mpPreview.valid}>
                导入到「{selected?.name}」
              </Btn>
            </>
          }
        >
          {!mpPreview.valid && (
            <div className="llm-test bad">
              这个包校验未通过，已拒绝导入：
              <div style={{ marginTop: 4 }}>{mpPreview.problems.join('；')}</div>
            </div>
          )}
          <div className="form-row">
            <label className="form-label">概况</label>
            <div style={{ fontSize: 13, lineHeight: 1.8 }}>
              作者：<b>{mpPreview.manifest.author || '（未署名）'}</b> · 共 {mpPreview.cards} 张卡
              {mpPreview.withMedia ? ` · 含图 ${mpPreview.withMedia} 张` : ''}
              {mpPreview.entities ? ` · 术语实体 ${mpPreview.entities} 个` : ''}
              <br />
              有出处但接收方没有原文的卡：{mpPreview.withSourceButNoPdf} 张
              （导入后来源会标「未绑定原文」，之后拿到那本书可以批量补绑）
              <br />
              与本地重复（内容一致，会跳过）：{mpPreview.duplicateInLibrary} 张
              {mpPreview.internalConflicts ? ` · 包内疑似冲突 ${mpPreview.internalConflicts} 处` : ''}
            </div>
          </div>
          <div className="form-row">
            <label className="form-label">章节（不选=整包导入；选了就只导这些章）</label>
            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
              {mpPreview.chapters.map((c: any) => (
                <button
                  key={c.chapter}
                  className={`chip ${mpPicked.has(c.chapter) ? 'active' : ''}`}
                  onClick={() => {
                    const n = new Set(mpPicked)
                    n.has(c.chapter) ? n.delete(c.chapter) : n.add(c.chapter)
                    setMpPicked(n)
                  }}
                >
                  {mpPicked.has(c.chapter) ? '✓ ' : ''}
                  {c.chapter} · {c.count}
                </button>
              ))}
            </div>
          </div>
          <div className="form-hint">
            导入采用合并方式，不覆盖已有卡片：内容完全一致的卡会跳过并计数；相近但不相同的两份都会保留。
            包内不含原文文件，只带短引文与页码。
          </div>
        </Modal>
      )}

      {printOpen && selected && (
        <PrintSheetDialog deckId={selected.id} deckName={selected.name} onClose={() => setPrintOpen(false)} toast={toast} />
      )}

      {favCard && (
        <FavPicker
          cardId={favCard.id}
          cardFront={favCard.front}
          onClose={() => setFavCard(null)}
          toast={toast}
          onChanged={reloadFavMarks}
        />
      )}

      {verdict && (
        <Modal title="出处核对结果" onClose={() => setVerdict(null)} width={640}>
          <div className="form-row">
            <label className="form-label">判定</label>
            <div className="row" style={{ gap: 8 }}>
              <span className={`verdict-badge ${verdict.verdict}`}>
                {verdict.verdict === 'supported'
                  ? '有出处'
                  : verdict.verdict === 'partial'
                    ? '部分有出处'
                    : verdict.verdict === 'unsupported'
                      ? '无出处'
                      : '未绑定原文'}
              </span>
              <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                {verdict.method === 'ai' ? '模型核对（引文已回原文校验）' : '本地原文匹配'} ·{' '}
                {new Date(verdict.checkedAt).toLocaleString('zh-CN')}
              </span>
            </div>
          </div>
          <div className="form-row">
            <label className="form-label">理由</label>
            <div style={{ fontSize: 13, lineHeight: 1.7 }}>{verdict.reason}</div>
          </div>
          {verdict.evidence?.length > 0 && (
            <div className="form-row">
              <label className="form-label">证据（在原文中的对应句）</label>
              <div className="list">
                {verdict.evidence.map((e: any, i: number) => (
                  <div key={i} className="evidence-row">
                    <span className="tag">第 {e.page} 页</span>
                    {e.verified === false && <span className="tag">引用无法逐字定位</span>}
                    <span className="evidence-text">{e.quoted}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </Modal>
      )}

      {mcq && (
        <Modal
          title={`出选择题 · 由 #${mcq.cardId} 派生`}
          onClose={() => setMcq(null)}
          width={680}
          footer={
            <>
              <Btn onClick={() => setMcq(null)}>关闭</Btn>
              <Btn onClick={() => makeMcq(mcq.cardId)} disabled={mcqBusy}>
                换一题
              </Btn>
              <Btn
                variant="primary"
                onClick={async () => {
                  const r = await api.distractors.save(mcq.cardId)
                  if (r.ok) {
                    toast('已放进「校验」箱，过审后再入库')
                    setMcq(null)
                    await onRefresh()
                  } else {
                    toast(r.error || '保存失败', 'error')
                  }
                }}
              >
                存进校验箱
              </Btn>
            </>
          }
        >
          <div className="form-row">
            <label className="form-label">题干</label>
            <div style={{ fontSize: 14, lineHeight: 1.7 }}>{mcq.question}</div>
          </div>
          <div className="form-row">
            <label className="form-label">
              选项（正确项在后面标注；每条干扰项都标了来源）
            </label>
            <div className="mcq-preview">
              {mcq.options.map((o: any, i: number) => (
                <div key={i} className={`mcq-opt ${o.correct ? 'right' : ''}`}>
                  <span className="mcq-key">{String.fromCharCode(65 + i)}</span>
                  <div className="mcq-body">
                    <div>{o.text}</div>
                    <div className="mcq-meta">
                      {o.correct ? (
                        <span className="tag primary">正确</span>
                      ) : (
                        <>
                          <span className="tag">{o.kind}</span>
                          {o.sourceCardId && <span className="tag">来源 #{o.sourceCardId}</span>}
                          <span className="mcq-why">{o.why}</span>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
          <div className="form-row">
            <label className="form-label">解析（入库后会显示在卡里）</label>
            <pre className="mcq-explain">{mcq.explain}</pre>
          </div>
          {mcq.usedSelfTransform && (
            <div className="form-hint">
              部分干扰项由本卡要素按规则变换得到（数量级 / 途径 / 分级 / 时限），不是新编的药名或数值；
              库内有同类卡时优先取库内内容（本次用了 {mcq.librarySourceIds.length} 张库内卡）。
            </div>
          )}
        </Modal>
      )}

      {modal?.type === 'deleteDeck' && (
        <Modal
          title="删除牌组"
          onClose={() => setModal(null)}
          footer={
            <>
              <Btn onClick={() => setModal(null)}>取消</Btn>
              <Btn variant="danger" onClick={() => doDeleteDeck(modal.deck)}>
                删除
              </Btn>
            </>
          }
        >
          <div style={{ fontSize: 13, lineHeight: 1.8 }}>
            将删除「{modal.deck.name}」及其中的 {modal.deck.card_count ?? 0} 张卡片，此操作不可撤销。
          </div>
        </Modal>
      )}

      {modal?.type === 'deleteCard' && (
        <Modal
          title="删除卡片"
          onClose={() => setModal(null)}
          footer={
            <>
              <Btn onClick={() => setModal(null)}>取消</Btn>
              <Btn variant="danger" onClick={() => doDeleteCard(modal.card)}>
                删除
              </Btn>
            </>
          }
        >
          <div style={{ fontSize: 13, lineHeight: 1.8 }}>
            确定删除「{modal.card.front}」这张卡片？
          </div>
        </Modal>
      )}
    </>
  )
}
