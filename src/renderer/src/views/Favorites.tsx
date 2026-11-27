import { useCallback, useEffect, useState } from 'react'
import { BookOpen, FolderPlus, Pencil, Play, Star, Trash2 } from 'lucide-react'
import type { FavGroup, FavItem } from '../../../shared/types'
import { Btn, Empty, Modal, Panel } from '../components/ui'

/**
 * 收藏页：左边是收藏组，右边是组内的卡片。
 * 组名、增删改都直接落到数据库，没有系统内置组——用户建几个就是几个。
 */
export default function Favorites(props: {
  toast: (text: string, type?: 'info' | 'error') => void
  onPractice: (cardIds: number[]) => void
  onOpenDeck: (deckId: number) => void
  onRefresh: () => Promise<void>
}) {
  const api = window.api
  const [groups, setGroups] = useState<FavGroup[]>([])
  const [activeId, setActiveId] = useState<number | null>(null)
  const [items, setItems] = useState<FavItem[]>([])
  const [loading, setLoading] = useState(true)
  const [modal, setModal] = useState<
    | { type: 'new' }
    | { type: 'rename'; group: FavGroup }
    | { type: 'delete'; group: FavGroup }
    | null
  >(null)
  const [nameInput, setNameInput] = useState('')

  const loadGroups = useCallback(async () => {
    const list = await api.fav.groups()
    setGroups(list)
    setActiveId((prev) => {
      if (prev && list.some((g) => g.id === prev)) return prev
      return list[0]?.id ?? null
    })
    setLoading(false)
  }, [api])

  const loadItems = useCallback(
    async (gid: number | null) => {
      if (!gid) {
        setItems([])
        return
      }
      setItems(await api.fav.items(gid))
    },
    [api]
  )

  useEffect(() => {
    loadGroups()
  }, [loadGroups])

  useEffect(() => {
    loadItems(activeId)
  }, [activeId, loadItems])

  const createGroup = async () => {
    const name = nameInput.trim()
    if (!name) {
      props.toast('给收藏组起个名字', 'error')
      return
    }
    try {
      const g = await api.fav.createGroup(name)
      setModal(null)
      setNameInput('')
      await loadGroups()
      setActiveId(g.id)
      props.toast('收藏组已建好')
    } catch (e: any) {
      props.toast(e?.message || '创建失败', 'error')
    }
  }

  const renameGroup = async () => {
    if (modal?.type !== 'rename') return
    const name = nameInput.trim()
    if (!name) {
      props.toast('名称不能为空', 'error')
      return
    }
    try {
      await api.fav.renameGroup(modal.group.id, name)
      setModal(null)
      setNameInput('')
      await loadGroups()
      props.toast('已改名')
    } catch (e: any) {
      props.toast(e?.message || '改名失败', 'error')
    }
  }

  const deleteGroup = async () => {
    if (modal?.type !== 'delete') return
    try {
      await api.fav.deleteGroup(modal.group.id)
      setModal(null)
      await loadGroups()
      props.toast('收藏组已删除，卡片本身不受影响')
    } catch (e: any) {
      props.toast(e?.message || '删除失败', 'error')
    }
  }

  const removeCard = async (cardId: number) => {
    if (!activeId) return
    await api.fav.removeFromGroup(activeId, [cardId])
    await loadItems(activeId)
    await loadGroups()
    props.toast('已移出收藏组')
  }

  const active = groups.find((g) => g.id === activeId) || null
  const totalCards = groups.reduce((s, g) => s + g.count, 0)

  return (
    <div className="fav-wrap">
      <Panel
        title="收藏组"
        className="fav-groups"
        actions={
          <Btn
            variant="primary"
            onClick={() => {
              setNameInput('')
              setModal({ type: 'new' })
            }}
          >
            <FolderPlus size={14} strokeWidth={1.5} />
            新建
          </Btn>
        }
      >
        {loading ? (
          <Empty text="读取中…" />
        ) : groups.length === 0 ? (
          <Empty
            text="还没有收藏组"
            action={
              <Btn
                onClick={() => {
                  setNameInput('')
                  setModal({ type: 'new' })
                }}
              >
                新建收藏组
              </Btn>
            }
          />
        ) : (
          <div className="fav-glist">
            {groups.map((g) => (
              <button
                key={g.id}
                className={`fav-gitem ${g.id === activeId ? 'active' : ''}`}
                onClick={() => setActiveId(g.id)}
              >
                <span className="fav-gname">
                  <Star size={14} strokeWidth={1.5} />
                  {g.name}
                </span>
                <span className="fav-gcount">{g.count}</span>
              </button>
            ))}
          </div>
        )}
      </Panel>

      <Panel
        title={active ? `${active.name} · ${items.length} 张` : '组内卡片'}
        className="fav-items"
        actions={
          active ? (
            <div className="row" style={{ gap: 8 }}>
              <Btn
                disabled={items.length === 0}
                onClick={() => props.onPractice(items.map((i) => i.card_id))}
              >
                <Play size={13} strokeWidth={1.5} />
                练习这一组
              </Btn>
              <Btn
                onClick={() => {
                  setNameInput(active.name)
                  setModal({ type: 'rename', group: active })
                }}
              >
                <Pencil size={13} strokeWidth={1.5} />
                改名
              </Btn>
              <Btn variant="danger" onClick={() => setModal({ type: 'delete', group: active })}>
                <Trash2 size={13} strokeWidth={1.5} />
                删除
              </Btn>
            </div>
          ) : undefined
        }
      >
        {!active ? (
          <Empty text="先从左边选一个收藏组" hint={`共有 ${groups.length} 个组、${totalCards} 张收藏`} />
        ) : items.length === 0 ? (
          <Empty text="这个组还是空的" />
        ) : (
          <div className="list fav-list">
            {items.map((it) => (
              <div key={it.id} className="list-row">
                <div className="thumb">
                  <BookOpen size={18} strokeWidth={1.5} />
                </div>
                <div className="list-main">
                  <div className="list-title">{it.front}</div>
                  <div className="list-sub">{it.back}</div>
                </div>
                <div className="list-actions">
                  <button
                    className="fav-deck-tag"
                    title={`打开「${it.deck_name}」`}
                    onClick={() => props.onOpenDeck(it.deck_id)}
                  >
                    {it.deck_name}
                  </button>
                  <button className="icon-btn" title="移出收藏组" onClick={() => removeCard(it.card_id)}>
                    <Trash2 size={15} strokeWidth={1.5} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </Panel>

      {modal?.type === 'new' && (
        <Modal
          title="新建收藏组"
          onClose={() => setModal(null)}
          footer={
            <>
              <div className="spacer" />
              <Btn onClick={() => setModal(null)}>取消</Btn>
              <Btn variant="primary" onClick={createGroup}>
                创建
              </Btn>
            </>
          }
        >
          <input
            className="field"
            placeholder="组名，例如「易错的抗生素」"
            value={nameInput}
            onChange={(e) => setNameInput(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && createGroup()}
            autoFocus
          />
        </Modal>
      )}

      {modal?.type === 'rename' && (
        <Modal
          title="重命名收藏组"
          onClose={() => setModal(null)}
          footer={
            <>
              <div className="spacer" />
              <Btn onClick={() => setModal(null)}>取消</Btn>
              <Btn variant="primary" onClick={renameGroup}>
                保存
              </Btn>
            </>
          }
        >
          <input
            className="field"
            value={nameInput}
            onChange={(e) => setNameInput(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && renameGroup()}
            autoFocus
          />
        </Modal>
      )}

      {modal?.type === 'delete' && (
        <Modal
          title="删除收藏组"
          onClose={() => setModal(null)}
          footer={
            <>
              <div className="spacer" />
              <Btn onClick={() => setModal(null)}>取消</Btn>
              <Btn variant="danger" onClick={deleteGroup}>
                删除
              </Btn>
            </>
          }
        >
          <div className="form-hint">
            要删除「{modal.group.name}」吗？组里的 {modal.group.count} 张卡会从收藏中移出，
            <b>卡片本身和复习进度都不受影响</b>。
          </div>
        </Modal>
      )}
    </div>
  )
}
