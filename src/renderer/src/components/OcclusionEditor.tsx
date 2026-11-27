import { useCallback, useEffect, useRef, useState } from 'react'
import { Trash2, Undo2 } from 'lucide-react'
import type { OcclusionPayload, OcclusionRegion } from './CardView'

interface Props {
  mediaUrl: string
  value: OcclusionPayload
  onChange: (v: OcclusionPayload) => void
}

const MODES: { id: OcclusionPayload['mode']; label: string }[] = [
  { id: 'hide_all', label: '全遮（逐个点开）' },
  { id: 'hide_one', label: '只遮一个' },
  { id: 'show_one', label: '只显示一个' }
]

/**
 * 图上拖框圈选。坐标一律存**百分比**（0–100），缩放窗口不错位。
 */
export default function OcclusionEditor({ mediaUrl, value, onChange }: Props) {
  const boxRef = useRef<HTMLDivElement>(null)
  const [drag, setDrag] = useState<null | { x0: number; y0: number; x1: number; y1: number }>(null)
  const [target, setTarget] = useState(0)
  const regions = value.regions || []

  const toPct = useCallback((clientX: number, clientY: number) => {
    const el = boxRef.current
    if (!el) return { x: 0, y: 0 }
    const r = el.getBoundingClientRect()
    const x = ((clientX - r.left) / r.width) * 100
    const y = ((clientY - r.top) / r.height) * 100
    return { x: Math.min(100, Math.max(0, x)), y: Math.min(100, Math.max(0, y)) }
  }, [])

  useEffect(() => {
    if (!drag) return
    const onMove = (e: MouseEvent) => {
      const p = toPct(e.clientX, e.clientY)
      setDrag((d) => (d ? { ...d, x1: p.x, y1: p.y } : d))
    }
    const onUp = () => {
      setDrag((d) => {
        if (!d) return null
        const x = Math.min(d.x0, d.x1)
        const y = Math.min(d.y0, d.y1)
        const w = Math.abs(d.x1 - d.x0)
        const h = Math.abs(d.y1 - d.y0)
        // 太小的框当作误触，忽略（<2%）
        if (w >= 2 && h >= 2) {
          const region: OcclusionRegion = { x, y, w, h, label: '' }
          const next = [...regions, region]
          onChange({ ...value, regions: next })
        }
        return null
      })
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [drag, regions, value, onChange, toPct])

  const preview: OcclusionRegion | null = drag
    ? {
        x: Math.min(drag.x0, drag.x1),
        y: Math.min(drag.y0, drag.y1),
        w: Math.abs(drag.x1 - drag.x0),
        h: Math.abs(drag.y1 - drag.y0)
      }
    : null

  const update = (i: number, patch: Partial<OcclusionRegion>) => {
    onChange({ ...value, regions: regions.map((r, idx) => (idx === i ? { ...r, ...patch } : r)) })
  }

  const remove = (i: number) => {
    onChange({ ...value, regions: regions.filter((_, idx) => idx !== i) })
    if (target >= regions.length - 1) setTarget(Math.max(0, regions.length - 2))
  }

  return (
    <div className="occl-editor">
      <div
        ref={boxRef}
        className="occl-stage"
        onMouseDown={(e) => {
          if (e.button !== 0) return
          const p = toPct(e.clientX, e.clientY)
          e.preventDefault()
          setDrag({ x0: p.x, y0: p.y, x1: p.x, y1: p.y })
        }}
      >
        <img src={mediaUrl} alt="" draggable={false} />
        {regions.map((r, i) => (
          <div
            key={i}
            className={`occl-region ${target === i ? 'active' : ''}`}
            style={{ left: `${r.x}%`, top: `${r.y}%`, width: `${r.w}%`, height: `${r.h}%` }}
            onMouseDown={(e) => {
              e.stopPropagation()
              setTarget(i)
            }}
          >
            <span className="occl-region-tag">{r.label || i + 1}</span>
          </div>
        ))}
        {preview && (
          <div
            className="occl-region preview"
            style={{ left: `${preview.x}%`, top: `${preview.y}%`, width: `${preview.w}%`, height: `${preview.h}%` }}
          />
        )}
      </div>

      <div className="occl-hint">在图上按住左键拖出要遮住的区域（坐标按百分比存，缩放窗口不错位）</div>

      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        {MODES.map((m) => (
          <button
            key={m.id}
            className={`chip ${value.mode === m.id ? 'active' : ''}`}
            onClick={() => onChange({ ...value, mode: m.id })}
          >
            {m.label}
          </button>
        ))}
      </div>

      {(value.mode === 'hide_one' || value.mode === 'show_one') && regions.length > 1 && (
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12, color: 'var(--muted)' }}>
            {value.mode === 'hide_one' ? '遮住第几个：' : '只显示第几个：'}
          </span>
          {regions.map((_, i) => (
            <button
              key={i}
              className={`chip ${target === i ? 'active' : ''}`}
              onClick={() => {
                setTarget(i)
                onChange({ ...value, target: i } as OcclusionPayload)
              }}
            >
              {i + 1}
            </button>
          ))}
        </div>
      )}

      {regions.length > 0 && (
        <div className="occl-list">
          {regions.map((r, i) => (
            <div key={i} className={`occl-item ${target === i ? 'active' : ''}`} onClick={() => setTarget(i)}>
              <span className="occl-idx">{i + 1}</span>
              <input
                className="field"
                style={{ height: 28, flex: 1 }}
                placeholder="标签（可空，例如「呋塞米」）"
                value={r.label || ''}
                onChange={(e) => update(i, { label: e.target.value })}
              />
              <span className="occl-pos">
                {Math.round(r.x)}%,{Math.round(r.y)}% · {Math.round(r.w)}×{Math.round(r.h)}
              </span>
              <button className="icon-btn" title="删除该区域" onClick={() => remove(i)}>
                <Trash2 size={13} strokeWidth={1.5} />
              </button>
            </div>
          ))}
          <div className="row" style={{ gap: 8 }}>
            <button
              className="btn ghost"
              onClick={() => onChange({ ...value, regions: regions.slice(0, -1) })}
              disabled={!regions.length}
            >
              <Undo2 size={13} strokeWidth={1.5} />
              撤销上一个
            </button>
            <button className="btn ghost" onClick={() => onChange({ ...value, regions: [] })}>
              清空
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
