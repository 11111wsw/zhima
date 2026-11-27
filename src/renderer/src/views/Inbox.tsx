import { useCallback, useEffect, useState } from 'react'
import { CheckSquare, ListChecks, RefreshCw, RotateCcw, Sparkles, Square, Trash2, Zap } from 'lucide-react'
import type { InboxItem } from '../../../shared/types'
import { Btn, Empty, Modal, Panel } from '../components/ui'

interface Props {
  onOpenTriage: () => void
  toast: (text: string, type?: 'info' | 'error') => void
  onRefresh: () => Promise<void>
}

interface AiReviewItem {
  id: number
  action: 'keep' | 'fix' | 'drop'
  front: string
  back: string
  reason: string
  origin: { front: string; back: string }
  changed: boolean
}

export default function Inbox({ onOpenTriage, toast, onRefresh }: Props) {
  const api = window.api
  const [items, setItems] = useState<InboxItem[]>([])
  const [counts, setCounts] = useState({ pending: 0, triaged: 0, trashed: 0 })
  const [status, setStatus] = useState<'pending' | 'triaged' | 'trashed'>('pending')
  const [loading, setLoading] = useState(false)
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [deckPick, setDeckPick] = useState<any[] | null>(null)
  const [deckId, setDeckId] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  /** 牌组下拉里的「＋ 新建牌组…」：内联输入是否展开、名称、提交中 */
  const [newDeckOpen, setNewDeckOpen] = useState(false)
  const [newDeckName, setNewDeckName] = useState('')
  const [newDeckBusy, setNewDeckBusy] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [res, c] = await Promise.all([api.inbox.list({ status, limit: 500 }), api.inbox.counts()])
      setItems(res.items)
      setCounts(c)
      setSelected(new Set())
    } finally {
      setLoading(false)
    }
  }, [api, status])

  useEffect(() => {
    load()
  }, [load])

  const allSelected = items.length > 0 && selected.size === items.length
  const toggleAll = () => {
    setSelected(allSelected ? new Set() : new Set(items.map((i) => i.id)))
  }
  const toggle = (id: number) => {
    const n = new Set(selected)
    n.has(id) ? n.delete(id) : n.add(id)
    setSelected(n)
  }

  /** 批量校验：选中 → 选牌组 → 全部入库 */
  const openBatchAccept = async () => {
    if (!selected.size) {
      toast('先勾选要校验的卡片', 'error')
      return
    }
    const decks = await api.decks.list()
    setDeckPick(decks)
    setDeckId(decks[0]?.id ?? null)
    setNewDeckOpen(false)
    setNewDeckName('')
  }

  const doBatchAccept = async () => {
    if (!deckId || !selected.size) return
    setBusy(true)
    try {
      const r = await api.inbox.accept({ ids: [...selected], deckId })
      toast(`已入库 ${r.created} 张到所选牌组`)
      setDeckPick(null)
      await load()
      await onRefresh()
    } catch (e: any) {
      toast(e?.message || '批量校验失败', 'error')
    } finally {
      setBusy(false)
    }
  }

  const doBatchTrash = async () => {
    if (!selected.size) {
      toast('先勾选要删除的卡片', 'error')
      return
    }
    setBusy(true)
    try {
      const r = await api.inbox.trash([...selected])
      toast(`已移入待删区 ${r.trashed} 张（7 天内可恢复）`)
      await load()
      await onRefresh()
    } finally {
      setBusy(false)
    }
  }

  /** 待删区：批量恢复（不弹确认，恢复本身可逆） */
  const doBatchRestore = async () => {
    if (!selected.size) {
      toast('先勾选要恢复的卡片', 'error')
      return
    }
    setBusy(true)
    try {
      const r = await api.inbox.restore([...selected])
      toast(`已恢复 ${r.restored} 张到待处理`)
      setSelected(new Set())
      await load()
      await onRefresh()
    } catch (e: any) {
      toast(e?.message || '批量恢复失败', 'error')
    } finally {
      setBusy(false)
    }
  }

  /** 待删区：彻底删除（不可恢复，必须先确认） */
  const doBatchPurge = async () => {
    if (!selected.size) {
      toast('先勾选要彻底删除的卡片', 'error')
      return
    }
    const n = selected.size
    if (!window.confirm(`彻底删除后无法恢复，确定删除 ${n} 条？`)) return
    setBusy(true)
    try {
      const r = await api.inbox.purge([...selected])
      toast(`已彻底删除 ${r.purged} 条`)
      setSelected(new Set())
      await load()
      await onRefresh()
    } catch (e: any) {
      toast(e?.message || '彻底删除失败', 'error')
    } finally {
      setBusy(false)
    }
  }

  /** 新建牌组：建完加进本地列表并选中，父组件的牌组列表也一起刷新 */
  const createDeck = async () => {
    const name = newDeckName.trim()
    if (!name || newDeckBusy) return
    setNewDeckBusy(true)
    try {
      const d = await api.decks.create(name)
      setDeckPick((prev) => (prev ? [...prev, d] : [d]))
      setDeckId(d.id)
      setNewDeckOpen(false)
      setNewDeckName('')
      toast(`已新建牌组：${d.name}`)
      await onRefresh()
    } catch (e: any) {
      toast(e?.message || '新建牌组失败', 'error')
    } finally {
      setNewDeckBusy(false)
    }
  }

  /* ---------------- AI 校验 ---------------- */
  const [aiOpen, setAiOpen] = useState(false)
  const [aiBusy, setAiBusy] = useState(false)
  const [aiApplying, setAiApplying] = useState(false)
  const [aiItems, setAiItems] = useState<AiReviewItem[]>([])
  const [aiDecks, setAiDecks] = useState<any[]>([])
  const [aiDeckId, setAiDeckId] = useState<number | null>(null)
  // AI 校验弹窗里也能就地建卡组
  const [aiNewDeck, setAiNewDeck] = useState(false)
  const [aiNewName, setAiNewName] = useState('')

  /** AI 校验弹窗里新建卡组：建完直接选中 */
  const createAiDeck = async () => {
    const name = aiNewName.trim()
    if (!name) return
    try {
      const d = await api.decks.create(name)
      const list = await api.decks.list()
      setAiDecks(list)
      setAiDeckId(d.id)
      setAiNewDeck(false)
      setAiNewName('')
      toast(`已新建卡组「${name}」`)
    } catch (e: any) {
      toast(e?.message || '新建卡组失败', 'error')
    }
  }
  const [aiNote, setAiNote] = useState('')
  const [aiProgress, setAiProgress] = useState<{ done: number; total: number } | null>(null)

  const runAiReview = async () => {
    // 必须先勾选：校验哪些由用户决定，不再偷偷取前 10 条
    const pool = [...selected]
    if (!pool.length) {
      toast('先勾选要校验的卡片（可点「全选」）', 'error')
      return
    }
    setAiBusy(true)
    setAiProgress({ done: 0, total: pool.length })
    setAiNote(`AI 正在逐张读，共 ${pool.length} 张…`)
    setAiItems([])
    const off = api.inbox.onAiReviewProgress?.((p) => {
      setAiProgress(p)
      setAiNote(`已校验 ${p.done} / ${p.total} 张…`)
    })
    try {
      const r = await api.inbox.aiReview(pool)
      if (!r.ok) {
        setAiNote(r.error || 'AI 校验失败')
        toast(r.error || 'AI 校验失败', 'error')
        return
      }
      if (!r.items.length) {
        setAiNote('没有可校验的条目')
        return
      }
      const decks = await api.decks.list()
      setAiDecks(decks)
      setAiDeckId(decks[0]?.id ?? null)
      setAiItems(r.items)
      setAiNote(
        `AI 判了 ${r.items.length} 张${r.error ? `（${r.error}）` : ''}：可按建议直接入库，也可以逐条改。`
      )
      setAiOpen(true)
    } catch (e: any) {
      setAiNote(e?.message || 'AI 校验失败')
      toast(e?.message || 'AI 校验失败', 'error')
    } finally {
      off?.()
      setAiProgress(null)
      setAiBusy(false)
    }
  }

  const setAiAction = (id: number, action: AiReviewItem['action']) => {
    setAiItems((prev) => prev.map((it) => (it.id === id ? { ...it, action } : it)))
  }
  const setAiField = (id: number, key: 'front' | 'back', value: string) => {
    setAiItems((prev) => prev.map((it) => (it.id === id ? { ...it, [key]: value } : it)))
  }

  const applyAi = async () => {
    if (!aiDeckId || !aiItems.length) return
    setAiApplying(true)
    try {
      const r = await api.inbox.aiApply({
        items: aiItems.map((it) => ({
          id: it.id,
          action: it.action,
          front: it.front,
          back: it.back,
          reason: it.reason
        })),
        deckId: aiDeckId
      })
      if (!r.ok) {
        toast(r.error || '应用失败', 'error')
        return
      }
      const drop = aiItems.filter((i) => i.action === 'drop').length
      toast(`AI 校验完成：入库 ${r.accepted ?? 0} 张，弃掉 ${drop} 张`)
      setAiOpen(false)
      setAiItems([])
      await load()
      await onRefresh()
    } catch (e: any) {
      toast(e?.message || '应用失败', 'error')
    } finally {
      setAiApplying(false)
    }
  }

  return (
    <>
      <Panel
        title="校验箱"
        actions={
          <>
            <Btn onClick={() => api.quick.show()}>
              <Zap size={14} strokeWidth={1.5} />
              快速收集 (Ctrl+Alt+M)
            </Btn>
            <Btn onClick={load}>
              <RefreshCw size={14} strokeWidth={1.5} />
              刷新
            </Btn>
            <Btn variant="primary" onClick={onOpenTriage} disabled={counts.pending === 0}>
              <ListChecks size={14} strokeWidth={1.5} />
              开始过审
            </Btn>
          </>
        }
      >
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <button className={`chip ${status === 'pending' ? 'active' : ''}`} onClick={() => setStatus('pending')}>
            待处理 {counts.pending}
          </button>
          <button className={`chip ${status === 'triaged' ? 'active' : ''}`} onClick={() => setStatus('triaged')}>
            已入库 {counts.triaged}
          </button>
          <button className={`chip ${status === 'trashed' ? 'active' : ''}`} onClick={() => setStatus('trashed')}>
            待删区 {counts.trashed}
          </button>
          <div className="spacer" />
          <button className="chip" onClick={toggleAll}>
            {allSelected ? <CheckSquare size={12} strokeWidth={1.8} /> : <Square size={12} strokeWidth={1.8} />}
            {allSelected ? '取消全选' : '全选'}
          </button>
          {status === 'pending' && (
            <>
              <Btn
                onClick={runAiReview}
                disabled={aiBusy || selected.size === 0}
                title={
                  selected.size
                    ? `让模型逐张判断这 ${selected.size} 张：保留 / 改写 / 弃掉`
                    : '先勾选要校验的卡片（可点「全选」）'
                }
              >
                <Sparkles size={13} strokeWidth={1.6} />
                {aiBusy
                  ? aiProgress
                    ? `AI 校验中 ${aiProgress.done}/${aiProgress.total}`
                    : 'AI 校验中…'
                  : `AI 校验${selected.size ? ` (${selected.size})` : ''}`}
              </Btn>
              
            </>
          )}
          {status === 'trashed' ? (
            <>
              <Btn onClick={doBatchRestore} disabled={!selected.size || busy}>
                <RotateCcw size={13} strokeWidth={1.5} />
                批量恢复{selected.size ? ` (${selected.size})` : ''}
              </Btn>
              <Btn variant="danger" onClick={doBatchPurge} disabled={!selected.size || busy}>
                <Trash2 size={13} strokeWidth={1.5} />
                彻底删除{selected.size ? ` (${selected.size})` : ''}
              </Btn>
            </>
          ) : (
            <Btn variant="danger" onClick={doBatchTrash} disabled={!selected.size || busy}>
              <Trash2 size={13} strokeWidth={1.5} />
              批量删除{selected.size ? ` (${selected.size})` : ''}
            </Btn>
          )}
        </div>

        {items.length === 0 ? (
          <Empty
            text={loading ? '加载中…' : '校验箱是空的'}
            hint="按 Ctrl+Alt+M 唤出浮窗，粘贴原文即可保存"
            action={<Btn onClick={() => api.quick.show()}>打开快速收集</Btn>}
          />
        ) : (
          <div className="list">
            {items.map((it) => (
              <div key={it.id} className={`list-row ${selected.has(it.id) ? 'active-row' : ''}`}>
                <button
                  className="icon-btn"
                  title="勾选"
                  onClick={() => toggle(it.id)}
                  style={{ marginRight: 8 }}
                >
                  {selected.has(it.id) ? <CheckSquare size={16} strokeWidth={1.8} /> : <Square size={16} strokeWidth={1.5} />}
                </button>
                <div className="list-main">
                  <div className="list-title">{it.fields.front || it.raw_text.slice(0, 40)}</div>
                  <div className="list-sub">
                    {it.fields.back ? it.fields.back.slice(0, 60) : '（无背面）'}
                  </div>
                </div>
                <div className="list-actions">
                  {status === 'trashed' ? (
                    <Btn
                      onClick={async () => {
                        await api.inbox.restore([it.id])
                        await load()
                        await onRefresh()
                        toast('已恢复到待处理')
                      }}
                    >
                      恢复
                    </Btn>
                  ) : (
                    <Btn
                      variant="ghost"
                      onClick={async () => {
                        await api.inbox.trash([it.id])
                        await load()
                        await onRefresh()
                        toast('已移入待删区（7 天内可恢复）')
                      }}
                    >
                      删除
                    </Btn>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </Panel>

      {deckPick && (
        <Modal
          title={`批量校验 ${selected.size} 张`}
          onClose={() => {
            setDeckPick(null)
            setNewDeckOpen(false)
            setNewDeckName('')
          }}
          footer={
            <>
              <Btn
                onClick={() => {
                  setDeckPick(null)
                  setNewDeckOpen(false)
                  setNewDeckName('')
                }}
              >
                取消
              </Btn>
              <Btn variant="primary" onClick={doBatchAccept} disabled={busy || !deckId}>
                {busy ? '入库中…' : '确认入库'}
              </Btn>
            </>
          }
        >
          <div className="form-row">
            <label className="form-label">入库到哪个牌组</label>
            <select
              className="field"
              value={deckId ?? ''}
              onChange={(e) => {
                const v = e.target.value
                // 选「新建」时不改当前牌组，只展开内联输入
                if (v === '__new__') {
                  setNewDeckName('')
                  setNewDeckOpen(true)
                  return
                }
                setDeckId(Number(v))
                setNewDeckOpen(false)
              }}
            >
              {deckPick.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}（现有 {d.card_count} 张）
                </option>
              ))}
              <option value="__new__">＋ 新建牌组…</option>
            </select>
          </div>
          {newDeckOpen && (
            <div className="row" style={{ gap: 6, marginTop: 8 }}>
              <input
                className="field"
                style={{ height: 28 }}
                autoFocus
                placeholder="新牌组名称…"
                value={newDeckName}
                onChange={(e) => setNewDeckName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') createDeck()
                  if (e.key === 'Escape') {
                    setNewDeckOpen(false)
                    setNewDeckName('')
                  }
                }}
              />
              <Btn variant="primary" onClick={createDeck} disabled={newDeckBusy || !newDeckName.trim()}>
                {newDeckBusy ? '创建中…' : '确定'}
              </Btn>
              <Btn
                variant="ghost"
                onClick={() => {
                  setNewDeckOpen(false)
                  setNewDeckName('')
                }}
              >
                取消
              </Btn>
            </div>
          )}
          <div className="form-hint">
            已勾选 {selected.size} 张；入库后会从校验箱移到「已入库」。
          </div>
        </Modal>
      )}
      {aiOpen && (
        <Modal
          title={`AI 校验 · ${aiItems.length} 张`}
          onClose={() => {
            if (aiApplying) return
            setAiOpen(false)
          }}
          footer={
            <>
              <Btn onClick={() => setAiOpen(false)} disabled={aiApplying}>
                取消
              </Btn>
              <Btn variant="primary" onClick={applyAi} disabled={aiApplying || !aiDeckId}>
                {aiApplying ? '应用中…' : `按建议处理（${aiItems.filter((i) => i.action !== 'drop').length} 入库 / ${aiItems.filter((i) => i.action === 'drop').length} 弃掉）`}
              </Btn>
            </>
          }
        >
          <div className="form-row">
            <label className="form-label">入库到哪个牌组</label>
            <select
              className="field"
              value={aiNewDeck ? '__new__' : aiDeckId ?? ''}
              onChange={(e) => {
                if (e.target.value === '__new__') {
                  setAiNewDeck(true)
                  return
                }
                setAiDeckId(Number(e.target.value))
              }}
            >
              {aiDecks.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}（现有 {d.card_count} 张）
                </option>
              ))}
              <option value="__new__">＋ 新建卡组…</option>
            </select>
            {aiNewDeck && (
              <div className="row" style={{ gap: 6, marginTop: 6 }}>
                <input
                  className="field"
                  placeholder="新卡组名"
                  autoFocus
                  value={aiNewName}
                  onChange={(e) => setAiNewName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') createAiDeck()
                    if (e.key === 'Escape') {
                      setAiNewDeck(false)
                      setAiNewName('')
                    }
                  }}
                />
                <Btn onClick={createAiDeck}>建</Btn>
              </div>
            )}
          </div>
          <div className="form-hint" style={{ marginBottom: 8 }}>
            {aiNote}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 420, overflow: 'auto' }}>
            {aiItems.map((it) => (
              <div key={it.id} className="ai-review-row">
                <div className="row" style={{ gap: 6, marginBottom: 4 }}>
                  <span
                    className={`chip ${it.action === 'keep' ? 'active c-keep' : ''}`}
                    onClick={() => setAiAction(it.id, 'keep')}
                  >
                    保留
                  </span>
                  <span
                    className={`chip ${it.action === 'fix' ? 'active c-fix' : ''}`}
                    onClick={() => setAiAction(it.id, 'fix')}
                  >
                    改写
                  </span>
                  <span
                    className={`chip ${it.action === 'drop' ? 'active c-drop' : ''}`}
                    onClick={() => setAiAction(it.id, 'drop')}
                  >
                    弃掉
                  </span>
                  {it.reason ? <span className="muted" style={{ fontSize: 11.5 }}>{it.reason}</span> : null}
                </div>
                {it.action === 'fix' ? (
                  <>
                    <input
                      className="field"
                      style={{ height: 30, marginBottom: 4 }}
                      value={it.front}
                      onChange={(e) => setAiField(it.id, 'front', e.target.value)}
                    />
                    <textarea
                      className="field"
                      style={{ minHeight: 54, resize: 'vertical' }}
                      value={it.back}
                      onChange={(e) => setAiField(it.id, 'back', e.target.value)}
                    />
                  </>
                ) : (
                  <>
                    <div className="list-title">{it.front}</div>
                    <div className="list-sub">{it.back.slice(0, 120)}</div>
                  </>
                )}
              </div>
            ))}
          </div>
        </Modal>
      )}
    </>
  )
}
