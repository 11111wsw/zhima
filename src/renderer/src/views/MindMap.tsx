import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, Loader2, Plus, Search, Sparkles, Target } from 'lucide-react'
import { Btn, Empty, Modal, Panel, SearchBox } from '../components/ui'
import CardView from '../components/CardView'
import { FavPicker, FavStar } from '../components/FavPicker'
import type { Card } from '../../../shared/types'

/**
 * 导图：输入一个关键词，把库里和这个词相关的卡按远近铺开。
 * 越靠近中心关系越紧密；点任意节点可以浏览那张卡，返回后仍在导图上。
 * 也可以不用关键词，直接在「加入卡片」里挑几张卡成图。
 */

interface MapNode {
  cardId: number
  front: string
  back: string
  distance: number
  score: number
  lapses: number
  relation?: string
  group?: string
}

const W = 680
const H = 520
const CX = W / 2
const CY = H / 2

/** 选卡弹窗最多一次拉多少张候选 */
const PICK_LIMIT = 300
/** 主进程把 cardIds 截到 maxNodes，这里给足空间，别让勾了 20 张只剩 18 张 */
const PICK_MAX_NODES = 60

export default function MindMap({ toast }: { toast: (t: string, ty?: 'info' | 'error') => void }) {
  const api = window.api
  const [kw, setKw] = useState('')
  const [map, setMap] = useState<{ keyword: string; nodes: MapNode[]; scanned: number; note: string } | null>(null)
  const [building, setBuilding] = useState(false)
  const [judging, setJudging] = useState(false)
  const [selected, setSelected] = useState<MapNode | null>(null)
  const [detailCard, setDetailCard] = useState<Card | null>(null)
  /** 当前详情卡是否已收藏，以及是否要打开收藏选择器 */
  const [favOn, setFavOn] = useState(false)
  const [favOpen, setFavOpen] = useState(false)

  /* ---------------- 选卡弹窗：从这里挑卡加入导图 ---------------- */
  const [pickOpen, setPickOpen] = useState(false)
  const [pickQ, setPickQ] = useState('')
  const [pickCards, setPickCards] = useState<Card[]>([])
  const [pickLoading, setPickLoading] = useState(false)
  const [pickSel, setPickSel] = useState<Set<number>>(new Set())
  /** 真正的「只显示收藏卡片」：只在这里生效 */
  const [pickFavOnly, setPickFavOnly] = useState(false)
  /** 卡 id → 是否在任意收藏组里 */
  const [pickFav, setPickFav] = useState<Record<number, boolean>>({})
  const [pickFavLoading, setPickFavLoading] = useState(false)
  /** 连续输关键词时只认最后一次请求的结果 */
  const pickReq = useRef(0)
  const pickFavReq = useRef(0)

  /** 拉候选卡，并顺手批量问清这批卡各自的收藏状态（一次 IPC，不逐张往返） */
  const loadPickCards = useCallback(
    async (q: string) => {
      const req = ++pickReq.current
      setPickLoading(true)
      try {
        const list = await api.cards.list({ q: q.trim(), limit: PICK_LIMIT })
        if (req !== pickReq.current) return
        setPickCards(list)

        const ids = list.map((c) => c.id)
        const freq = ++pickFavReq.current
        if (!ids.length) {
          setPickFav({})
          setPickFavLoading(false)
          return
        }
        setPickFavLoading(true)
        try {
          const counts = await api.fav.cardFavCounts(ids)
          if (freq !== pickFavReq.current) return
          const marks: Record<number, boolean> = {}
          for (const id of ids) marks[id] = (counts[id] || 0) > 0
          setPickFav(marks)
        } catch {
          // 收藏查询失败不该让整张列表不可用，退回「全部未收藏」
          if (freq === pickFavReq.current) setPickFav({})
        } finally {
          if (freq === pickFavReq.current) setPickFavLoading(false)
        }
      } catch (e: any) {
        if (req === pickReq.current) {
          setPickCards([])
          toast(e?.message || '读取卡片失败', 'error')
        }
      } finally {
        if (req === pickReq.current) setPickLoading(false)
      }
    },
    [api, toast]
  )

  // 弹窗打开时装载候选；打字时稍作防抖，别每敲一个字就全表查一次
  useEffect(() => {
    if (!pickOpen) return
    const timer = setTimeout(() => void loadPickCards(pickQ), pickQ.trim() ? 220 : 0)
    return () => clearTimeout(timer)
  }, [pickOpen, pickQ, loadPickCards])

  /** 关掉弹窗一律清空勾选，下次打开是干净的 */
  const closePick = () => {
    setPickOpen(false)
    setPickSel(new Set())
  }

  const openPick = () => {
    setPickSel(new Set())
    setPickFavOnly(false)
    setPickQ('')
    setPickOpen(true)
  }

  const togglePick = (id: number) => {
    setPickSel((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  /** 勾了「只显示收藏卡片」就只留收藏过的卡 */
  const pickShown = useMemo(
    () => (pickFavOnly ? pickCards.filter((c) => pickFav[c.id]) : pickCards),
    [pickCards, pickFavOnly, pickFav]
  )

  /** 把勾选的卡交给主进程成图，渲染沿用下面那套 map/layout */
  const addPicked = async () => {
    const ids = Array.from(pickSel)
    if (!ids.length) return
    setBuilding(true)
    try {
      const opts = { maxNodes: Math.min(PICK_MAX_NODES, Math.max(18, ids.length)), cardIds: ids }
      const m = await api.mindmap.keyword(kw.trim(), opts)
      setMap(m)
      setSelected(null)
      setDetailCard(null)
      closePick()
      if (m.note) toast(m.note)
    } catch (e: any) {
      toast(e?.message || '加入导图失败', 'error')
    } finally {
      setBuilding(false)
    }
  }

  const build = async (word?: string) => {
    const k = (word ?? kw).trim()
    if (!k) return
    setBuilding(true)
    setSelected(null)
    setDetailCard(null)
    try {
      const m = await api.mindmap.keyword(k, { maxNodes: 18 })
      setMap(m)
      if (m.note) toast(m.note)
    } catch (e: any) {
      toast(e?.message || '生成失败', 'error')
    } finally {
      setBuilding(false)
    }
  }

  /** 让模型重新判断现有节点跟关键词的远近，重排一次（不重新选卡） */
  const rejudge = async () => {
    if (!map || judging) return
    setJudging(true)
    try {
      const r = await api.mindmap.rejudge(map.keyword, map.nodes)
      if (!r.ok || !r.nodes) {
        toast(r.error || 'AI 重判失败', 'error')
        return
      }
      setMap({ ...map, nodes: r.nodes })
      setSelected(null)
      setDetailCard(null)
      toast(`已重判 ${r.count ?? r.nodes.length} 张卡的关系`)
    } catch (e: any) {
      toast(e?.message || 'AI 重判失败', 'error')
    } finally {
      setJudging(false)
    }
  }

  const openNode = async (n: MapNode) => {
    setSelected(n)
    setFavOpen(false)
    // 只取这一张，别为了看一张卡把全库五千张拉进渲染进程
    const [card, gs] = await Promise.all([api.cards.get(n.cardId), api.fav.cardGroups(n.cardId)])
    setDetailCard(card || null)
    setFavOn(gs.length > 0)
  }

  const shownNodes = useMemo(() => map?.nodes ?? [], [map])

  // 拖动过的节点位置（按「关键词|cardId」记在本地），退出再进来还是你摆的样子
  const [dragPos, setDragPos] = useState<Record<number, { x: number; y: number }>>({})
  const dragRef = useRef<{ id: number; dx: number; dy: number } | null>(null)
  // 拖动过就别再触发「点开卡片」
  const movedRef = useRef(false)
  const svgRef = useRef<SVGSVGElement | null>(null)

  const posKey = (keyword: string, cardId: number) => `zhima.mm.pos:${keyword}|${cardId}`

  // 换关键词时把该关键词下拖过的位置读回来
  useEffect(() => {
    if (!map) {
      setDragPos({})
      return
    }
    const next: Record<number, { x: number; y: number }> = {}
    for (const n of map.nodes) {
      try {
        const raw = window.localStorage.getItem(posKey(map.keyword, n.cardId))
        if (raw) {
          const p = JSON.parse(raw)
          if (Number.isFinite(p?.x) && Number.isFinite(p?.y)) next[n.cardId] = { x: p.x, y: p.y }
        }
      } catch {
        /* 坏数据就当没拖过 */
      }
    }
    setDragPos(next)
  }, [map])

  const toSvgPoint = (e: { clientX: number; clientY: number }) => {
    const svg = svgRef.current
    if (!svg) return { x: 0, y: 0 }
    const r = svg.getBoundingClientRect()
    return { x: ((e.clientX - r.left) / r.width) * W, y: ((e.clientY - r.top) / r.height) * H }
  }

  useEffect(() => {
    const move = (e: PointerEvent) => {
      const d = dragRef.current
      if (!d || !map) return
      movedRef.current = true
      const p = toSvgPoint(e)
      const nx = Math.max(20, Math.min(W - 20, p.x - d.dx))
      const ny = Math.max(20, Math.min(H - 20, p.y - d.dy))
      setDragPos((prev) => ({ ...prev, [d.id]: { x: nx, y: ny } }))
    }
    const up = () => {
      const d = dragRef.current
      if (d && map) {
        const p = dragPos[d.id]
        if (p) window.localStorage.setItem(posKey(map.keyword, d.id), JSON.stringify(p))
      }
      dragRef.current = null
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
  }, [map, dragPos])

  /** 导出：把当前 SVG 序列化；PNG 再画到 canvas 上 */
  const download = (blob: Blob, name: string) => {
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = name
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 2000)
  }

  const svgMarkup = () => {
    const svg = svgRef.current
    if (!svg) return ''
    const clone = svg.cloneNode(true) as SVGSVGElement
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
    clone.setAttribute('width', String(W))
    clone.setAttribute('height', String(H))
    const style = document.createElementNS('http://www.w3.org/2000/svg', 'style')
    style.textContent = `
      .mindmap-svg { background: #14161a; }
      .mm-ring { fill: none; stroke: rgba(255,255,255,.08); stroke-dasharray: 3 5; }
      .mm-link { stroke: rgba(255,255,255,.16); stroke-width: 1; }
      .mm-link.active { stroke: rgba(120,170,255,.9); stroke-width: 1.6; }
      .mm-dot { fill: #8fb4ff; }
      .mm-dot.bad { fill: #ff8f8f; }
      .mm-label { fill: #cfd6e4; font-size: 13px; font-family: system-ui, "Microsoft YaHei", sans-serif; }
      .mm-label.active { fill: #ffffff; }
      .mm-hub { fill: #2a3550; stroke: #6f8fd6; stroke-width: 1.5; }
      .mm-hub-text { fill: #eaf0ff; font-size: 15px; font-weight: 600; font-family: system-ui, "Microsoft YaHei", sans-serif; }
    `
    clone.insertBefore(style, clone.firstChild)
    return new XMLSerializer().serializeToString(clone)
  }

  const exportSvg = () => {
    const s = svgMarkup()
    if (!s || !map) return
    download(new Blob([s], { type: 'image/svg+xml;charset=utf-8' }), `导图-${map.keyword}.svg`)
  }

  const exportPng = () => {
    const s = svgMarkup()
    if (!s || !map) return
    const img = new Image()
    img.onload = () => {
      const scale = 2
      const c = document.createElement('canvas')
      c.width = W * scale
      c.height = H * scale
      const ctx = c.getContext('2d')
      if (!ctx) return
      ctx.fillStyle = '#14161a'
      ctx.fillRect(0, 0, c.width, c.height)
      ctx.drawImage(img, 0, 0, c.width, c.height)
      c.toBlob((b) => b && download(b, `导图-${map.keyword}.png`), 'image/png')
    }
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(s)}`
  }

  const exportJson = () => {
    if (!map) return
    const data = {
      keyword: map.keyword,
      nodes: map.nodes.map((n) => ({
        cardId: n.cardId,
        front: n.front,
        distance: n.distance,
        relation: n.relation || '',
        group: n.group || '',
        ...(dragPos[n.cardId] ? { pos: dragPos[n.cardId] } : {})
      }))
    }
    download(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), `导图-${map.keyword}.json`)
  }

  /** 同心圆布局：按 distance 分层，每层均分角度，标签按左右半圆与上下端分开 */
  const layout = useMemo(() => {
    if (!shownNodes.length) return []
    const rings = [0.34, 0.63, 0.9]
    const perRing = [6, 8, 10]
    const byRing: MapNode[][] = [[], [], []]
    for (const n of shownNodes) {
      const i = n.distance <= 0.45 ? 0 : n.distance <= 0.72 ? 1 : 2
      byRing[i].push(n)
    }
    for (let i = 0; i < 2; i += 1) {
      while (byRing[i].length > perRing[i]) {
        const moved = byRing[i].pop()
        if (moved) byRing[i + 1].push(moved)
      }
    }
    const out: {
      n: MapNode
      x: number
      y: number
      r: number
      anchor: 'start' | 'end' | 'middle'
      dx: number
      dy: number
      label: string
    }[] = []
    byRing.forEach((list, ri) => {
      const radius = rings[ri] * Math.min(CX, CY) * 0.92
      list.forEach((n, i) => {
        const angle = (Math.PI * 2 * i) / Math.max(1, list.length) - Math.PI / 2 + ri * 0.22
        const x = CX + Math.cos(angle) * radius
        const y = CY + Math.sin(angle) * radius
        const cos = Math.cos(angle)
        const sin = Math.sin(angle)
        const anchor: 'start' | 'end' | 'middle' = Math.abs(cos) < 0.3 ? 'middle' : cos > 0 ? 'start' : 'end'
        const dotR = 7 - ri * 1.2
        // 标签要完全避开圆点：左右侧让出「半径 + 间距」，上下侧整行挪到点的外面
        const dx = anchor === 'start' ? dotR + 9 : anchor === 'end' ? -(dotR + 9) : 0
        const dy = anchor === 'middle' ? (sin < 0 ? -(dotR + 9) : dotR + 17) : 4
        // 按这一侧还剩多少宽度决定字数，避免标签被画布边缘切掉
        const CH = 12.5 // 13px 字号下中英混排的保守单字宽
        const avail =
          anchor === 'start' ? W - 6 - (x + dx) : anchor === 'end' ? x + dx - 6 : Math.min(x, W - x) * 2 - 12
        const maxChars = Math.max(5, Math.floor(avail / CH))
        const label = n.front.length > maxChars ? `${n.front.slice(0, maxChars - 1)}…` : n.front
        out.push({ n, x, y, r: dotR, anchor, dx, dy, label })
      })
    })
    return out
  }, [shownNodes])

  return (
    <Panel
      title={map ? `导图 · ${map.keyword}` : '导图'}
      actions={
        map ? (
          <>
            <Btn onClick={openPick} disabled={building}>
              <Plus size={13} strokeWidth={1.5} />
              加入卡片
            </Btn>
            <Btn onClick={rejudge} disabled={building || judging} title="让模型重新判断每张卡与关键词的远近和关系">
              {judging ? <Loader2 size={13} strokeWidth={1.5} /> : <Sparkles size={13} strokeWidth={1.5} />}
              {judging ? '重判中…' : '重新判断关系'}
            </Btn>
            <Btn onClick={exportPng} title="导出当前导图为 PNG 图片">
              导出 PNG
            </Btn>
            <Btn onClick={exportSvg} title="导出当前导图为 SVG 矢量图">
              导出 SVG
            </Btn>
            <Btn onClick={exportJson} title="导出节点数据（含关系与位置）">
              导出 JSON
            </Btn>
            <Btn
              onClick={() => {
                setMap(null)
                setSelected(null)
                setDetailCard(null)
              }}
            >
              <Search size={13} strokeWidth={1.5} />
              换个关键词
            </Btn>
          </>
        ) : null
      }
    >
      {!map && (
        <>
          <div className="form-hint">
            输入一个关键词，库内相关的卡片会按关联度分环排开，越靠近中心关系越近。
            也可以点「加入卡片」直接挑卡成图。
          </div>
          <div className="row" style={{ gap: 8 }}>
            <input
              className="field"
              placeholder="输入关键词…"
              value={kw}
              onChange={(e) => setKw(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && build()}
            />
            <Btn variant="primary" onClick={() => build()} disabled={building || !kw.trim()}>
              {building ? <Loader2 size={14} strokeWidth={1.5} /> : <Search size={14} strokeWidth={1.5} />}
              生成导图
            </Btn>
            <Btn onClick={openPick} disabled={building}>
              <Plus size={14} strokeWidth={1.5} />
              加入卡片
            </Btn>
          </div>
        </>
      )}

      {map && (
        <div className="mindmap-wrap">
          <div className="mindmap-canvas">
            <svg viewBox={`0 0 ${W} ${H}`} className="mindmap-svg" ref={svgRef}>
              {[0.34, 0.63, 0.9].map((t, i) => (
                <circle key={i} cx={CX} cy={CY} r={t * Math.min(CX, CY) * 0.92} className="mm-ring" />
              ))}
              {layout.map(({ n, x, y }) => {
                const p = dragPos[n.cardId] || { x, y }
                return (
                  <line
                    key={`l${n.cardId}`}
                    x1={CX}
                    y1={CY}
                    x2={p.x}
                    y2={p.y}
                    className={`mm-link ${selected?.cardId === n.cardId ? 'active' : ''}`}
                  />
                )
              })}
              {/* 先画圆点，再画文字：保证「字」永远压在「点」上面，不会被盖住 */}
              {layout.map(({ n, x, y, r }) => {
                const p = dragPos[n.cardId] || { x, y }
                return (
                  <g
                    key={n.cardId}
                    className={`mm-node ${selected?.cardId === n.cardId ? 'active' : ''}`}
                    style={{ cursor: 'grab' }}
                    onPointerDown={(e) => {
                      const q = toSvgPoint(e)
                      movedRef.current = false
      dragRef.current = { id: n.cardId, dx: q.x - p.x, dy: q.y - p.y }
                      ;(e.currentTarget as SVGGElement).setPointerCapture?.(e.pointerId)
                    }}
                    onClick={() => {
                      if (movedRef.current) return
                      openNode(n)
                    }}
                  >
                    <circle cx={p.x} cy={p.y} r={r} className={n.lapses >= 3 ? 'mm-dot bad' : 'mm-dot'} />
                  </g>
                )
              })}
              {layout.map(({ n, x, y, anchor, dx, dy, label }) => {
                const p = dragPos[n.cardId] || { x, y }
                return (
                  <text
                    key={`t${n.cardId}`}
                    x={p.x + dx}
                    y={p.y + dy}
                    textAnchor={anchor}
                    className={`mm-label ${selected?.cardId === n.cardId ? 'active' : ''}`}
                    style={{ cursor: 'grab' }}
                    onPointerDown={(e) => {
                      const q = toSvgPoint(e)
                      dragRef.current = { id: n.cardId, dx: q.x - p.x, dy: q.y - p.y }
                      ;(e.currentTarget as SVGTextElement).setPointerCapture?.(e.pointerId)
                    }}
                    onClick={() => {
                      if (movedRef.current) return
                      openNode(n)
                    }}
                  >
                    {label}
                  </text>
                )
              })}
              {/* 中心：关键词本身 */}
              <g className="mm-node center">
                <circle cx={CX} cy={CY} r={36} className="mm-hub" />
                <text x={CX} y={CY + 5} textAnchor="middle" className="mm-hub-text">
                  {map.keyword.length > 6 ? `${map.keyword.slice(0, 6)}…` : map.keyword}
                </text>
              </g>
            </svg>
          </div>

          <div className="mindmap-side">
            <div className="mm-head">
              <Target size={13} strokeWidth={1.5} /> {shownNodes.length} 张相关卡
            </div>
            <div className="mm-list">
              {shownNodes.map((n) => (
                <button
                  key={n.cardId}
                  className={`mm-item ${selected?.cardId === n.cardId ? 'active' : ''}`}
                  onClick={() => openNode(n)}
                >
                  <span className="mm-item-title">{n.front}</span>
                </button>
              ))}
              {!shownNodes.length && <Empty text={map.note || '没有找到相关的卡'} />}
            </div>
          </div>
        </div>
      )}

      {selected && (
        <div className="mm-detail">
          <div className="mm-detail-head">
            <Btn
              onClick={() => {
                setSelected(null)
                setDetailCard(null)
                setFavOpen(false)
              }}
            >
              <ArrowLeft size={14} strokeWidth={1.5} />
              返回导图
            </Btn>
            <div className="spacer" />
            {detailCard && (
              <div className="row" style={{ gap: 8 }}>
                <FavStar active={favOn} onClick={() => setFavOpen(true)} />
                <Btn variant="ghost" onClick={() => setFavOpen(true)}>
                  {favOn ? '已收藏' : '收藏这张卡'}
                </Btn>
              </div>
            )}
          </div>
          {detailCard ? <CardView card={detailCard} revealed /> : <Empty text="正在读取卡片…" />}
        </div>
      )}

      {favOpen && detailCard && (
        <FavPicker
          cardId={detailCard.id}
          cardFront={detailCard.front}
          onClose={() => setFavOpen(false)}
          toast={toast}
          onChanged={async () => {
            const gs = await api.fav.cardGroups(detailCard.id)
            setFavOn(gs.length > 0)
          }}
        />
      )}

      {pickOpen && (
        <Modal
          title="加入卡片"
          width={640}
          onClose={closePick}
          footer={
            <>
              <span className="mm-pick-count">已选 {pickSel.size} 张</span>
              <div className="spacer" />
              <Btn onClick={closePick}>取消</Btn>
              <Btn variant="primary" onClick={addPicked} disabled={!pickSel.size || building}>
                {building ? <Loader2 size={14} strokeWidth={1.5} /> : <Plus size={14} strokeWidth={1.5} />}
                加入导图
              </Btn>
            </>
          }
        >
          <SearchBox value={pickQ} onChange={setPickQ} placeholder="按正面 / 背面搜索…" />
          <div className="row">
            <label className="mm-fav-check">
              <input
                type="checkbox"
                checked={pickFavOnly}
                onChange={(e) => setPickFavOnly(e.target.checked)}
              />
              只显示收藏卡片
            </label>
            <div className="spacer" />
            <span className="mm-pick-hint">
              {pickLoading ? '读取中…' : pickFavOnly && pickFavLoading ? '统计收藏…' : `共 ${pickShown.length} 张`}
            </span>
          </div>
          <div className="mm-pick-list">
            {pickShown.map((c) => {
              const on = pickSel.has(c.id)
              return (
                <button
                  key={c.id}
                  className={`mm-pick-row ${on ? 'active' : ''}`}
                  onClick={() => togglePick(c.id)}
                  title={on ? '点一下取消选择' : '点一下选中'}
                >
                  <span className="mm-pick-box" aria-hidden>
                    {on ? '✓' : ''}
                  </span>
                  <span className="mm-pick-main">
                    <span className="mm-pick-front">{c.front}</span>
                    {c.back ? <span className="mm-pick-back">{c.back}</span> : null}
                  </span>
                </button>
              )
            })}
            {!pickLoading && !pickShown.length && (
              <Empty
                text={
                  pickFavOnly
                    ? pickFavLoading
                      ? '正在统计收藏…'
                      : '这些卡里没有收藏过的'
                    : pickQ.trim()
                      ? '没有匹配的卡片'
                      : '库里还没有卡片'
                }
              />
            )}
          </div>
        </Modal>
      )}
    </Panel>
  )
}
