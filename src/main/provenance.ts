import { getDb } from './db'
import { chat, parseJsonLoose, llmStatus, LlmError } from './llm'

/**
 * X1 出处反驳：每张卡回到来源原文找证据句。
 *   - 找不到 → verdict = unsupported，标红「无出处，疑似幻觉」
 *   - 铁律：引用必须能点开原文验证；找不到就说找不到，不编造
 *
 * 两种模式：
 *   local（默认，零网络）：在卡片的来源页 ±1 页文本里做子串匹配，命中即算有出处
 *   ai（需要已接入模型）：按**页**批量，一次给模型「这一页原文 + 这一页的所有卡片」，
 *       再把模型给的引用拿回原文核对——对不上就降级，防「看起来很真」的假引用
 */

export type Verdict = 'supported' | 'partial' | 'unsupported' | 'unchecked'

export interface EvidenceItem {
  quoted: string
  page: number
  /** 在原文里的字符区间（本地匹配才有） */
  offset?: [number, number]
  /** ai 模式下是否通过了原文核对 */
  verified?: boolean
}

export interface CardVerdict {
  cardId: number
  verdict: Verdict
  evidence: EvidenceItem[]
  reason: string
  method: 'local' | 'ai'
  checkedAt: number
}

/** 高风险卡：含数字、或含"首选/禁忌/禁用/最常见/最典型"——这类必须逐条核对，不许抽样 */
export function isHighRisk(text: string): boolean {
  return /\d/.test(text) || /首选|禁忌|禁用|慎用|最常见|最典型|一线|首选药/.test(text)
}

