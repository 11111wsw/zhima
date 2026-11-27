import { useEffect, useMemo, useRef, useState } from 'react'
import { ImagePlus, Plus, Trash2 } from 'lucide-react'
import type { Card } from '../../../shared/types'
import { Btn, Modal } from './ui'
import OcclusionEditor from './OcclusionEditor'
import type { OcclusionPayload } from './CardView'
import MarkedText, { canAddMark, clampMarks, parseMarks, type CardMark } from './MarkedText'

const TYPES = [
  { id: 'basic', label: '文本' },
  { id: 'image', label: '图片' },
  { id: 'table', label: '对比表' },
  { id: 'mcq', label: '选择题' },
  { id: 'case', label: '病例' },
  { id: 'occlusion', label: '图片遮挡' }
]

export default function CardEditor(props: {
  deckId: number
  initial?: Card | null
  onClose: () => void
  onSaved: () => void
  toast: (text: string, type?: 'info' | 'error') => void
}) {
  const { deckId, initial, onClose, onSaved, toast } = props
  const api = window.api
  const parsed = useMemo(() => {
    try {
      return initial?.payload ? JSON.parse(initial.payload) : {}
    } catch {
      return {}
    }
  }, [initial])

  const [type, setType] = useState(initial?.card_type || 'basic')
  const [front, setFront] = useState(initial?.front || '')
  const [back, setBack] = useState(initial?.back || '')
  const [example, setExample] = useState(initial?.example || '')

  const [headers, setHeaders] = useState<string[]>(parsed.headers || ['项目', 'A', 'B'])
  const [rows, setRows] = useState<string[][]>(parsed.rows || [['', '', '']])
  const [options, setOptions] = useState<string[]>(parsed.options || ['', '', '', ''])
  const [answerIndex, setAnswerIndex] = useState<number>(parsed.answerIndex ?? 0)
  const [explain, setExplain] = useState(parsed.explain || '')
  const [vignette, setVignette] = useState(parsed.vignette || '')
  const [caseAnswer, setCaseAnswer] = useState(parsed.answer || '')

  const [mediaId, setMediaId] = useState<number | null>(parsed.mediaId ?? initial?.media_id ?? null)
  const [mediaUrl, setMediaUrl] = useState<string | null>(null)
  /** 手工标记：高亮/标红，跟着 payload 存，之后翻卡还在 */
  const [marks, setMarks] = useState<CardMark[]>(parseMarks(parsed))
  const frontRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null)
  const backRef = useRef<HTMLTextAreaElement | null>(null)
  /** 最近一次在哪个框里选字：标亮/标红不再分正反，按选区所在的那一边落 */
  const [lastSide, setLastSide] = useState<'front' | 'back'>('front')

  const addMark = (color: 'y' | 'r') => {
    const active = document.activeElement
    const side: 'front' | 'back' = active === backRef.current ? 'back' : active === frontRef.current ? 'front' : lastSide
    const el = side === 'front' ? frontRef.current : backRef.current
    const text = side === 'front' ? front : back
    if (!el) return
    const start = el.selectionStart ?? 0
    const end = el.selectionEnd ?? 0
    if (end - start < 1) {
      toast('先在框里选中要标记的文字', 'error')
      el.focus()
      return
    }
    if (!canAddMark(marks.filter((m) => m.side === side), start, end)) {
      toast('这段已经标过了，先点掉原来的标记', 'error')
      return
    }
    setMarks([...marks, { side, start, end, color }])
  }

  const removeMark = (m: CardMark) => {
    setMarks(marks.filter((x) => !(x.side === m.side && x.start === m.start && x.end === m.end)))
  }

  const marksOf = (side: 'front' | 'back', text: string) => clampMarks(text, marks.filter((m) => m.side === side))
  const [occ, setOcc] = useState<OcclusionPayload>({
    mediaId: parsed.mediaId ?? initial?.media_id ?? 0,
    regions: parsed.regions || [],
    mode: parsed.mode || 'hide_all',
    target: parsed.target ?? 0
  })

  useEffect(() => {
    if (!mediaId) {
      setMediaUrl(null)
      return
    }
    api.media.dataUrl(mediaId).then(setMediaUrl)
  }, [api, mediaId])

  /** 图片类卡型：Ctrl+V 直接粘图，自动切到对应卡型 */
  const pasteImage = async (e: React.ClipboardEvent) => {
    const item = Array.from(e.clipboardData.items).find((i) => i.type.startsWith('image/'))
    if (!item) return
    e.preventDefault()
    const file = item.getAsFile()
    if (!file) return
    const saved = await api.media.saveImage(new Uint8Array(await file.arrayBuffer()), 'card-editor')
    setMediaId(saved.id)
    setOcc((v) => ({ ...v, mediaId: saved.id }))
    if (type !== 'occlusion' && type !== 'image') setType('occlusion')
    toast(`图片已加入（${saved.width}×${saved.height}）`)
  }

  const save = async () => {
    let payload: Record<string, unknown> = {}
    let cardFront = front
    let cardBack = back

    if (type === 'table') {
      payload = { headers, rows }
      cardFront = front || headers.join(' / ')
    } else if (type === 'mcq') {
      payload = { question: front, options, answerIndex, explain }
      cardBack = options[answerIndex] || ''
    } else if (type === 'case') {
      payload = { vignette, question: front, answer: caseAnswer }
      cardBack = caseAnswer
    } else if (type === 'image') {
      if (!mediaId) {
        toast('先粘贴或选择一张图片', 'error')
        return
      }
      payload = { mediaId }
      cardFront = front || '看图作答'
    } else if (type === 'occlusion') {
      if (!mediaId) {
        toast('先粘贴一张图片', 'error')
        return
      }
      if (!occ.regions.length) {
        toast('至少圈一个区域', 'error')
        return
      }
      payload = { mediaId, regions: occ.regions, mode: occ.mode, target: occ.target ?? 0 }
      cardFront = front || '看图作答'
      cardBack = back || occ.regions.map((r, i) => `${i + 1}. ${r.label || ''}`).join('  ')
    }

    if (!cardFront.trim()) {
      toast('正面不能为空', 'error')
      return
    }

    // 标记跟着正文一起存：正/背面的区间按最终文本再夹一遍，文本改短了不会越界
    const savedMarks = [
      ...clampMarks(cardFront, marks.filter((m) => m.side === 'front')),
      ...clampMarks(cardBack, marks.filter((m) => m.side === 'back'))
    ]
    payload = { ...payload, marks: savedMarks }

    if (initial) {
      await api.cards.update(initial.id, {
        front: cardFront,
        back: cardBack,
        example,
        card_type: type,
        payload: JSON.stringify(payload),
        media_id: type === 'image' || type === 'occlusion' ? mediaId : null
      })
      toast('已保存')
    } else {
      await api.cards.create({
        deckId,
        front: cardFront,
        back: cardBack,
        example,
        cardType: type,
        payload,
        mediaId: type === 'image' || type === 'occlusion' ? mediaId : null
      })
      toast('卡片已创建')
    }
    onSaved()
    onClose()
  }

  return (
    <Modal
      title={initial ? '编辑卡片' : '新建卡片'}
      onClose={onClose}
      width={720}
      footer={
        <>
          <Btn onClick={onClose}>取消</Btn>
          <Btn variant="primary" onClick={save}>
            保存
          </Btn>
        </>
      }
    >
      <div className="row" style={{ gap: 8, marginBottom: 4, flexWrap: 'wrap' }} onPaste={pasteImage}>
        {TYPES.map((t) => (
          <button
            key={t.id}
            className={`chip ${type === t.id ? 'active' : ''}`}
            onClick={() => setType(t.id)}
          >
            {t.label}
          </button>
        ))}
        {(type === 'image' || type === 'occlusion') && !mediaId && (
          <span style={{ fontSize: 11, color: 'var(--muted)' }}>
            <ImagePlus size={12} strokeWidth={1.5} /> 在此处 Ctrl+V 粘贴图片
          </span>
        )}
      </div>

      {(type === 'basic' || type === 'image') && (
        <>
          <div className="form-row">
            <label className="form-label">正面 / 问题</label>
            <input
              className="field"
              value={front}
              ref={frontRef as React.RefObject<HTMLInputElement>}
              onChange={(e) => setFront(e.target.value)}
              onFocus={() => setLastSide('front')}
              onSelect={() => setLastSide('front')}
            />
          </div>
          <div className="form-row">
            <label className="form-label">背面 / 答案</label>
            <textarea
              className="field"
              rows={2}
              value={back}
              ref={backRef}
              onChange={(e) => setBack(e.target.value)}
              onFocus={() => setLastSide('back')}
              onSelect={() => setLastSide('back')}
            />
          </div>
          <div className="form-row">
            <label className="form-label">标记（选中文字后点颜色，之后翻卡一直保留）</label>
            <div className="row" style={{ gap: 6, marginBottom: 6 }}>
              <Btn onClick={() => addMark('y')} title="给选中的文字加黄色高亮">
                <span className="mk mk-y" style={{ padding: '0 6px' }}>高亮</span>
              </Btn>
              <Btn onClick={() => addMark('r')} title="把选中的文字标红">
                <span className="mk mk-r" style={{ padding: '0 6px' }}>标红</span>
              </Btn>
              <span className="muted" style={{ fontSize: 11.5 }}>
                在正面或背面选中文字，再点上面两个按钮即可
              </span>
            </div>
            {(marksOf('front', front).length > 0 || marksOf('back', back).length > 0) && (
              <div className="mk-preview">
                <div>
                  <span className="mk-preview-label">正面</span>
                  <MarkedText text={front} marks={marksOf('front', front)} onRemove={removeMark} />
                </div>
                <div>
                  <span className="mk-preview-label">背面</span>
                  <MarkedText text={back} marks={marksOf('back', back)} onRemove={removeMark} />
                </div>
                <div className="form-hint">点标记可以取消。</div>
              </div>
            )}
          </div>
          <div className="form-hint">
            {'公式写成 $…$（行内）或 $$…$$（单独一行），例如 $EF=\\frac{LVEDV-LVESV}{LVEDV}\\times100\\%$'}
          </div>
        </>
      )}

      {type === 'table' && (
        <>
          <div className="form-row">
            <label className="form-label">表题（可空）</label>
            <input className="field" value={front} onChange={(e) => setFront(e.target.value)} />
          </div>
          <div className="form-row">
            <label className="form-label">列头</label>
            <div className="row" style={{ gap: 6 }}>
              {headers.map((h, i) => (
                <input
                  key={i}
                  className="field"
                  style={{ flex: 1 }}
                  value={h}
                  onChange={(e) => setHeaders(headers.map((x, idx) => (idx === i ? e.target.value : x)))}
                />
              ))}
              <button
                className="icon-btn"
                onClick={() => {
                  setHeaders([...headers, `列 ${headers.length + 1}`])
                  setRows(rows.map((r) => [...r, '']))
                }}
              >
                <Plus size={14} strokeWidth={1.5} />
              </button>
            </div>
          </div>
          <div className="form-row">
            <label className="form-label">内容</label>
            <div className="table-editor">
              {rows.map((r, ri) => (
                <div key={ri} className="row" style={{ gap: 6 }}>
                  {r.map((c, ci) => (
                    <input
                      key={ci}
                      className="field"
                      style={{ flex: 1 }}
                      value={c}
                      onChange={(e) =>
                        setRows(rows.map((row, x) => (x === ri ? row.map((y, z) => (z === ci ? e.target.value : y)) : row)))
                      }
                    />
                  ))}
                  <button className="icon-btn" onClick={() => setRows(rows.filter((_, x) => x !== ri))}>
                    <Trash2 size={13} strokeWidth={1.5} />
                  </button>
                </div>
              ))}
              <Btn onClick={() => setRows([...rows, headers.map(() => '')])}>
                <Plus size={13} strokeWidth={1.5} />
                加一行
              </Btn>
            </div>
          </div>
        </>
      )}

      {type === 'mcq' && (
        <>
          <div className="form-row">
            <label className="form-label">题干</label>
            <input className="field" value={front} onChange={(e) => setFront(e.target.value)} />
          </div>
          {options.map((o, i) => (
            <div key={i} className="row" style={{ gap: 8, marginBottom: 6 }}>
              <button
                className={`chip ${answerIndex === i ? 'active' : ''}`}
                onClick={() => setAnswerIndex(i)}
                title="设为正确答案"
              >
                {String.fromCharCode(65 + i)}
              </button>
              <input
                className="field"
                style={{ flex: 1 }}
                value={o}
                onChange={(e) => setOptions(options.map((x, idx) => (idx === i ? e.target.value : x)))}
              />
            </div>
          ))}
          <div className="form-row">
            <label className="form-label">解析（可空）</label>
            <input className="field" value={explain} onChange={(e) => setExplain(e.target.value)} />
          </div>
        </>
      )}

      {type === 'case' && (
        <>
          <div className="form-row">
            <label className="form-label">病例情境</label>
            <textarea className="field" rows={3} value={vignette} onChange={(e) => setVignette(e.target.value)} />
          </div>
          <div className="form-row">
            <label className="form-label">问题</label>
            <input className="field" value={front} onChange={(e) => setFront(e.target.value)} />
          </div>
          <div className="form-row">
            <label className="form-label">答案</label>
            <textarea className="field" rows={2} value={caseAnswer} onChange={(e) => setCaseAnswer(e.target.value)} />
          </div>
        </>
      )}

      {type === 'image' && (
        <div className="form-row">
          <label className="form-label">图片预览</label>
          {mediaUrl ? (
            <img className="cv-image" src={mediaUrl} alt="" />
          ) : (
            <div className="form-hint">还没有图片，把图片 Ctrl+V 粘到上面的卡型行</div>
          )}
        </div>
      )}

      {type === 'occlusion' && (
        <div className="form-row">
          <label className="form-label">在图上拖框圈选要遮住的区域</label>
          {mediaUrl && mediaId ? (
            <OcclusionEditor mediaUrl={mediaUrl} value={{ ...occ, mediaId }} onChange={setOcc} />
          ) : (
            <div className="form-hint">还没有图片，把图片 Ctrl+V 粘到上面的卡型行</div>
          )}
        </div>
      )}

      {type !== 'occlusion' && (
        <div className="form-row">
          <label className="form-label">例句 / 备注（可空）</label>
          <input className="field" value={example} onChange={(e) => setExample(e.target.value)} />
        </div>
      )}
    </Modal>
  )
}
