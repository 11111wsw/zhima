import type { ReactNode } from 'react'

/** 卡片上的手写标记：按字符区间给正/背面的一段文字上色，跟着卡一起存 */
export interface CardMark {
  side: 'front' | 'back'
  start: number
  end: number
  color: 'y' | 'r'
}

/** 从卡片 payload 里读出标记，顺带把越界、空区间、重叠的都清掉 */
export function parseMarks(payload: any, side?: 'front' | 'back'): CardMark[] {
  const raw = Array.isArray(payload?.marks) ? payload.marks : []
  const out: CardMark[] = []
  for (const m of raw) {
    const s = Number(m?.start)
    const e = Number(m?.end)
    const sd = m?.side === 'back' ? 'back' : 'front'
    const c = m?.color === 'r' ? 'r' : 'y'
    if (!Number.isFinite(s) || !Number.isFinite(e)) continue
    if (e <= s) continue
    if (side && sd !== side) continue
    out.push({ side: sd, start: Math.max(0, Math.floor(s)), end: Math.max(0, Math.floor(e)), color: c })
  }
  out.sort((a, b) => a.start - b.start)
  return out
}

/** 文本改了以后旧区间可能越界或互相压住：夹到长度内、丢掉重叠的后一条 */
export function clampMarks(text: string, marks: CardMark[]): CardMark[] {
  const len = text.length
  const kept: CardMark[] = []
  for (const m of [...marks].sort((a, b) => a.start - b.start)) {
    const start = Math.min(Math.max(0, m.start), len)
    const end = Math.min(Math.max(0, m.end), len)
    if (end - start < 1) continue
    const clash = kept.some((k) => start < k.end && end > k.start)
    if (clash) continue
    kept.push({ ...m, start, end })
  }
  return kept
}

/** 新选区能不能标：和已有标记有交叠就不收，避免渲染时套娃 */
export function canAddMark(marks: CardMark[], start: number, end: number): boolean {
  if (end - start < 1) return false
  return !marks.some((m) => start < m.end && end > m.start)
}

/**
 * 带标记的文本。onRemove 传了就能点标记取消（编辑态用），
 * 不传就是纯展示（复习、校验、牌组列表里都用这个）。
 */
export default function MarkedText(props: {
  text: string
  marks?: CardMark[]
  onRemove?: (mark: CardMark) => void
  className?: string
}) {
  const { text, marks = [], onRemove, className } = props
  if (!text) return null
  const list = clampMarks(text, marks)
  if (!list.length) return <span className={className}>{text}</span>

  const parts: ReactNode[] = []
  let cursor = 0
  list.forEach((m, i) => {
    if (m.start > cursor) parts.push(<span key={`t${i}`}>{text.slice(cursor, m.start)}</span>)
    const body = text.slice(m.start, m.end)
    parts.push(
      <mark
        key={`m${i}`}
        className={`mk mk-${m.color}${onRemove ? ' mk-editable' : ''}`}
        title={onRemove ? '点一下取消这个标记' : undefined}
        onClick={
          onRemove
            ? (e) => {
                e.stopPropagation()
                onRemove(m)
              }
            : undefined
        }
      >
        {body}
      </mark>
    )
    cursor = m.end
  })
  if (cursor < text.length) parts.push(<span key="tail">{text.slice(cursor)}</span>)
  return <span className={className}>{parts}</span>
}
