import { getDb } from './db'
import { chat, parseJsonLoose, llmStatus } from './llm'

/**
 * 导图：以一张卡为中心，在**它所属的牌组**里找相关卡，按关系远近铺成思维导图。
 *
 * 两段式（先本地、后 AI）：
 *   1. 本地打分：术语实体 + 标签 + 文本重合度（中文 2-gram / 英文词）+ 同来源章节 → 立刻能出图，零成本
 *   2. AI 增强（可选）：把本地 top 候选交给模型重排并给每张卡写一句「为什么相关」，
 *      再把模型给的结果**按 cardId 回本地集合校验**（防幻觉，模型不许凭空加卡）
 */

export interface MapNode {
  cardId: number
  front: string
  back: string
  /** 0 = 中心，越大越远（0~1） */
  distance: number
  relation: string
  /** 依据：命中哪些信号 */
  signals: string[]
  entity: string | null
  tags: string
  lapses: number
}

export interface MindmapResult {
  center: MapNode
  nodes: MapNode[]
  deckId: number
  deckName: string
  /** 扫描了多少张同牌组卡 */
  scanned: number
  method: 'local' | 'ai'
  note: string
}

function keywords(text: string): Set<string> {
  const t = (text || '').toLowerCase()
  const out = new Set<string>()
  for (const w of t.match(/[a-z][a-z0-9-]{2,}/g) || []) out.add(w)
  const cjk = t.replace(/[^\u4e00-\u9fff]/g, '')
  for (let i = 0; i + 2 <= cjk.length; i += 1) out.add(cjk.slice(i, i + 2))
  return out
}

/** 关键词重合度（用较小集合做分母，避免长文本压制短文本） */
function overlap(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0
  let inter = 0
  for (const x of a) if (b.has(x)) inter += 1
  return inter / Math.min(a.size, b.size)
}

function tagSet(tags: string): Set<string> {
  return new Set(
    String(tags || '')
      .split(/[,，、\s/]+/)
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean)
  )
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0
  let inter = 0
  for (const x of a) if (b.has(x)) inter += 1
  return inter / (a.size + b.size - inter)
}

/** 搜索候选卡（导图入口的「选一个」列表） */
export function searchCardsForMap(keyword: string, limit = 20): {
  cardId: number
  front: string
  back: string
  deckId: number
  deckName: string
  lapses: number
}[] {
  const kw = (keyword || '').trim()
  if (!kw) return []
  const db = getDb()
  const like = `%${kw}%`
  return db
    .prepare(
      `SELECT c.id AS cardId, c.front, c.back, c.deck_id AS deckId,
              COALESCE(d.name,'未命名牌组') AS deckName, c.lapses
       FROM cards c LEFT JOIN decks d ON d.id = c.deck_id
       WHERE c.deleted_at IS NULL AND (c.front LIKE ? OR c.back LIKE ? OR c.tags LIKE ?)
       ORDER BY c.lapses DESC, c.id ASC LIMIT ?`
    )
    .all(like, like, like, limit) as any[]
}

