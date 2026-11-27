import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, ImagePlus, Loader2, X } from 'lucide-react'
import type { Deck, Detection } from '../../../shared/types'

/** 上次保存到哪个卡组，下次唤出浮窗默认还选它 */
const DECK_KEY = 'zhima.quick.deck'

export default function QuickCapture() {
  const api = window.api
  const [text, setText] = useState('')
  const [template, setTemplate] = useState('plain')
  const [fields, setFields] = useState<Record<string, string>>({ front: '', back: '' })
  const [detection, setDetection] = useState<Detection | null>(null)
  const [saving, setSaving] = useState(false)
  const [hint, setHint] = useState('')
  const [fieldsDirty, setFieldsDirty] = useState(false)
  const [decks, setDecks] = useState<Deck[]>([])
  const [deckId, setDeckId] = useState('')
  const [newDeck, setNewDeck] = useState(false)
  const [newDeckName, setNewDeckName] = useState('')
  const [media, setMedia] = useState<{ id: number; url: string; bytes: number } | null>(null)
  const taRef = useRef<HTMLTextAreaElement | null>(null)
  const detectTimer = useRef<number | null>(null)

  const deck = decks.find((d) => String(d.id) === deckId) || null

  useEffect(() => {
    taRef.current?.focus()
    const off = api.quick.onFocus(() => taRef.current?.focus())
    return off
  }, [api])

  useEffect(() => {
    api.decks
      .list()
      .then((list) => {
        setDecks(list)
        const last = window.localStorage.getItem(DECK_KEY) || ''
        // 上次用的卡组被删了就退回第一个，下拉框不留空
        setDeckId(list.some((d) => String(d.id) === last) ? last : list[0] ? String(list[0].id) : '')
      })
      .catch(() => undefined)
  }, [api])

  const applyDetection = useCallback((d: Detection) => {
    setDetection(d)
    setTemplate(d.template)
    // 用户手动改过字段就不再覆盖，避免"改到一半被自动判定刷掉"
    setFields((prev) => (fieldsDirty ? prev : d.fields))
    setHint(d.reason)
  }, [fieldsDirty])

  const detectNow = useCallback(
    async (value: string) => {
      if (!value.trim()) {
        setDetection(null)
        setHint('')
        return
      }
      const d = await api.inbox.detect(value)
      applyDetection(d)
    },
    [api, applyDetection]
  )

  /** 选卡组后记住选择；空值（没有卡组）不写 */
  const pickDeck = (id: string) => {
    setDeckId(id)
    if (id) window.localStorage.setItem(DECK_KEY, id)
  }

  /** 下拉里的「＋ 新建卡组…」：就地建一个，建完直接选中 */
  const createDeck = async () => {
    const name = newDeckName.trim()
    if (!name) return
    try {
      const d = await api.decks.create(name)
      setDecks((prev) => [...prev, d])
      pickDeck(String(d.id))
      setNewDeck(false)
      setNewDeckName('')
      setHint(`已新建卡组「${name}」`)
    } catch (e: any) {
      setHint(e?.message || '新建卡组失败')
    }
  }

  const handlePaste = async (e: React.ClipboardEvent) => {
    const items = Array.from(e.clipboardData.items)
    const imageItem = items.find((i) => i.type.startsWith('image/'))
    if (imageItem) {
      e.preventDefault()
      const file = imageItem.getAsFile()
      if (!file) return
      setHint('正在处理图片…')
      const buf = new Uint8Array(await file.arrayBuffer())
      const saved = await api.media.saveImage(buf, 'clipboard')
      const url = (await api.media.dataUrl(saved.id)) || ''
      setMedia({ id: saved.id, url, bytes: saved.bytes })
      setTemplate('plain')
      setFields((f) => ({ ...f, front: f.front || '图片卡', back: f.back || '' }))
      setDetection(null)
      setHint(`图片已归一：${saved.width}×${saved.height}，${(saved.bytes / 1024).toFixed(0)} KB`)
      return
    }
    const plain = e.clipboardData.getData('text/plain')
    if (plain && plain.trim()) {
      // 让默认粘贴先落进 textarea，再基于最终内容判定
      setTimeout(() => {
        const value = plain
        setText(value)
        detectNow(value)
      }, 0)
    }
  }

  const save = async () => {
    if (saving) return
    // 只填了正面或背面也算有内容，不再要求必须填上面的原文框
    const hasFields = !!(fields.front?.trim() || fields.back?.trim())
    if (!text.trim() && !hasFields && !media) return
    setSaving(true)
    try {
      const flat = text.replace(/\s+/g, ' ').trim()
      const payloadFields = { ...fields }
      if (!payloadFields.front?.trim()) {
        payloadFields.front = flat.split(/[。！？!?\n]/)[0]?.slice(0, 60) || flat.slice(0, 60)
      }
      if (!payloadFields.back?.trim()) payloadFields.back = flat
      // raw 优先用原文；没填原文就用「正面\n背面」拼出来，去掉空行并 trim
      const raw =
        text.trim() ||
        [payloadFields.front, payloadFields.back]
          .map((s) => (s || '').trim())
          .filter(Boolean)
          .join('\n')
      // 只填了背面时，正面至少用 raw 兜底，避免建出没有正面的卡
      if (!payloadFields.front?.trim()) payloadFields.front = raw.slice(0, 60)
      if (deck) {
        // 选了卡组就直接建卡，deckId 一并提交
        await api.cards.create({
          deckId: deck.id,
          front: payloadFields.front,
          back: payloadFields.back,
          cardType: template,
          payload: { template, fields: payloadFields },
          mediaId: media?.id ?? null
        })
      } else {
        // 一个卡组都没有时退回收件箱，别让人白写
        await api.inbox.create({
          raw,
          template,
          fields: payloadFields,
          mediaId: media?.id ?? null,
          kind: media ? 'image' : 'text'
        })
      }
      setText('')
      setFields({ front: '', back: '' })
      setFieldsDirty(false)
      setMedia(null)
      setDetection(null)
      setHint(deck ? `已保存到「${deck.name}」` : '已收入收件箱')
      // 让提示先闪一下，再关窗（关闭只走 Esc / 保存 / 右上角三条路）
      window.setTimeout(() => {
        api.quick.hide()
      }, 320)
    } catch (e: any) {
      setHint(e?.message || '保存失败')
    } finally {
      setSaving(false)
    }
  }

  const saveRef = useRef(save)
  saveRef.current = save

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        api.quick.hide()
        return
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault()
        saveRef.current()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [api])

  return (
    <div className="quick">
      <div className="quick-head">
        <span className="quick-title">快速收集</span>
        <span className="quick-sub">Ctrl+Enter 保存 · Esc 关闭</span>
        <div className="spacer" />
        <button className="icon-btn" onClick={() => api.quick.hide()} title="关闭">
          <X size={16} strokeWidth={1.5} />
        </button>
      </div>

      <div className="quick-body">
        <textarea
          ref={taRef}
          className="quick-input"
          placeholder="粘贴或输入一句原文…（支持直接 Ctrl+V 贴图）"
          value={text}
          onChange={(e) => { const v = e.target.value; setText(v); if (detectTimer.current) window.clearTimeout(detectTimer.current); detectTimer.current = window.setTimeout(() => detectNow(v), 400) }}
          onPaste={handlePaste}
          onBlur={() => text.trim() && detectNow(text)}
        />

        {/* 卡片直接落到选中的卡组；记住上次的选择 */}
        <div className="quick-templates">
          <span style={{ fontSize: 12, color: 'var(--muted)' }}>保存到</span>
          <select
            className="field"
            style={{ height: 28, width: 'auto', minWidth: 150, maxWidth: 260, padding: '0 8px' }}
            value={newDeck ? '__new__' : deckId}
            onChange={(e) => {
              if (e.target.value === '__new__') {
                setNewDeck(true)
                return
              }
              pickDeck(e.target.value)
            }}
            title="选择卡片保存到哪个牌组"
          >
            {decks.length === 0 && <option value="">（还没有牌组，将存入收件箱）</option>}
            {decks.map((d) => (
              <option key={d.id} value={String(d.id)}>
                {d.name}
                {typeof d.card_count === 'number' ? `（${d.card_count}）` : ''}
              </option>
            ))}
            <option value="__new__">＋ 新建卡组…</option>
          </select>
          {newDeck && (
            <span className="row" style={{ gap: 4 }}>
              <input
                className="field"
                style={{ height: 28, width: 130, padding: '0 8px' }}
                placeholder="新卡组名"
                autoFocus
                value={newDeckName}
                onChange={(e) => setNewDeckName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') createDeck()
                  if (e.key === 'Escape') {
                    setNewDeck(false)
                    setNewDeckName('')
                  }
                }}
              />
              <button className="sec-mini" onClick={createDeck}>
                建
              </button>
            </span>
          )}
          {detection && (
            <span className="tag primary" style={{ marginLeft: 4 }}>
              自动判定：{detection.confidence === 'high' ? '高置信' : '低置信'}
            </span>
          )}
        </div>

        <div className="quick-fields">
          <label className="quick-field">
            <span>正面 / 问题</span>
            <input
              className="field"
              placeholder="问题 / 名字"
              value={fields.front || ''}
              onChange={(e) => { setFieldsDirty(true); setFields({ ...fields, front: e.target.value }) }}
            />
          </label>
          <label className="quick-field">
            <span>背面 / 答案</span>
            <textarea
              className="field"
              rows={2}
              placeholder="答案 / 定义 / 相关用法"
              value={fields.back || ''}
              onChange={(e) => { setFieldsDirty(true); setFields({ ...fields, back: e.target.value }) }}
            />
          </label>
          {fields.unit !== undefined && (
            <div className="row" style={{ gap: 8 }}>
              <label className="quick-field" style={{ flex: 1 }}>
                <span>数值</span>
                <input className="field" value={fields.value || ''} readOnly />
              </label>
              <label className="quick-field" style={{ flex: 1 }}>
                <span>单位</span>
                <input className="field" value={fields.unit || ''} readOnly />
              </label>
            </div>
          )}
        </div>

        {media && (
          <div className="quick-media">
            <img src={media.url} alt="粘贴的图" />
            <div className="quick-media-meta">
              <span>{media.bytes ? `${(media.bytes / 1024).toFixed(0)} KB` : ''}</span>
              <button className="icon-btn" title="移除图片" onClick={() => setMedia(null)}>
                移除
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="quick-foot">
        <span className="quick-hint">{hint || 'Ctrl+Enter 保存'}</span>
        <div className="spacer" />
        <button
          className="btn primary"
          onClick={save}
          disabled={saving || (!text.trim() && !fields.front?.trim() && !fields.back?.trim() && !media)}
        >
          {saving ? <Loader2 size={14} strokeWidth={1.5} /> : <Check size={14} strokeWidth={1.5} />}
          保存
        </button>
      </div>
    </div>
  )
}
