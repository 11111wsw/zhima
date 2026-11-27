import { useState } from 'react'

/**
 * 卡片出处回跳。
 * 只负责「派发」：传了 onJump 就走回调，否则广播 zhima:open-source 事件；
 * 真正的跳转接收端在阅读器里，这里不做任何页面跳转。
 */
export interface SourceJumpProps {
  pdfId?: number | null
  page?: number | null
  title?: string | null
  sourceFormat?: string | null
  /** 要回跳过去标亮的词（一般是卡片正面/单词本身） */
  query?: string | null
  quote?: string | null
  onJump?: (pdfId: number, page: number, query?: string, quote?: string) => void
}

export default function SourceJump({ pdfId, page, title, sourceFormat, query, onJump }: SourceJumpProps) {
  const [hover, setHover] = useState(false)

  // 手动收集的卡、导入的旧卡都可能没有出处锚点：没有就不占位
  if (!pdfId || !page) return null

  // 悬停优先显示书名；带上格式（PDF / DOCX）便于区分同名的重排文档
  const tip = [title, sourceFormat ? sourceFormat.toUpperCase() : ''].filter(Boolean).join(' · ')

  const jump = () => {
    const q = String(query || '').trim().slice(0, 40)
    if (onJump) {
      onJump(pdfId, page, q || undefined)
      return
    }
    window.dispatchEvent(new CustomEvent('zhima:open-source', { detail: { pdfId, page, query: q } }))
  }

  return (
    <button
      type="button"
      title={tip || `打开原文第 ${page} 页`}
      onClick={(e) => {
        // 卡片行整行可能有自己的点击行为，别让回跳把行点击一起触发
        e.stopPropagation()
        jump()
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        padding: '1px 3px',
        border: 'none',
        borderRadius: 4,
        background: 'transparent',
        fontFamily: 'inherit',
        fontSize: 11,
        lineHeight: 1.5,
        whiteSpace: 'nowrap',
        flexShrink: 0,
        cursor: 'pointer',
        color: hover ? 'var(--accent)' : 'var(--muted)',
        textDecoration: hover ? 'underline' : 'none',
        transition: 'color 120ms ease-out'
      }}
    >
      原文 P{page}
    </button>
  )
}