export function buildMindmap(centerCardId: number, opts: { maxNodes?: number; useAi?: boolean } = {}): MindmapResult {
  const db = getDb()
  const centerRow = db
    .prepare(
      `SELECT c.id, c.front, c.back, c.deck_id, c.tags, c.entity_id, c.lapses,
              COALESCE(d.name,'未命名牌组') AS deckName
       FROM cards c LEFT JOIN decks d ON d.id = c.deck_id
       WHERE c.id = ? AND c.deleted_at IS NULL`
    )
    .get(centerCardId) as any
  if (!centerRow) throw new Error('找不到这张卡')

  const maxNodes = Math.min(opts.maxNodes ?? 24, 60)
  // 只在**同一牌组**里找（用户明确要求）
  const candidates = db
    .prepare(
      `SELECT id, front, back, tags, entity_id, lapses, COALESCE(source_title,'') AS source_title
       FROM cards
       WHERE deck_id = ? AND id <> ? AND deleted_at IS NULL
       ORDER BY lapses DESC, id ASC LIMIT 300`
    )
    .all(centerRow.deck_id, centerCardId) as any[]

  const centerKw = keywords(`${centerRow.front} ${centerRow.back}`)
  const centerTags = tagSet(centerRow.tags)

  const scored = candidates.map((c) => {
    const kw = keywords(`${c.front} ${c.back}`)
    const kwScore = overlap(centerKw, kw)
    const tagScore = jaccard(centerTags, tagSet(c.tags))
    const sameEntity = !!centerRow.entity_id && c.entity_id === centerRow.entity_id
    let score = 0
    const signals: string[] = []
    if (sameEntity) {
      score += 0.5
      signals.push(`同一个术语实体「${centerRow.entity_id}」`)
    }
    if (tagScore > 0) {
      score += 0.22 * tagScore
      signals.push('标签重合')
    }
    if (kwScore > 0) {
      score += 0.45 * kwScore
      signals.push(`表述重合 ${Math.round(kwScore * 100)}%`)
    }
    const sameSource =
      c.source_title && centerRow.source_title && c.source_title === centerRow.source_title
    if (sameSource) {
      score += 0.08
      signals.push('同一来源章节')
    }
    // 越常错的卡越值得放进图里看一眼
    if (c.lapses >= 3) score += 0.05
    return { raw: c, score: Math.min(1, score), signals }
  })

  const picked = scored
    .filter((x) => x.score > 0.08)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxNodes)

  const center: MapNode = {
    cardId: centerRow.id,
    front: centerRow.front,
    back: centerRow.back,
    distance: 0,
    relation: '中心',
    signals: [],
    entity: centerRow.entity_id || null,
    tags: centerRow.tags || '',
    lapses: centerRow.lapses || 0
  }

  const nodes: MapNode[] = picked.map((x) => ({
    cardId: x.raw.id,
    front: x.raw.front,
    back: x.raw.back,
    // 相关度 → 距离：最强 0.18，最弱 1.0
    distance: Number((1 - x.score * 0.82).toFixed(3)),
    relation: x.signals[0] || '关联',
    signals: x.signals,
    entity: x.raw.entity_id || null,
    tags: x.raw.tags || '',
    lapses: x.raw.lapses || 0
  }))

  const note = nodes.length
    ? ''
    : '这个牌组里没找到与它明显相关的卡。可以先把相关卡片补进同一个牌组，再来看导图。'

  return {
    center,
    nodes,
    deckId: centerRow.deck_id,
    deckName: centerRow.deckName || '未命名牌组',
    scanned: candidates.length,
    method: 'local',
    note
  }
}

/**
 * AI 增强：给导图的节点重排并写「为什么相关」。
 * 铁律：模型只能对**已有的 cardId** 排序与说明，不许添加新卡；返回里过滤掉不存在/不在集合内的 id。
 */
