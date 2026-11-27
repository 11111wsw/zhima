import { useEffect, useMemo, useState } from 'react'
import { Volume2 } from 'lucide-react'
import type { Card } from '../../../shared/types'
import RichText from './Formula'
import MarkedText, { parseMarks } from './MarkedText'

export interface OcclusionRegion {
  x: number
  y: number
  w: number
  h: number
  label?: string
}

export interface OcclusionPayload {
  mediaId: number
  regions: OcclusionRegion[]
  mode: 'hide_all' | 'hide_one' | 'show_one'
  /** hide_one / show_one 模式下被针对的区域序号 */
  target?: number
}

export function parsePayload(card: Card): any {
  try {
    return card.payload ? JSON.parse(card.payload) : {}
  } catch {
    return {}
  }
}

export function cardTypeOf(card: Card): string {
  return card.card_type || 'basic'
}

/** 统一的卡片渲染：未知卡型降级为原始文本，绝不白屏 */
export default function CardView(props: {
  card: Card
  revealed?: boolean
  onRevealRegion?: (index: number) => void
  compact?: boolean
  /** 是否常显「出处」（看一遍 / 背一遍 都显示；考一遍揭晓后才显示） */
  showSource?: boolean
}) {
  const { card, revealed = false, compact = false, showSource = false } = props
  const type = cardTypeOf(card)
  const payload = useMemo(() => parsePayload(card), [card])
  const [mediaUrl, setMediaUrl] = useState<string | null>(null)
  const mediaId: number | null = payload.mediaId ?? card.media_id ?? null

  useEffect(() => {
    let alive = true
    if (!mediaId) {
      setMediaUrl(null)
      return
    }
    window.api.media.dataUrl(mediaId).then((u) => {
      if (alive) setMediaUrl(u)
    })
    return () => {
      alive = false
    }
  }, [mediaId])

  if (type === 'occlusion') {
    return (
      <OcclusionView
        payload={payload as OcclusionPayload}
        mediaUrl={mediaUrl}
        revealed={revealed}
        compact={compact}
        onRevealRegion={props.onRevealRegion}
        fallback={card.front}
      />
    )
  }

  if (type === 'table') {
    const headers: string[] = payload.headers || []
    const rows: string[][] = payload.rows || []
    return (
      <div className="cv-block">
        {card.front && <div className="cv-title"><RichText text={card.front} /></div>}
        <div className="cv-table-wrap">
          <table className="cv-table">
            <thead>
              <tr>
                {headers.map((h, i) => (
                  <th key={i}><RichText text={h} /></th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={i}>
                  {r.map((c, j) => (
                    <td key={j}><RichText text={c} /></td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {card.example && <div className="cv-note"><RichText text={card.example} /></div>}
      </div>
    )
  }

  if (type === 'mcq') {
    const options: string[] = payload.options || []
    const answer = Number(payload.answerIndex ?? -1)
    return (
      <div className="cv-block">
        <div className="cv-title"><RichText text={payload.question || card.front} /></div>
        <div className="cv-options">
          {options.map((o, i) => (
            <div
              key={i}
              className={`cv-option ${revealed && i === answer ? 'right' : ''} ${
                revealed && i !== answer ? 'dim' : ''
              }`}
            >
              <span className="cv-option-key">{String.fromCharCode(65 + i)}</span>
              <RichText text={o} />
            </div>
          ))}
        </div>
        {revealed && payload.explain && <div className="cv-note"><RichText text={payload.explain} /></div>}
      </div>
    )
  }

  if (type === 'case') {
    return (
      <div className="cv-block">
        <div className="cv-vignette"><RichText text={payload.vignette || card.front} /></div>
        <div className="cv-title"><RichText text={payload.question || ''} /></div>
        {revealed && <div className="cv-answer"><RichText text={payload.answer || card.back} /></div>}
      </div>
    )
  }

  if (type === 'audio') {
    return (
      <div className="cv-block">
        <div className="cv-title">
          <Volume2 size={14} strokeWidth={1.5} /> <RichText text={card.front} />
        </div>
        {mediaUrl ? <audio controls src={mediaUrl} /> : <div className="cv-note">音频文件缺失</div>}
        {revealed && card.back && <div className="cv-answer"><RichText text={card.back} /></div>}
      </div>
    )
  }

  if (type !== 'basic' && type !== 'image') {
    // 未知卡型：显示原始内容，不崩
    return (
      <div className="cv-block">
        <div className="cv-title"><RichText text={card.front || '（未知卡型）'} /></div>
        <div className="cv-note">未知卡型 {type}，以下为原始内容</div>
        <pre className="cv-raw">{JSON.stringify(payload, null, 2)}</pre>
        {revealed && card.back && <div className="cv-answer"><RichText text={card.back} /></div>}
      </div>
    )
  }

  // basic / image
  const frontMarks = parseMarks(payload, 'front')
  const backMarks = parseMarks(payload, 'back')
  return (
    <div className="cv-block">
      <div className="cv-title">
        {frontMarks.length ? <MarkedText text={card.front} marks={frontMarks} /> : <RichText text={card.front} />}
      </div>
      {mediaUrl ? (
        <img className="cv-image" src={mediaUrl} alt="" />
      ) : (
        type === 'image' && mediaId && <div className="cv-note">图片文件缺失（media #{mediaId}）</div>
      )}
      {showSource && <CardSource card={card} />}
      {revealed &&
        (card.back?.trim() ? (
          <div className="cv-answer">
            {backMarks.length ? <MarkedText text={card.back} marks={backMarks} /> : <RichText text={card.back} />}
          </div>
        ) : (
          <div className="cv-empty-back">（这张卡没有背面内容，去牌组里编辑补充）</div>
        ))}
    </div>
  )
}

function OcclusionView(props: {
  payload: OcclusionPayload
  mediaUrl: string | null
  revealed: boolean
  compact: boolean
  fallback: string
  onRevealRegion?: (i: number) => void
}) {
  const { payload, mediaUrl, revealed, compact, onRevealRegion } = props
  const regions = payload.regions || []
  const [opened, setOpened] = useState<Set<number>>(new Set())

  useEffect(() => {
    setOpened(new Set())
  }, [props.payload])

  const isOpen = (i: number) => {
    if (revealed) return true
    if (payload.mode === 'hide_one' || payload.mode === 'show_one') return i !== (payload.target ?? 0)
    return opened.has(i)
  }

  if (!mediaUrl) {
    return (
      <div className="cv-block">
        <div className="cv-title">{props.fallback || '图片遮挡卡'}</div>
        <div className="cv-note">图片文件缺失</div>
      </div>
    )
  }

  return (
    <div className={`cv-occl ${compact ? 'compact' : ''}`}>
      <img className="cv-occl-img" src={mediaUrl} alt="" />
      {regions.map((r, i) => (
        <button
          key={i}
          className={`cv-occl-mask ${isOpen(i) ? 'open' : ''}`}
          style={{ left: `${r.x}%`, top: `${r.y}%`, width: `${r.w}%`, height: `${r.h}%` }}
          onClick={() => {
            setOpened((prev) => new Set(prev).add(i))
            onRevealRegion?.(i)
          }}
        >
          {isOpen(i) ? <span className="cv-occl-label">{r.label || i + 1}</span> : null}
        </button>
      ))}
    </div>
  )
}


/** 出处 / 来源：优先显示 example（anki 的引用、例子、备注也会落在这里），否则显示来源标题与页码 */
export function CardSource({ card }: { card: Card }) {
  const example = (card.example || '').trim()
  const title = ((card as any).source_title || '').trim()
  const page = (card as any).source_page
  if (!example && !title && !page) return null
  return (
    <div className="cv-source">
      {example && <div className="cv-source-quote">{example}</div>}
      {(title || page) && (
        <div className="cv-source-meta">
          {title || '未命名来源'}
          {page ? ` · 第 ${page} 页` : ''}
        </div>
      )}
    </div>
  )
}
