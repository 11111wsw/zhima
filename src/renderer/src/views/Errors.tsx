import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, CheckSquare, Pencil, Play, Radar, Scissors, Trash2 } from 'lucide-react'
import { Btn, Empty, Modal, Panel } from '../components/ui'

interface Props {
  onPractice: (cardIds: number[]) => void
  toast: (text: string, type?: 'info' | 'error') => void
  onRefresh: () => Promise<void>
}

type Tab = 'count' | 'time'

const TABS: { id: Tab; label: string }[] = [
  { id: 'count', label: '按次数' },
  { id: 'time', label: '按时间' },
]

export default function Errors({ onPractice, toast, onRefresh }: Props) {
  const api = window.api
  const [tab, setTab] = useState<Tab>('count')
  const [rows, setRows] = useState<any[]>([])
  const [kw, setKw] = useState('')
  const [detail, setDetail] = useState<{ id: number; data: any } | null>(null)
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [delOpen, setDelOpen] = useState(false)
  const [busy, setBusy] = useState(false)

  const rowCardId = (r: any): number => (tab === 'time' ? r.cardId : r.id)


  const openDetail = async (cardId: number) => {
    const data = await api.errors.cardDetail(cardId)
    if (!data) {
      toast('这张卡已删除', 'error')
      return
    }
    setDetail({ id: cardId, data })
  }

  const load = useCallback(async () => {
    setSelected(new Set())
    const data = tab === 'count' ? await api.errors.byCount(200) : await api.errors.byTime(200)
    setRows(data)
  }, [api, tab])

  const selectable = tab === 'count' || tab === 'time'
  const allSelected = selectable && rows.length > 0 && selected.size === rows.length
  const toggleAll = () => setSelected(allSelected ? new Set() : new Set(rows.map(rowCardId)))
  const toggle = (id: number) =>
    setSelected((prev) => {
      const n = new Set(prev)
      n.has(id) ? n.delete(id) : n.add(id)
      return n
    })

  /** 批量删除：默认只从错题本移除，卡片本身保留；也可以顺手把卡删掉 */
  const doBatchRemove = async (alsoDeleteCards: boolean) => {
    const ids = [...selected]
    if (!ids.length) return
    setBusy(true)
    try {
      if (alsoDeleteCards) {
        for (const id of ids) await api.cards.remove(id)
      }
      const r = await api.errors.removeBatch(ids)
      toast(alsoDeleteCards ? `已删除 ${ids.length} 张卡片` : `已从错题本移除 ${r.removed} 条记录`)
      setDelOpen(false)
      await load()
      await onRefresh()
    } catch (e: any) {
      toast(e?.message || '批量删除失败', 'error')
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    load()
  }, [load])

  const startPractice = async () => {
    const ids = await api.errors.queue(100)
    if (!ids.length) {
      toast('错题本还是空的', 'error')
      return
    }
    onPractice(ids)
  }

  const addManual = async () => {
    const id = Number(kw.replace(/\D/g, ''))
    if (!id) {
      toast('输入卡片编号', 'error')
      return
    }
    const ok = await api.errors.manual(id)
    toast(ok ? '已加入错题本' : '没找到这张卡', ok ? 'info' : 'error')
    if (ok) {
      setKw('')
      await load()
      await onRefresh()
    }
  }

  return (
    <>
      <Panel
        title="错题本"
        actions={
          <>
            <input
              className="field"
              style={{ height: 30, width: 120 }}
              placeholder="卡片编号"
              value={kw}
              onChange={(e) => setKw(e.target.value)}
            />
            <Btn onClick={addManual}>手动加入</Btn>
            <Btn variant="primary" onClick={startPractice}>
              <Play size={14} strokeWidth={1.5} />
              练这些错题
            </Btn>
          </>
        }
      >
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          {TABS.map((t) => (
            <button key={t.id} className={`chip ${tab === t.id ? 'active' : ''}`} onClick={() => setTab(t.id)}>
              {t.label}
            </button>
          ))}
          <div className="spacer" />
          {selectable && (
            <>
              <button className="chip" onClick={toggleAll}>
                {allSelected ? <CheckSquare size={12} strokeWidth={1.8} /> : <CheckSquare size={12} strokeWidth={1.2} />}
                {allSelected ? '取消全选' : '全选'}
              </button>
              <Btn variant="danger" onClick={() => setDelOpen(true)} disabled={!selected.size || busy}>
                <Trash2 size={13} strokeWidth={1.5} />
                批量删除{selected.size ? ` (${selected.size})` : ''}
              </Btn>
            </>
          )}
        </div>

        {rows.length === 0 ? (
          <Empty text="还没有错题记录" hint="复习时点「忘记」就会记进来" />
        ) : tab === 'count' ? (
          <div className="list">
            {rows.map((r) => (
              <div
                key={r.id}
                className={`list-row clickable ${selected.has(r.id) ? 'active-row' : ''}`}
                onClick={() => openDetail(r.id)}
                title="点击查看详情"
              >
                <button
                  className="icon-btn"
                  title="勾选"
                  style={{ marginRight: 4 }}
                  onClick={(e) => {
                    e.stopPropagation()
                    toggle(r.id)
                  }}
                >
                  {selected.has(r.id) ? (
                    <CheckSquare size={16} strokeWidth={1.8} />
                  ) : (
                    <CheckSquare size={16} strokeWidth={1.2} />
                  )}
                </button>
                <div className="thumb">
                  <Radar size={16} strokeWidth={1.5} />
                </div>
                <div className="list-main">
                  <div className="list-title">
                    {r.front}
                    {r.deleted_at ? '（该卡已删除）' : ''}
                  </div>
                  <div className="list-sub">
                    错 {r.errors} 次{r.recurrences ? `（含 ${r.recurrences} 次复发）` : ''}
                    {r.last_answer ? ` · 上次选 ${r.last_answer}` : ''}
                  </div>
                </div>
                <div className="list-actions">
                  <span className="word-num">{new Date(r.last_at).toLocaleDateString('zh-CN')}</span>
                </div>
              </div>
            ))}
          </div>
        ) : tab === 'time' ? (
          <div className="list">
            {rows.map((r) => (
              <div
                key={r.id}
                className={`list-row clickable ${selected.has(r.cardId) ? 'active-row' : ''}`}
                onClick={() => openDetail(r.cardId ?? r.id)}
                title="点击查看详情"
              >
                <button
                  className="icon-btn"
                  title="勾选"
                  style={{ marginRight: 4 }}
                  onClick={(e) => {
                    e.stopPropagation()
                    toggle(r.cardId ?? r.id)
                  }}
                >
                  {selected.has(r.cardId) ? (
                    <CheckSquare size={16} strokeWidth={1.8} />
                  ) : (
                    <CheckSquare size={16} strokeWidth={1.2} />
                  )}
                </button>
                <div className="thumb">
                  <AlertTriangle size={15} strokeWidth={1.5} />
                </div>
                <div className="list-main">
                  <div className="list-title">{r.front}</div>
                  <div className="list-sub">
                    {new Date(r.ts).toLocaleString('zh-CN')} · {r.mode}
                    {r.recurrence ? ' · 复发' : ''}
                    {r.answer_snapshot ? ` · 选了 ${r.answer_snapshot}` : ''}
                  </div>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <Empty text="还没有错题记录" hint="复习时点「忘记」就会记进来" />
        )}
      </Panel>

      {delOpen && (
        <Modal
          title={`批量删除 ${selected.size} 张`}
          onClose={() => setDelOpen(false)}
          footer={
            <>
              <Btn onClick={() => setDelOpen(false)}>取消</Btn>
              <Btn onClick={() => doBatchRemove(true)} disabled={busy}>
                连同卡片一起删
              </Btn>
              <Btn variant="danger" onClick={() => doBatchRemove(false)} disabled={busy}>
                {busy ? '处理中…' : '只移出错题本'}
              </Btn>
            </>
          }
        >
          <div className="form-hint">
            已勾选 {selected.size} 张卡片。「只移出错题本」会清掉这些卡的错误记录，卡片本身和复习进度都不动；
            「连同卡片一起删」会把卡片一并删掉（可在设置里按批恢复）。
          </div>
        </Modal>
      )}

      {detail && (
        <Modal
          title="错题详情"
          onClose={() => setDetail(null)}
          footer={
            <>
              <Btn onClick={() => setDetail(null)}>关闭</Btn>
              <Btn
                variant="primary"
                onClick={() => {
                  onPractice([detail.id])
                  setDetail(null)
                }}
              >
                <Play size={13} strokeWidth={1.5} />
                练这张卡
              </Btn>
            </>
          }
        >
          <div className="form-row">
            <label className="form-label">正面</label>
            <div style={{ fontSize: 14, lineHeight: 1.7, whiteSpace: 'pre-wrap' }}>{detail.data.front}</div>
          </div>
          <div className="form-row">
            <label className="form-label">背面</label>
            <div style={{ fontSize: 13, lineHeight: 1.7, whiteSpace: 'pre-wrap', color: 'var(--muted)' }}>
              {detail.data.back?.trim() || '（无背面）'}
            </div>
          </div>
          <div className="form-row">
            <label className="form-label">
              错误记录 · 共 {detail.data.errors} 次
            </label>
            <div className="err-timeline">
              {detail.data.events.map((e: any, i: number) => (
                <div key={i} className="err-event">
                  <span className="err-event-ts">{new Date(e.ts).toLocaleString('zh-CN')}</span>
                  <span className="err-event-rating">{e.rating === 'again' ? '忘记' : e.rating}</span>
                  <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                    {e.mode}{e.recurrence ? ' · 复发' : ''}{e.source === 'manual' ? ' · 手动加入' : ''}
                    {e.elapsedMs > 0 ? ` · ${(e.elapsedMs / 1000).toFixed(1)}s` : ''}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </Modal>
      )}
    </>
  )
}

function LeechRow(props: { card: any; toast: (t: string, ty?: 'info' | 'error') => void; onDone: () => void }) {
  const api = window.api
  const [rewrite, setRewrite] = useState(props.card.diagnosis?.rewrites?.[0] || props.card.front)
  const [busy, setBusy] = useState(false)
  const diag = props.card.diagnosis

  const act = async (action: string, payload: any = {}) => {
    if (busy) return
    setBusy(true)
    try {
      const r = await api.leech.action(props.card.id, { action, ...payload })
      props.toast(r.message, r.ok ? 'info' : 'error')
      if (r.ok) props.onDone()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="list-row" style={{ height: 'auto', padding: '10px 8px', alignItems: 'flex-start' }}>
      <div className="thumb" style={{ marginTop: 2 }}>
        <AlertTriangle size={16} strokeWidth={1.5} />
      </div>
      <div className="list-main" style={{ gap: 6 }}>
        <div className="list-title">{props.card.front}</div>
        <div className="list-sub">错 {props.card.lapses} 次 · {diag?.kind} · {diag?.title}</div>
        <div style={{ fontSize: 12, color: 'var(--muted)' }}>{diag?.advice}</div>
        {diag?.rewrites?.length ? (
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            {diag.rewrites.map((r: string, i: number) => (
              <button key={i} className={`chip ${rewrite === r ? 'active' : ''}`} onClick={() => setRewrite(r)}>
                {r.length > 22 ? `${r.slice(0, 22)}…` : r}
              </button>
            ))}
          </div>
        ) : null}
        {diag?.rewrites?.length ? (
          <input className="field" style={{ height: 30 }} value={rewrite} onChange={(e) => setRewrite(e.target.value)} />
        ) : null}
        <div className="row" style={{ gap: 6 }}>
          <Btn onClick={() => act('rewrite', { front: rewrite })} disabled={busy || !rewrite.trim()}>
            <Pencil size={13} strokeWidth={1.5} />
            改写
          </Btn>
          <Btn onClick={() => act('split', { parts: props.card.front.split(/[；;。]/).filter((s: string) => s.trim().length > 3) })} disabled={busy}>
            <Scissors size={13} strokeWidth={1.5} />
            拆卡
          </Btn>
          <Btn onClick={() => act('suspend')} disabled={busy}>
            暂停
          </Btn>
          <Btn variant="danger" onClick={() => act('delete')} disabled={busy}>
            <Trash2 size={13} strokeWidth={1.5} />
            删除
          </Btn>
        </div>
      </div>
    </div>
  )
}