export async function enrichMindmap(map: MindmapResult, limit = 16): Promise<MindmapResult> {
  if (!llmStatus().configured || !map.nodes.length) return map
  const pool = map.nodes.slice(0, limit)
  const allowed = new Set(pool.map((n) => n.cardId))
  try {
    const r = await chat({
      kind: 'mindmap_relations',
      system: [
        '你在帮医学生梳理卡片之间的关系。只能对给定的卡片做两件事：排序（越相关越靠前）和写一句关系说明。',
        '铁律：不许添加给定的卡片之外的任何内容；不许改动卡片文本；说明要具体（说清是同一个药/同一个机制/同一个考点）。',
        '只输出 JSON。'
      ].join('\n'),
      user: [
        `【中心卡】#${map.center.cardId} ${map.center.front}`,
        `         答案：${map.center.back}`,
        '',
        '【候选卡】',
        pool.map((n) => `#${n.cardId} ${n.front}${n.back ? `\n     答案：${n.back}` : ''}`).join('\n'),
        '',
        '只输出 JSON：',
        '{"nodes":[{"cardId": 123, "relation": "一句话说明它和中心卡的关系（12 字以内）"}]}',
        '要求：按相关度从高到低排列，最多 12 条；只能使用上面出现过的 cardId。'
      ].join('\n'),
      scope: `map:${map.center.cardId}`,
      maxTokens: 1200,
      temperature: 0.2
    })
    const j = parseJsonLoose<{ nodes?: { cardId: number; relation?: string }[] }>(r.text)
    const order: number[] = []
    const rel = new Map<number, string>()
    for (const n of Array.isArray(j.nodes) ? j.nodes : []) {
      const id = Number(n.cardId)
      if (!allowed.has(id)) continue // 不在候选集合里的，直接丢弃（防幻觉）
      if (!order.includes(id)) order.push(id)
      if (n.relation?.trim()) rel.set(id, String(n.relation).trim().slice(0, 24))
    }
    if (!order.length) return map

    const rest = map.nodes.filter((n) => !order.includes(n.cardId))
    const reordered = [...order.map((id) => map.nodes.find((n) => n.cardId === id)!), ...rest]
    // 重新按新顺序铺开距离（保持「越靠前越近」）
    const nodes = reordered.map((n, i) => {
      const t = reordered.length > 1 ? i / (reordered.length - 1) : 0
      return {
        ...n,
        relation: rel.get(n.cardId) || n.relation,
        distance: Number((0.18 + t * 0.82).toFixed(3))
      }
    })
    return { ...map, nodes, method: 'ai', note: '' }
  } catch (e: any) {
    return { ...map, note: `（AI 关系说明未生成：${String(e?.message || e).slice(0, 60)}）` }
  }
}

/* ---------------- 关键词为中心的导图 ---------------- */

export interface KeywordMapNode {
  cardId: number
  front: string
  back: string
  /** 0 = 中心，越大越远 */
  distance: number
  score: number
  lapses: number
  /** AI 判定的关系标签（定义/病因/用药…） */
  relation?: string
  /** AI 判定的归类簇（临床表现/治疗/检查…） */
  group?: string
}

export interface KeywordMindmap {
  keyword: string
  nodes: KeywordMapNode[]
  scanned: number
  note: string
}

/**
 * AI 判断每张卡与中心词的关系：距离（0 近 / 1 远）、关系标签、归类簇。
 * 铁律：只对传进来的 cardId 判定，返回里过滤掉不认识的 id。
 */
async function judgeKeywordNodes(
  keyword: string,
  nodes: KeywordMapNode[]
): Promise<Map<number, { distance: number; relation: string; group: string }>> {
  const allowed = new Set(nodes.map((n) => n.cardId))
  const out = new Map<number, { distance: number; relation: string; group: string }>()
  // 一次塞太多会漏判，按 18 张一批跑；全图最多判 120 张，剩下的用本地词频距离
  const BATCH_N = 18
  const MAX_JUDGE = 120
  const total = Math.min(nodes.length, MAX_JUDGE)
  for (let start = 0; start < total; start += BATCH_N) {
    const batch = nodes.slice(start, start + BATCH_N)
    const list = batch.map((n) => ({
      id: n.cardId,
      q: String(n.front || '').slice(0, 60),
      a: String(n.back || '').slice(0, 70)
    }))
    let r
    try {
      r = await chat({
        kind: 'mindmap_rejudge',
        system: '你是知识图谱编辑，负责判断卡片和中心概念的远近。只输出 JSON，不要多余文字。',
        user: `中心概念：${keyword || '（自选卡片）'}

下面是一批复习卡（id / 正面 / 背面摘要）。逐张判断它跟中心概念的关联强度：
- distance：0 到 1。0 = 同一概念或直接定义；0.3 = 同一大类下的并列项；0.6 = 相关但要一步联想；0.9 = 只是沾边。
- relation：4 字以内的关系标签，如"定义""病因""用药""鉴别""并发症""机制"。
- group：2~4 字的归类名，用来把相邻的卡归成一簇，如"临床表现""治疗""检查"。

只输出这种 JSON：{"nodes":[{"id":12,"distance":0.15,"relation":"定义","group":"概述"}]}

卡片：${JSON.stringify(list)}`,
        scope: `rejudge:${keyword}:${start}`,
        maxTokens: 2400,
        temperature: 0.2
      })
    } catch (e: any) {
      // 单批失败不影响其它批；全失败时由调用方提示
      continue
    }
    const data = parseJsonLoose<{ nodes?: any[] }>(r.text)
    const arr = Array.isArray(data?.nodes) ? data!.nodes : Array.isArray(data) ? (data as any[]) : []
    for (const it of arr) {
      const id = Number(it?.id)
      if (!Number.isFinite(id) || !allowed.has(id)) continue // 防模型编 id
      const d = Number(it?.distance)
      out.set(id, {
        distance: Number.isFinite(d) ? Math.round(Math.min(1, Math.max(0, d)) * 100) / 100 : 0.6,
        relation: String(it?.relation || '').slice(0, 12),
        group: String(it?.group || '').slice(0, 8)
      })
    }
  }
  return out
}

