import { useCallback, useEffect, useState } from 'react'
import { Check, Plus, Star, X } from 'lucide-react'
import type { FavGroup } from '../../../shared/types'
import { Btn } from './ui'

/**
 * 收藏选择器：给某张卡勾选要放进哪些收藏组。
 * 牌组列表和导图详情共用，保证两处行为一致。
 */
export function FavPicker(props: {
  cardId: number
  cardFront?: string
  onClose: () => void
  toast: (text: string, type?: 'info' | 'error') => void
  onChanged?: () => void
}) {
  const api = window.api
  const [groups, setGroups] = useState<FavGroup[]>([])
  const [picked, setPicked] = useState<Set<number>>(new Set())
  const [newName, setNewName] = useState('')
  const [adding, setAdding] = useState(false)
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    const [gs, mine] = await Promise.all([api.fav.groups(), api.fav.cardGroups(props.cardId)])
    setGroups(gs)
    setPicked(new Set(mine))
  }, [api, props.cardId])

  useEffect(() => {
    load()
  }, [load])

  const toggle = (id: number) => {
    setPicked((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const createAndPick = async () => {
    const name = newName.trim()
    if (!name) return
    setAdding(true)
    try {
      const g = await api.fav.createGroup(name)
      setNewName('')
      setGroups((prev) => [...prev, g])
      setPicked((prev) => new Set([...prev, g.id]))
    } catch (e: any) {
      props.toast(e?.message || '新建失败', 'error')
    } finally {
      setAdding(false)
    }
  }

  const save = async () => {
    setSaving(true)
    try {
      await api.fav.setCardGroups(props.cardId, [...picked])
      props.toast(picked.size ? `已收藏到 ${picked.size} 个组` : '已取消收藏')
      props.onChanged?.()
      props.onClose()
    } catch (e: any) {
      props.toast(e?.message || '保存失败', 'error')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="r-modal-mask" onMouseDown={props.onClose}>
      <div className="r-modal" style={{ width: 420 }} onMouseDown={(e) => e.stopPropagation()}>
        <div className="r-modal-head">
          <span>收藏这张卡</span>
          <div className="spacer" />
          <button className="icon-btn" onClick={props.onClose}>
            <X size={15} strokeWidth={1.5} />
          </button>
        </div>

        {props.cardFront && <div className="fav-pick-front">{props.cardFront}</div>}

        <div className="fav-pick-list">
          {groups.length === 0 && <div className="form-hint">还没有收藏组，先在下面建一个</div>}
          {groups.map((g) => {
            const on = picked.has(g.id)
            return (
              <button key={g.id} className={`fav-pick-row ${on ? 'on' : ''}`} onClick={() => toggle(g.id)}>
                <span className={`fav-check ${on ? 'on' : ''}`}>{on ? <Check size={12} strokeWidth={2.5} /> : null}</span>
                <span className="fav-pick-name">{g.name}</span>
                <span className="fav-pick-count">{g.count}</span>
              </button>
            )
          })}
        </div>

        <div className="fav-pick-new">
          <input
            className="field"
            placeholder="新建收藏组…"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && createAndPick()}
          />
          <button className="icon-btn" title="新建并选中" disabled={adding || !newName.trim()} onClick={createAndPick}>
            <Plus size={15} strokeWidth={1.5} />
          </button>
        </div>

        <div className="r-modal-foot">
          <span className="form-hint" style={{ marginRight: 'auto' }}>
            <Star size={12} strokeWidth={1.5} /> 已选 {picked.size} 个组
          </span>
          <Btn onClick={props.onClose}>取消</Btn>
          <Btn variant="primary" onClick={save} disabled={saving}>
            {saving ? '保存中…' : '保存'}
          </Btn>
        </div>
      </div>
    </div>
  )
}

/** 星标按钮：亮表示已被收藏 */
export function FavStar(props: {
  active: boolean
  onClick: () => void
  title?: string
}) {
  return (
    <button
      className={`icon-btn ${props.active ? 'fav-star-on' : ''}`}
      title={props.title || (props.active ? '已收藏' : '收藏')}
      onClick={(e) => {
        e.stopPropagation()
        props.onClick()
      }}
    >
      <Star size={15} strokeWidth={1.5} fill={props.active ? 'currentColor' : 'none'} />
    </button>
  )
}
