import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, Check, CornerUpLeft, Edit3, FileText, Image as ImageIcon, Plus, SkipForward, Trash2 } from 'lucide-react'
import type { Deck, InboxItem } from '../../../shared/types'
import { Btn, Empty, Modal } from '../components/ui'
import { matchAccel, resolveShortcuts, type ShortcutKey } from '../shortcuts'

interface Props {
  decks: Deck[]
  onExit: () => void
  toast: (text: string, type?: 'info' | 'error') => void
  onRefresh: () => Promise<void>
}

const ROW_H = 30

export default function Triage({ decks, onExit, toast, onRefresh }: Props) {
  const api = window.api
  const [items, setItems] = useState<InboxItem[]>([])
  const [cursor, setCursor] = useState(0)
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [anchor, setAnchor] = useState<number | null>(null)
  const [flipped, setFlipped] = useState(false)
  const [deckId, setDeckId] = useState<number | null>(decks[0]?.id ?? null)
  const [tagInput, setTagInput] = useState('')
  const [editing, setEditing] = useState<InboxItem | null>(null)
  const [editFields, setEditFields] = useState({ front: '', back: '' })
  const [sourcePulse, setSourcePulse] = useState(0)
  const [loading, setLoading] = useState(true)
  const [showKeys, setShowKeys] = useState(false)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewH, setViewH] = useState(360)
  /** 「新建卡组」的内联输入：展开位置（顶栏 / 牌组下拉）、名称、提交中 */
  const [newDeckOpen, setNewDeckOpen] = useState(false)
  const [newDeckAt, setNewDeckAt] = useState<'bar' | 'deck' | null>(null)
  const [newDeckName, setNewDeckName] = useState('')
  const [newDeckBusy, setNewDeckBusy] = useState(false)
  const queueRef = useRef<HTMLDivElement | null>(null)
  const busyRef = useRef(false)

  const load = useCallback(async () => {
    setLoading(true)
    const res = await api.inbox.list({ status: 'pending', limit: 500 })
    setItems(res.items)
    setCursor((c) => Math.min(c, Math.max(0, res.items.length - 1)))
    setSelected((prev) => {
      const alive = new Set(res.items.map((i) => i.id))
      const next = new Set<number>()
      prev.forEach((id) => alive.has(id) && next.add(id))
      return next
    })
    setLoading(false)
  }, [api])

  useEffect(() => {
    load()
  }, [load])

  useEffect(() => {
    if (!queueRef.current) return
    const el = queueRef.current
    const ro = new ResizeObserver(() => setViewH(el.clientHeight))
    ro.observe(el)
    setViewH(el.clientHeight)
    return () => ro.disconnect()
  }, [])

  const current = items[cursor]

  useEffect(() => {
    setFlipped(false)
  }, [cursor])

  const targets = useMemo(() => {
    if (selected.size > 0) return items.filter((i) => selected.has(i.id))
    return current ? [current] : []
  }, [selected, items, current])

  const act = useCallback(
    async (op: 'keep' | 'trash') => {
      if (busyRef.current) return
      const ids = targets.map((t) => t.id)
      if (!ids.length) return
      if (op === 'keep' && !deckId) {
        toast('先选一个牌组', 'error')
        return
      }
      busyRef.current = true
      try {
        if (op === 'keep') {
          const r = await api.inbox.accept({
            ids,
            deckId: deckId!
          })
          toast(`保留 ${r.created} 张`)
        } else {
          const r = await api.inbox.trash(ids)
          toast(`已移入待删区 ${r.trashed} 张（U 可撤销）`)
        }
        setSelected(new Set())
        await load()
        await onRefresh()
      } catch (e: any) {
        toast(e?.message || '操作失败', 'error')
      } finally {
        busyRef.current = false
      }
    },
    [api, targets, deckId, selected.size, toast, load, onRefresh]
  )

  const undo = useCallback(async () => {
    const r = await api.inbox.undo()
    if (!r.ok) {
      toast(r.message || '没有可撤销的操作', 'error')
      return
    }
    toast(`已撤销上一批（${r.restored} 张）`)
    await load()
    await onRefresh()
  }, [api, toast, load, onRefresh])

  const move = (delta: number) => {
    setCursor((c) => Math.min(items.length - 1, Math.max(0, c + delta)))
  }

  const pick = (idx: number, shift: boolean) => {
    const it = items[idx]
    if (!it) return
    setCursor(idx)
    if (shift && anchor != null) {
      const [a, b] = anchor < idx ? [anchor, idx] : [idx, anchor]
      const range = items.slice(a, b + 1).map((x) => x.id)
      setSelected((prev) => {
        const next = new Set(prev)
        range.forEach((id) => next.add(id))
        return next
      })
    } else {
      setAnchor(idx)
    }
  }

  const toggleSelect = (idx: number) => {
    const it = items[idx]
    if (!it) return
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(it.id)) next.delete(it.id)
      else next.add(it.id)
      return next
    })
    setAnchor(idx)
  }

  const batchTag = async () => {
    const ids = [...selected]
    if (!ids.length || !tagInput.trim()) return
    await api.inbox.bulkTag(ids, tagInput.trim())
    toast(`已给 ${ids.length} 张打标签`)
    setTagInput('')
    await load()
  }

  const saveEdit = async () => {
    if (!editing) return
    await api.inbox.update(editing.id, { fields: editFields })
    setEditing(null)
    toast('已就地保存')
    await load()
  }

  /** 收起并清空新建卡组的内联输入 */
  const closeNewDeck = () => {
    setNewDeckOpen(false)
    setNewDeckAt(null)
    setNewDeckName('')
  }

  /** 顶栏按钮和牌组下拉共用同一套新建交互，只是展开位置不同 */
  const openNewDeck = (at: 'bar' | 'deck') => {
    if (newDeckOpen && newDeckAt === at) {
      closeNewDeck()
      return
    }
    setNewDeckAt(at)
    setNewDeckName('')
    setNewDeckOpen(true)
  }

  /** 新建卡组：建完立刻刷新下拉并选中它，后面的「保留/入库」直接进这个组 */
  const createDeck = async () => {
    const name = newDeckName.trim()
    if (!name || newDeckBusy) return
    setNewDeckBusy(true)
    try {
      const d = await api.decks.create(name)
      setNewDeckName('')
      setNewDeckOpen(false)
      setNewDeckAt(null)
      setDeckId(d.id)
      await onRefresh()
      toast(`已新建牌组：${d.name}`)
    } catch (e: any) {
      toast(e?.message || '新建卡组失败', 'error')
    } finally {
      setNewDeckBusy(false)
    }
  }

  const [sc, setSc] = useState<Record<ShortcutKey, string>>(() => resolveShortcuts())
  useEffect(() => {
    api.settings.get().then((c: any) => setSc(resolveShortcuts(c?.shortcuts))).catch(() => {})
  }, [api])

  const keyRef = useRef<any>({})
  keyRef.current = { act, undo, move, current, flipped, setFlipped, items, sc, edit: () => current && (setEditing(current), setEditFields({ front: current.fields.front || '', back: current.fields.back || '' })) }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (editing) return
      const k = keyRef.current
      const isTyping = (e.target as HTMLElement)?.tagName === 'INPUT' || (e.target as HTMLElement)?.tagName === 'TEXTAREA'
      if (isTyping) return
      if (e.ctrlKey && e.key.toLowerCase() === 'a') {
        e.preventDefault()
        setSelected(new Set(items.map((i) => i.id)))
        return
      }
      const cur = k.sc || {}
      if (matchAccel(e, cur.triageKeep || 'Space')) {
        e.preventDefault()
        k.act('keep')
        return
      }
      if (matchAccel(e, cur.triageTrash || 'X')) {
        k.act('trash')
        return
      }
      if (matchAccel(e, cur.triageEdit || 'E')) {
        k.edit()
        return
      }
      if (matchAccel(e, cur.triageSource || 'S')) {
        setSourcePulse((n) => n + 1)
        return
      }
      if (matchAccel(e, cur.triageLater || 'D')) {
        k.move(1)
        return
      }
      if (matchAccel(e, cur.triageUndo || 'U')) {
        k.undo()
        return
      }
      // 上下移动与翻转固定（不改）
      if (e.key === 'j' || e.key === 'J') {
        k.move(1)
        return
      }
      if (e.key === 'k' || e.key === 'K') {
        k.move(-1)
        return
      }
      if (e.key === 'f' || e.key === 'F') {
        k.setFlipped((v: boolean) => !v)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [editing, items])

  const start = Math.max(0, Math.floor(scrollTop / ROW_H) - 2)
  const end = Math.min(items.length, start + Math.ceil(viewH / ROW_H) + 4)
  const visible = items.slice(start, end)

  if (loading && !items.length) {
    return <Empty text="正在加载草稿…" />
  }

  if (!items.length) {
    return (
      <div className="empty" style={{ padding: '80px 0' }}>
        <Check size={26} strokeWidth={1.5} style={{ color: 'var(--primary)' }} />
        <div style={{ fontSize: 17, color: 'var(--text)' }}>收件箱已清空</div>
        <div style={{ fontSize: 12 }}>按 Ctrl+Alt+M 继续收集</div>
        <Btn variant="primary" onClick={onExit} style={{ marginTop: 8 }}>
          返回
        </Btn>
      </div>
    )
  }

  return (
    <div className="triage">
      <div className="triage-bar">
        <Btn variant="ghost" onClick={onExit}>
          <ArrowLeft size={15} strokeWidth={1.5} />
          退出
        </Btn>
        <span style={{ fontSize: 13 }}>
          第 {cursor + 1} / {items.length} 张
        </span>
        {selected.size > 0 && <span className="tag primary">已选 {selected.size}</span>}
        <Btn variant="ghost" onClick={() => openNewDeck('bar')} title="新建一个卡组，「保留」时可直接归入">
          <Plus size={13} strokeWidth={1.5} />
          新建卡组
        </Btn>
        <div className="spacer" />
        <button className="btn ghost" onClick={() => setShowKeys((v) => !v)} title="快捷键">
          ?
        </button>
        <Btn onClick={undo}>
          <CornerUpLeft size={14} strokeWidth={1.5} />
          撤销
        </Btn>
      </div>

      {showKeys && (
        <div className="keys-pop">
          <b>Space</b> 保留　<b>X</b> 删除　<b>E</b> 编辑　<b>S</b> 看原文　<b>D</b> 稍后　<b>J/K</b> 上下　
          <b>U</b> 撤销　<b>F</b> 翻面　<b>Ctrl+A</b> 全选　<b>Shift+单击</b> 区间选
        </div>
      )}
      {newDeckOpen && newDeckAt === 'bar' && (
        <div className="row" style={{ gap: 6 }}>
          <input
            className="field"
            style={{ height: 28, maxWidth: 220 }}
            autoFocus
            placeholder="新卡组名称…"
            value={newDeckName}
            onChange={(e) => setNewDeckName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') createDeck()
              if (e.key === 'Escape') closeNewDeck()
            }}
          />
          <Btn variant="primary" onClick={createDeck} disabled={newDeckBusy || !newDeckName.trim()}>
            创建
          </Btn>
          <Btn variant="ghost" onClick={closeNewDeck}>
            取消
          </Btn>
        </div>
      )}
      <div className="triage-body">
        <div
          className="triage-queue"
          ref={queueRef}
          onScroll={(e) => setScrollTop((e.target as HTMLDivElement).scrollTop)}
        >
          <div style={{ height: items.length * ROW_H, position: 'relative' }}>
            {visible.map((it, i) => {
              const idx = start + i
              const active = idx === cursor
              const checked = selected.has(it.id)
              return (
                <div
                  key={it.id}
                  className={`queue-row ${active ? 'active' : ''} ${checked ? 'checked' : ''}`}
                  style={{ top: idx * ROW_H, height: ROW_H }}
                  onClick={(e) => {
                    if (e.shiftKey) pick(idx, true)
                    else pick(idx, false)
                  }}
                >
                  <span
                    className="queue-dot"
                    title={checked ? `第 ${idx + 1} 张 · 已多选，点击取消` : `第 ${idx + 1} 张 · 点击多选`}
                    style={{
                      width: 14,
                      height: 14,
                      minWidth: 14,
                      border: 'none',
                      borderRadius: '50%',
                      background: 'transparent',
                      fontSize: 10,
                      lineHeight: 1,
                      cursor: 'pointer',
                      color: checked ? 'var(--accent)' : 'var(--muted)'
                    }}
                    onClick={(e) => {
                      e.stopPropagation()
                      toggleSelect(idx)
                    }}
                  >
                    {checked ? '✓' : '·'}
                  </span>
                  <span className="queue-text">{it.fields.front || it.raw_text.slice(0, 18)}</span>
                </div>
              )
            })}
          </div>
        </div>

        <div className="triage-preview" onClick={() => setFlipped((v) => !v)}>
          {current.media_id ? <MediaPreview id={current.media_id} /> : null}
          <div className="preview-body">
            <div className="preview-text">
              {flipped ? current.fields.back || '（背面为空）' : current.fields.front || current.raw_text.slice(0, 60)}
            </div>
            <div className="preview-hint">{flipped ? '背面 · 点击切回正面' : '正面 · 点击翻面（F）'}</div>
          </div>
        </div>

        <div className={`triage-source ${sourcePulse ? 'pulse' : ''}`} key={sourcePulse}>
          <div className="panel-title" style={{ marginBottom: 8 }}>
            <FileText size={13} strokeWidth={1.5} /> 来源原文
          </div>
          <div className="source-box">
            {current.source_quote ? <Highlighted text={current.source_quote} needle={current.fields.front || ''} /> : '（无来源锚定）'}
          </div>
          <div className="mono" style={{ marginTop: 8 }}>
            {current.source_pdf_id ? `PDF #${current.source_pdf_id} · 第 ${current.source_page} 页` : '手动收集'}
          </div>
        </div>

        <div className="triage-panel">
          <div className="panel-title">判定</div>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            {current.risk_flags.length === 0 ? (
              <span className="tag">无风险</span>
            ) : (
              current.risk_flags.map((f) => (
                <span key={f.code} className="risk-chip">
                  {f.label}
                </span>
              ))
            )}
          </div>

          <div className="form-row" style={{ marginTop: 12 }}>
            <label className="form-label">归入牌组</label>
            <select
              className="field"
              value={deckId ?? ''}
              onChange={(e) => {
                const v = e.target.value
                // 选「新建」时不改当前牌组，只展开内联输入
                if (v === '__new__') {
                  openNewDeck('deck')
                  return
                }
                setDeckId(Number(v))
                if (newDeckAt === 'deck') closeNewDeck()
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

          {newDeckOpen && newDeckAt === 'deck' && (
            <div className="row" style={{ gap: 6, marginTop: 6 }}>
              <input
                className="field"
                style={{ height: 28 }}
                autoFocus
                placeholder="新牌组名称…"
                value={newDeckName}
                onChange={(e) => setNewDeckName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') createDeck()
                  if (e.key === 'Escape') closeNewDeck()
                }}
              />
              <Btn variant="primary" onClick={createDeck} disabled={newDeckBusy || !newDeckName.trim()}>
                {newDeckBusy ? '创建中…' : '确定'}
              </Btn>
              <Btn variant="ghost" onClick={closeNewDeck}>
                取消
              </Btn>
            </div>
          )}

          {selected.size > 0 && (
            <div className="batch-box">
              <div className="form-label">批量操作（{selected.size} 张）</div>
              <div className="row" style={{ gap: 6, marginTop: 6 }}>
                <Btn onClick={() => act('trash')}>
                  <Trash2 size={13} strokeWidth={1.5} />
                  批量删
                </Btn>
              </div>
              <div className="row" style={{ gap: 6, marginTop: 6 }}>
                <input
                  className="field"
                  style={{ height: 28 }}
                  placeholder="标签，空格分隔"
                  value={tagInput}
                  onChange={(e) => setTagInput(e.target.value)}
                />
                <Btn onClick={batchTag}>打标签</Btn>
              </div>
            </div>
          )}

          <div className="spacer" />
          <div className="row" style={{ gap: 8 }}>
            <Btn variant="ghost" onClick={() => move(1)}>
              <SkipForward size={14} strokeWidth={1.5} />
              稍后
            </Btn>
            <Btn
              onClick={() => {
                setEditing(current)
                setEditFields({ front: current.fields.front || '', back: current.fields.back || '' })
              }}
            >
              <Edit3 size={14} strokeWidth={1.5} />
              编辑
            </Btn>
            <Btn variant="primary" onClick={() => act('keep')}>
              <Check size={14} strokeWidth={1.5} />
              保留
            </Btn>
          </div>
        </div>
      </div>

      {editing && (
        <Modal
          title="就地编辑"
          onClose={() => setEditing(null)}
          width={520}
          footer={
            <>
              <Btn onClick={() => setEditing(null)}>取消</Btn>
              <Btn variant="primary" onClick={saveEdit}>
                保存
              </Btn>
            </>
          }
        >
          <div className="form-row">
            <label className="form-label">正面</label>
            <input
              className="field"
              value={editFields.front}
              onChange={(e) => setEditFields({ ...editFields, front: e.target.value })}
            />
          </div>
          <div className="form-row">
            <label className="form-label">背面</label>
            <textarea
              className="field"
              rows={3}
              value={editFields.back}
              onChange={(e) => setEditFields({ ...editFields, back: e.target.value })}
            />
          </div>
        </Modal>
      )}
    </div>
  )
}

function MediaPreview({ id }: { id: number }) {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    window.api.media.dataUrl(id).then(setUrl)
  }, [id])
  if (!url) return null
  return (
    <div className="preview-media">
      <img src={url} alt="卡片图片" />
      <span className="tag">
        <ImageIcon size={11} strokeWidth={1.5} /> 图片卡
      </span>
    </div>
  )
}

function Highlighted({ text, needle }: { text: string; needle: string }) {
  const probe = (needle || '').slice(0, 12)
  if (!probe) return <>{text}</>
  const idx = text.indexOf(probe)
  if (idx < 0) return <>{text}</>
  return (
    <>
      {text.slice(0, idx)}
      <mark>{text.slice(idx, idx + probe.length)}</mark>
      {text.slice(idx + probe.length)}
    </>
  )
}