/** 把 AI 的判定结果套到节点上，并按距离重排（近的在前） */
function applyJudgement(
  nodes: KeywordMapNode[],
  judged: Map<number, { distance: number; relation: string; group: string }>
): KeywordMapNode[] {
  if (!judged.size) return nodes
  return nodes
    .map((n) => {
      const j = judged.get(n.cardId)
      return j ? { ...n, distance: j.distance, relation: j.relation, group: j.group } : n
    })
    .sort((a, b) => a.distance - b.distance)
}

/** 关键词导图 + AI 语义判断（没配模型时自动退回本地词频排序） */
export async function buildKeywordMapWithAi(
  keyword: string,
  opts: { maxNodes?: number; deckId?: number; cardIds?: number[] } = {}
): Promise<KeywordMindmap> {
  const map = buildMindmapByKeyword(keyword, opts)
  if (!llmStatus().configured || !map.nodes.length) return map
  try {
    const judged = await judgeKeywordNodes(map.keyword, map.nodes)
    if (!judged.size) return map
    return { ...map, nodes: applyJudgement(map.nodes, judged), note: '' }
  } catch (e: any) {
    return { ...map, note: `（AI 关系判断失败，先用词频排序：${String(e?.message || e).slice(0, 50)}）` }
  }
}

/** 用户点「重新判断关系」时调用：只重排已有节点，不增删卡片 */
export async function rejudgeKeywordMap(
  keyword: string,
  nodes: KeywordMapNode[]
): Promise<{ ok: boolean; nodes?: KeywordMapNode[]; count?: number; error?: string }> {
  if (!llmStatus().configured) {
    return { ok: false, error: '还没配置模型接口：到「设置 → 模型接口」填好后才能按语义判断' }
  }
  const list = (Array.isArray(nodes) ? nodes : []).filter((n) => n && n.cardId).slice(0, 60)
  if (!list.length) return { ok: false, error: '这张导图还没有卡片' }
  try {
    const judged = await judgeKeywordNodes(keyword, list)
    return { ok: true, nodes: applyJudgement(list, judged), count: judged.size }
  } catch (e: any) {
    return { ok: false, error: String(e?.message || e) }
  }
}

/**
 * 以**关键词**为中心建导图：在库里找与这个词相关的卡，按相关度分层。
 * 与「以卡为中心」不同，这里不需要先选一张卡——直接给词就出图。
 */