function normalize(s: string): string {
  return (s || '')
    .replace(/\s+/g, '')
    .replace(/[，。；：、（）()【】\[\]"'“”‘’·,.;:!?！？]/g, '')
    .toLowerCase()
}

/** 最长公共子串长度（用于判断引用是否真的出自原文） */
function lcsLen(a: string, b: string): number {
  if (!a || !b) return 0
  const m = a.length
  const n = b.length
  let prev = new Array(n + 1).fill(0)
  let best = 0
  for (let i = 1; i <= m; i += 1) {
    const cur = new Array(n + 1).fill(0)
    for (let j = 1; j <= n; j += 1) {
      if (a[i - 1] === b[j - 1]) {
        cur[j] = prev[j - 1] + 1
        if (cur[j] > best) best = cur[j]
      }
    }
    prev = cur
  }
  return best
}

/** 把卡片背面切成可用于匹配的片段（去掉过短的碎片） */
function fragments(text: string): string[] {
  return (text || '')
    .split(/[。；;!?！？\n]|(?<=[a-z])\.\s/)
    .map((x) => x.trim())
    .filter((x) => normalize(x).length >= 6)
    .slice(0, 8)
}

export interface VerifyOptions {
  /** 'auto' = 接入了就先用 ai、失败回落 local；'local' 强制本地 */
  mode?: 'auto' | 'local'
  /** 只核对高风险卡（AI 模式下的成本控制） */
  highRiskOnly?: boolean
  /** 普通卡抽样比例（AI 模式下默认 0.1） */
  sampleRate?: number
}

/** 单卡核对（本地匹配 + 可选 AI 增强） */
export async function verifyCard(cardId: number, opts: VerifyOptions = {}): Promise<CardVerdict> {
  const db = getDb()
  const card = db
    .prepare(
      `SELECT c.id, c.front, c.back, c.source_pdf_id, c.source_page, c.source_title
       FROM cards c WHERE c.id = ? AND c.deleted_at IS NULL`
    )
    .get(cardId) as any
  if (!card) return save({ cardId, verdict: 'unchecked', evidence: [], reason: '卡片不存在或已删除', method: 'local', checkedAt: Date.now() })

  const text = `${card.front || ''} ${card.back || ''}`

  // 没有来源锚定：不是「幻觉」，而是「未绑定原文」，如实标注
  if (!card.source_pdf_id || !card.source_page) {
    return save({
      cardId,
      verdict: 'unchecked',
      evidence: [],
      reason: '这张卡没有绑定原文页码，无法核对出处（可以在卡里补上来源页）',
      method: 'local',
      checkedAt: Date.now()
    })
  }

  const local = localCheck(card)

  const wantAi = opts.mode !== 'local' && llmStatus().configured
  const shouldAi = wantAi && (!opts.highRiskOnly || isHighRisk(text))
  if (shouldAi) {
    try {
      const ai = await aiCheck(card, local)
      if (ai) return save(ai)
    } catch (e) {
      // AI 不可用/超预算 → 回落本地，不阻塞
      const reason = e instanceof LlmError ? e.message : String((e as any)?.message || e)
      return save({ ...local, reason: `${local.reason}（AI 核对未完成：${reason}）` })
    }
  }
  return save(local)
}

/** 本地核对：来源页 ±1 页文本里找引用 */
function localCheck(card: any): CardVerdict {
  const db = getDb()
  const pages = db
    .prepare(
      `SELECT page_no, text FROM pdf_pages WHERE pdf_id = ? AND page_no BETWEEN ? AND ? ORDER BY page_no`
    )
    .all(card.source_pdf_id, Math.max(1, card.source_page - 1), card.source_page + 1) as any[]
  const hay = pages.map((p) => ({ page: p.page_no, norm: normalize(p.text), raw: String(p.text || '') }))
  if (!hay.length) {
    return {
      cardId: card.id,
      verdict: 'unchecked',
      evidence: [],
      reason: '原文文件里找不到对应页（可能原文已被移除）',
      method: 'local',
      checkedAt: Date.now()
    }
  }

  const back = String(card.back || '')
  const frs = fragments(back)
  const evidence: EvidenceItem[] = []
  let hits = 0
  for (const f of frs) {
    const nf = normalize(f)
    if (nf.length < 6) continue
    let best = { len: 0, page: 0, offset: [0, 0] as [number, number] }
    for (const p of hay) {
      // 用整句做最长公共子串；对长文本截窗避免 O(n*m)
      const idx = p.norm.indexOf(nf.slice(0, 24))
      if (idx >= 0) {
        best = { len: nf.length, page: p.page, offset: [idx, idx + nf.length] }
        break
      }
      const l = lcsLen(nf, p.norm.slice(0, 4000))
      if (l > best.len) best = { len: l, page: p.page, offset: [0, l] }
    }
    // 命中判定：至少有 12 个连续字符或覆盖该片段 55% 以上
    if (best.len >= 12 || best.len >= nf.length * 0.55) {
      hits += 1
      evidence.push({ quoted: f.slice(0, 200), page: best.page, offset: best.offset })
    }
  }

  if (!frs.length) {
    return {
      cardId: card.id,
      verdict: 'partial',
      evidence: [],
      reason: '这张卡背面太短，无法核对出处（建议补全答案再核对）',
      method: 'local',
      checkedAt: Date.now()
    }
  }

  const ratio = hits / frs.length
  const verdict: Verdict = hits === 0 ? 'unsupported' : ratio >= 0.6 ? 'supported' : 'partial'
  const reason =
    verdict === 'supported'
      ? `在原文第 ${[...new Set(evidence.map((e) => e.page))].join('、')} 页找到 ${hits} 处对应表述`
      : verdict === 'partial'
        ? `只找到 ${hits}/${frs.length} 处对应表述，其余部分在原文对应页里没找到`
        : `在原文第 ${Math.max(1, card.source_page - 1)}–${card.source_page + 1} 页里没有找到这张卡的表述，疑似幻觉或页码绑错`
  return { cardId: card.id, verdict, evidence, reason, method: 'local', checkedAt: Date.now() }
}

/**
 * AI 核对：把**这一页的原文**和**这一页的所有卡片**一次性交给模型，
 * 再把模型给出的引用拿回原文核对——对不上的引用一律降级，防假引用。
 */
async function aiCheck(card: any, local: CardVerdict): Promise<CardVerdict | null> {
  const db = getDb()
  const page = db
    .prepare('SELECT text FROM pdf_pages WHERE pdf_id = ? AND page_no = ?')
    .get(card.source_pdf_id, card.source_page) as any
  const sourceText = String(page?.text || '').slice(0, 6000)
  if (!sourceText.trim()) return null

  const sys =
    '你是医学教材的出处核对员。只判断卡片内容能否在给定原文里找到支持。' +
    '严格输出 JSON，不要任何解释文字。找不到就如实说找不到，绝不编造引用。'
  const user = [
    `【原文 · 第 ${card.source_page} 页】`,
    sourceText,
    '',
    '【待核对卡片】',
    `card_id: ${card.id}`,
    `正面: ${card.front}`,
    `背面: ${card.back}`,
    '',
    '请只输出如下 JSON：',
    '{"verdict":"supported|partial|unsupported","evidence":[{"quoted":"原文里的一句原话"}],"reason":"一句话说明"}',
    '要求：verdict=unsupported 时 evidence 必须为空数组；quoted 必须是原文里逐字出现的句子。'
  ].join('\n')

  const r = await chat({
    kind: 'x1_verify',
    system: sys,
    user,
    scope: `card#${card.id} p${card.source_page}`,
    maxTokens: 800,
    temperature: 0
  })
  const parsed = parseJsonLoose<{ verdict: Verdict; evidence?: { quoted: string }[]; reason?: string }>(r.text)
  const rawEvidence = Array.isArray(parsed.evidence) ? parsed.evidence.slice(0, 5) : []

  // 关键一步：把模型给的引用拿回原文核对
  const normSrc = normalize(sourceText)
  const verified: EvidenceItem[] = []
  for (const e of rawEvidence) {
    const q = String(e?.quoted || '').trim()
    if (!q) continue
    const nq = normalize(q)
    const ok = nq.length >= 8 && normSrc.includes(nq.slice(0, 16))
    verified.push({ quoted: q.slice(0, 200), page: card.source_page, verified: ok })
  }

  const anyUnverified = verified.some((e) => !e.verified)
  let verdict = parsed.verdict || 'unsupported'
  let reason = String(parsed.reason || '').slice(0, 300)
  if (verdict === 'supported' && (verified.length === 0 || anyUnverified)) {
    verdict = 'partial'
    reason = `${reason}（模型给的引用有 ${verified.filter((e) => !e.verified).length} 条无法在原文逐字定位，已降级）`
  }
  if (!['supported', 'partial', 'unsupported'].includes(verdict)) verdict = local.verdict
  if (!reason) reason = local.reason

  return { cardId: card.id, verdict, evidence: verified, reason, method: 'ai', checkedAt: Date.now() }
}

function save(v: CardVerdict): CardVerdict {
  const db = getDb()
  db.prepare(
    `INSERT INTO card_verdicts (card_id, verdict, evidence, reason, method, checked_at)
     VALUES (?,?,?,?,?,?)
     ON CONFLICT(card_id) DO UPDATE SET
       verdict = excluded.verdict, evidence = excluded.evidence, reason = excluded.reason,
       method = excluded.method, checked_at = excluded.checked_at`
  ).run(v.cardId, v.verdict, JSON.stringify(v.evidence), v.reason, v.method, v.checkedAt)
  return v
}

/**
 * 批量核对一个牌组。
 * 成本控制（AI 模式）：只对高风险卡逐条核对，普通卡按 sampleRate 抽样（默认 10%）。
 */
export async function verifyDeck(
  deckId: number,
  opts: VerifyOptions = {}
): Promise<{ checked: number; skipped: number; byVerdict: Record<string, number> }> {
  const db = getDb()
  const cards = db
    .prepare(
      `SELECT id, front, back FROM cards
       WHERE deck_id = ? AND deleted_at IS NULL AND trim(COALESCE(back,'')) <> ''
       ORDER BY id`
    )
    .all(deckId) as any[]
  const useAi = opts.mode !== 'local' && llmStatus().configured
  const sampleRate = opts.sampleRate ?? 0.1
  let checked = 0
  let skipped = 0
  const byVerdict: Record<string, number> = { supported: 0, partial: 0, unsupported: 0, unchecked: 0 }

  for (const c of cards) {
    const high = isHighRisk(`${c.front} ${c.back}`)
    if (useAi && !high && Math.random() > sampleRate) {
      skipped += 1
      continue
    }
    const v = await verifyCard(c.id, { ...opts, highRiskOnly: false })
    byVerdict[v.verdict] = (byVerdict[v.verdict] || 0) + 1
    checked += 1
  }
  return { checked, skipped, byVerdict }
}

/** 查某个牌组的核对结果（供列表打标） */
export function deckVerdicts(deckId: number): Record<number, CardVerdict> {
  const db = getDb()
  const rows = db
    .prepare(
      `SELECT v.card_id, v.verdict, v.evidence, v.reason, v.method, v.checked_at
       FROM card_verdicts v JOIN cards c ON c.id = v.card_id
       WHERE c.deck_id = ? AND c.deleted_at IS NULL`
    )
    .all(deckId) as any[]
  const out: Record<number, CardVerdict> = {}
  for (const r of rows) {
    out[r.card_id] = {
      cardId: r.card_id,
      verdict: r.verdict,
      evidence: (() => {
        try {
          return JSON.parse(r.evidence || '[]')
        } catch {
          return []
        }
      })(),
      reason: r.reason,
      method: r.method,
      checkedAt: r.checked_at
    }
  }
  return out
}

/** 全库「疑似幻觉」清单：无出处且绑定了原文页的卡 */
export function unsupportedCards(limit = 200): { cardId: number; front: string; reason: string; deckId: number }[] {
  const db = getDb()
  return db
    .prepare(
      `SELECT v.card_id AS cardId, c.front, v.reason, c.deck_id AS deckId
       FROM card_verdicts v JOIN cards c ON c.id = v.card_id
       WHERE v.verdict = 'unsupported' AND c.deleted_at IS NULL
       ORDER BY v.checked_at DESC LIMIT ?`
    )
    .all(limit) as any[]
}

/** 定位一条引文在原文的位置，供界面「点开验证」 */
export function locateQuote(cardId: number, quoted: string): { page: number; text: string; offset: [number, number] } | null {
  const db = getDb()
  const card = db.prepare('SELECT source_pdf_id, source_page FROM cards WHERE id = ?').get(cardId) as any
  if (!card?.source_pdf_id) return null
  const nq = normalize(quoted)
  const pages = db
    .prepare('SELECT page_no, text FROM pdf_pages WHERE pdf_id = ? AND page_no BETWEEN ? AND ?')
    .all(card.source_pdf_id, Math.max(1, (card.source_page || 1) - 3), (card.source_page || 1) + 3) as any[]
  for (const p of pages) {
    const norm = normalize(String(p.text || ''))
    const i = norm.indexOf(nq.slice(0, 16))
    if (i >= 0) return { page: p.page_no, text: String(p.text), offset: [i, i + nq.length] }
  }
  return null
}
