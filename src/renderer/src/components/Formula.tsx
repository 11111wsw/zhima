import { useEffect, useMemo, useState } from 'react'

/**
 * 公式渲染（D8）：文本里的 $…$ / $$…$$ / \(…\) / \[…\] 用 KaTeX 渲染。
 * KaTeX 与样式是**按需动态加载**的：没有公式的卡片永远不会请求它们。
 */

type Seg = { kind: 'text' | 'math'; text: string; display?: boolean }

let loader: Promise<any> | null = null

function loadKatex(): Promise<any> {
  if (!loader) {
    loader = Promise.all([import('katex'), import('../katex/katex.css')]).then(
      ([mod]) => (mod as any).default ?? mod
    )
  }
  return loader
}

/** 拆出文本段与公式段；无法配对的 $ 原样保留，绝不吞字 */
export function splitFormula(input: string): Seg[] {
  const out: Seg[] = []
  let buf = ''
  let i = 0
  const flush = () => {
    if (buf) {
      out.push({ kind: 'text', text: buf })
      buf = ''
    }
  }

  while (i < input.length) {
    const ch = input[i]
    if (ch === '\\' && i + 1 < input.length) {
      const nx = input[i + 1]
      if (nx === '$') {
        buf += '$'
        i += 2
        continue
      }
      if (nx === '(' || nx === '[') {
        const close = nx === '(' ? '\\)' : '\\]'
        const end = input.indexOf(close, i + 2)
        if (end > i + 1) {
          flush()
          out.push({ kind: 'math', text: input.slice(i + 2, end).trim(), display: nx === '[' })
          i = end + 2
          continue
        }
      }
      buf += ch + nx
      i += 2
      continue
    }

    if (ch === '$') {
      const isDisplay = input[i + 1] === '$'
      if (isDisplay) {
        const end = input.indexOf('$$', i + 2)
        if (end > i + 1) {
          const body = input.slice(i + 2, end).trim()
          if (body) {
            flush()
            out.push({ kind: 'math', text: body, display: true })
            i = end + 2
            continue
          }
        }
      } else {
        let j = i + 1
        let close = -1
        while (j < input.length) {
          const c = input[j]
          if (c === '\\') {
            j += 2
            continue
          }
          if (c === '\n') break
          if (c === '$') {
            close = j
            break
          }
          j += 1
        }
        if (close > i + 1) {
          const body = input.slice(i + 1, close)
          // 前后不能是空格，避免把「$5 到 $10」当成公式
          if (body.trim() && !/^\s/.test(body) && !/\s$/.test(body)) {
            flush()
            out.push({ kind: 'math', text: body, display: false })
            i = close + 1
            continue
          }
        }
      }
    }

    buf += ch
    i += 1
  }

  flush()
  return out
}

export function hasFormula(input: string | null | undefined): boolean {
  if (!input || input.indexOf('$') < 0) return false
  return splitFormula(input).some((s) => s.kind === 'math')
}

export default function RichText({
  text,
  className
}: {
  text: string | null | undefined
  className?: string
}) {
  const raw = text ?? ''
  const segs = useMemo(() => splitFormula(raw), [raw])
  const need = segs.some((s) => s.kind === 'math')
  const [katex, setKatex] = useState<any>(null)

  useEffect(() => {
    if (!need) return
    let alive = true
    loadKatex()
      .then((m) => {
        if (alive) setKatex(m)
      })
      .catch(() => {
        /* 加载失败就退回原文 */
      })
    return () => {
      alive = false
    }
  }, [need])

  if (!raw) return null
  if (!need) return <span className={className}>{raw}</span>

  return (
    <span className={className}>
      {segs.map((seg, idx) => {
        if (seg.kind === 'text') return <span key={idx}>{seg.text}</span>
        if (!katex) {
          return (
            <span key={idx} className="math-pending">
              {seg.display ? `$$${seg.text}$$` : `$${seg.text}$`}
            </span>
          )
        }
        let html = ''
        try {
          html = katex.renderToString(seg.text, {
            displayMode: !!seg.display,
            throwOnError: false,
            strict: false,
            trust: false
          })
        } catch {
          html = ''
        }
        if (!html) return <span key={idx}>{seg.text}</span>
        return (
          <span
            key={idx}
            className={`math-piece ${seg.display ? 'math-display' : 'math-inline'}`}
            dangerouslySetInnerHTML={{ __html: html }}
          />
        )
      })}
    </span>
  )
}