export function buildMindmapByKeyword(
  keyword: string,
  opts: { maxNodes?: number; deckId?: number; cardIds?: number[] } = {}
): KeywordMindmap {
  const kw = (keyword || '').trim()
  const maxNodes = Math.min(opts.maxNodes ?? 18, 60)
  const picked = (opts.cardIds || []).filter((n) => Number.isFinite(n)).slice(0, maxNodes)
  if (!kw && !picked.length) return { keyword: '', nodes: [], scanned: 0, note: '先输入一个关键词' }

  const db = getDb()

  // 手动挑卡：按用户勾的这几张直接成图，不再走关键词匹配
  if (picked.length) {
    const rows = db
      .prepare(
        `SELECT id, front, back, tags, entity_id, lapses FROM cards
         WHERE deleted_at IS NULL AND id IN (${picked.map(() => '?').join(',')})`
      )
      .all(...picked) as any[]
    // 保持用户勾选的顺序，距离按顺序均匀铺开
    const byId = new Map(rows.map((r) => [r.id, r]))
    const ordered = picked.map((id) => byId.get(id)).filter(Boolean) as any[]
    const nodes: KeywordMapNode[] = ordered.map((r, i) => ({
      cardId: r.id,
      front: r.front,
      back: r.back,
      score: Number((1 - i / Math.max(ordered.length, 1) * 0.6).toFixed(2)),
      distance: Number((0.2 + (i / Math.max(ordered.length, 1)) * 0.75).toFixed(3)),
      lapses: r.lapses || 0
    }))
    return {
      keyword: kw || '自选卡片',
      nodes,
      scanned: ordered.length,
      note: nodes.length ? '' : '选中的卡片已经不在了'
    }
  }

  const like = `%${kw}%`
  const where = [`c.deleted_at IS NULL`, `(c.front LIKE ? OR c.back LIKE ? OR c.tags LIKE ?)`]
  const params: any[] = [like, like, like]
  if (opts.deckId) {
    where.push('c.deck_id = ?')
    params.push(opts.deckId)
  }
  const rows = db
    .prepare(
      `SELECT c.id, c.front, c.back, c.tags, c.entity_id, c.lapses
       FROM cards c WHERE ${where.join(' AND ')}
       ORDER BY c.lapses DESC LIMIT 400`
    )
    .all(...params) as any[]

  const lowerKw = kw.toLowerCase()
  const scored = rows
    // Σ 开头的是原书目录式汇总卡，不是知识点，不放进图里
    .filter((r) => !/^\s*[Σ∑]/.test(String(r.front || '')))
    .map((r) => {
      const front = String(r.front || '')
      const back = String(r.back || '')
      const fLow = front.toLowerCase()
      const bLow = back.toLowerCase()
      let score = 0
      if (fLow.startsWith(lowerKw)) score += 0.55
      else if (fLow.includes(lowerKw)) score += 0.42
      else if (bLow.includes(lowerKw)) score += 0.26
      // 关键词在正面出现得越靠前，越像这一卡的主题
      const pos = fLow.indexOf(lowerKw)
      if (pos > 0) score += Math.max(0, 0.12 - pos / 400)
      // 短题干通常是「这个词本身是什么」，相关度更高
      if (front.length <= kw.length + 8) score += 0.12
      if (r.entity_id && String(r.entity_id).includes(kw)) score += 0.15
      if (String(r.tags || '').toLowerCase().includes(lowerKw)) score += 0.1
      if (r.lapses >= 3) score += 0.03
      return { r, score: Math.min(1, score) }
    })
    .filter((x) => x.score > 0.05)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxNodes)

  // 归一化到 0.15~1 的距离
  const top = scored[0]?.score || 1
  const nodes: KeywordMapNode[] = scored.map((x) => ({
    cardId: x.r.id,
    front: x.r.front,
    back: x.r.back,
    score: Number(x.score.toFixed(2)),
    distance: Number((1 - (x.score / top) * 0.8).toFixed(3)),
    lapses: x.r.lapses || 0
  }))

  return {
    keyword: kw,
    nodes,
    scanned: rows.length,
    note: nodes.length ? '' : `没有找到包含「${kw}」的卡片。换个词试试，或者先把相关卡片导进同一个牌组。`
  }
}
