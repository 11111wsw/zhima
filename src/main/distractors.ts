import { getDb } from './db'
import { inferFieldKind } from './rootcause'

/**
 * X3 干扰项工厂：把一张事实卡转成一道单选题（1 正确 + 3 干扰）。
 *
 * 数据来源铁律（包内要求）：
 *   干扰项不许凭空编药名 / 数字。优先取**库内其他卡片**的内容（同 entity 或同字段类型的卡），
 *   库内素材不够时，只允许对本卡已出现的要素做**有规则的错位变换**（数量级 / 途径 / 分级 / 时限），
 *   并在字段里标明来源（sourceCardId + kind），便于人工核对。
 *
 * 其他硬约束：
 *   - 正确答案位置随机，不许固定在第 1 项
 *   - 每条干扰项带「为什么错」，只在解析里显示
 *   - 不出「以上都对 / 以上都不对」
 *   - 一张卡最多派生一道题
 */

export type DistractorKind =
  | 'dose_order'      // 剂量错数量级
  | 'route_swap'      // 给药途径偷换
  | 'contra_swap'     // 禁忌证张冠李戴
  | 'peer_drug'       // 同类药互换
  | 'stage_shift'     // 分级/分期错位
  | 'duration_shift'  // 时限/疗程错位
  | 'library_peer'    // 直接取自库内同类卡

const KIND_LABEL: Record<DistractorKind, string> = {
  dose_order: '剂量错数量级',
  route_swap: '给药途径偷换',
  contra_swap: '禁忌张冠李戴',
  peer_drug: '同类药互换',
  stage_shift: '分级分期错位',
  duration_shift: '时限疗程错位',
  library_peer: '库内同类卡内容'
}

const ROUTES = ['静推', '静脉滴注', '口服', '肌注', '皮下注射', '舌下含服', '吸入', '外用']

export interface McqOption {
  text: string
  correct: boolean
  kind?: DistractorKind
  /** 干扰项来源：库内卡片 id，或本卡 id（表示由本卡要素变换而来） */
  sourceCardId?: number
  /** 为什么错（只在解析里显示） */
  why?: string
}

export interface GeneratedMcq {
  cardId: number
  question: string
  options: McqOption[]
  answerIndex: number
  explain: string
  /** 用到了哪些类别的干扰项 */
  kinds: DistractorKind[]
  /** 库内来源卡的 id 列表（不含本卡） */
  librarySourceIds: number[]
  /** 是否因库内素材不足而使用了「本卡要素变换」 */
  usedSelfTransform: boolean
}

function pick<T>(arr: T[], n: number): T[] {
  const copy = [...arr]
  const out: T[] = []
  while (out.length < n && copy.length) {
    out.push(copy.splice(Math.floor(Math.random() * copy.length), 1)[0])
  }
  return out
}

/** 找出卡片里的「数量+单位」片段 */
function doseMatches(text: string): { full: string; num: number; unit: string }[] {
  const out: { full: string; num: number; unit: string }[] = []
  const re = /(\d+(?:\.\d+)?)\s*(mg|g|ml|mL|μg|ug|IU|U|mmol|mEq|片|粒|支|滴)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) out.push({ full: m[0], num: Number(m[1]), unit: m[2] })
  return out
}

function routeIn(text: string): string | null {
  return ROUTES.find((r) => text.includes(r)) || null
}

function stageIn(text: string): string | null {
  const re = /(Child-Pugh\s*[ABC]|NYHA\s*[ⅠⅡⅢⅣIV]{1,3}|Killip\s*[ⅠⅡⅢⅣIV]{1,3}|[ⅠⅡⅢⅣIV]{1,3}\s*级|[ABC]\s*级)/i
  const m = text.match(re)
  return m ? m[0] : null
}

function durationIn(text: string): { full: string; num: number; unit: string } | null {
  const m = text.match(/(\d+(?:\.\d+)?)\s*(天|周|个月|月|小时|分钟|年)/)
  if (!m) return null
  return { full: m[0], num: Number(m[1]), unit: m[2] }
}

function shiftDose(d: { num: number; unit: string }): string {
  // 医学里最常考的就是差一个数量级
  const up = d.num * 10
  const down = d.num / 10
  const useUp = d.num >= 1 && up <= 9999 && Math.random() > 0.3
  const v = useUp ? up : down
  return `${Number.isInteger(v) ? v : v.toFixed(2).replace(/\.?0+$/, '')}${d.unit}`
}

function shiftStage(s: string): string | null {
  const romans = ['Ⅰ', 'Ⅱ', 'Ⅲ', 'Ⅳ']
  for (let i = 0; i < romans.length; i += 1) {
    if (s.includes(romans[i]) && i + 1 < romans.length) return s.replace(romans[i], romans[i + 1])
  }
  const letters = ['A', 'B', 'C']
  for (let i = 0; i < letters.length; i += 1) {
    if (new RegExp(`${letters[i]}\\b`).test(s) && i + 1 < letters.length) {
      return s.replace(new RegExp(`${letters[i]}\\b`), letters[i + 1])
    }
  }
  return null
}

/** 从库内找同类卡（同 entity 优先，其次同字段类型），作为干扰项素材 */
function libraryPeers(cardId: number, entityId: string | null, fieldKind: string, limit = 12): any[] {
  const db = getDb()
  const rows = db
    .prepare(
      `SELECT id, front, back, entity_id, COALESCE(payload,'') AS payload
       FROM cards
       WHERE id <> ? AND deleted_at IS NULL AND card_type = 'basic' AND trim(COALESCE(back,'')) <> ''
       ORDER BY (CASE WHEN entity_id = ? AND entity_id <> '' THEN 0 ELSE 1 END),
                ABS(id - ?) ASC
       LIMIT ?`
    )
    .all(cardId, entityId || '', cardId, limit * 4) as any[]
  return rows
    .filter((r) => {
      if (r.entity_id && entityId && r.entity_id === entityId) return true
      return inferFieldKind(r) === fieldKind
    })
    .slice(0, limit)
}

/**
 * 生成一道单选题。库里同类素材不足时，允许对本卡要素做规则变换（会如实标注）。
 */
export function generateMcq(cardId: number): GeneratedMcq | { error: string } {
  const db = getDb()
  const card = db
    .prepare('SELECT id, front, back, example, entity_id, payload, card_type FROM cards WHERE id = ? AND deleted_at IS NULL')
    .get(cardId) as any
  if (!card) return { error: '卡片不存在或已删除' }
  if ((card.card_type || 'basic') !== 'basic') return { error: '目前只对「文本」卡出选择题' }

  const answer = String(card.back || '').trim()
  if (answer.length < 2) return { error: '这张卡背面为空，先补上答案再出题' }
  const fieldKind = inferFieldKind(card)
  const peers = libraryPeers(cardId, card.entity_id, fieldKind)

  const options: McqOption[] = [{ text: answer, correct: true }]
  const kinds: DistractorKind[] = []
  const librarySourceIds: number[] = []
  let usedSelfTransform = false

  const contradict = (t: string) =>
    options.some((o) => o.text.replace(/\s/g, '') === t.replace(/\s/g, '')) || !t.trim()

  // 库内同类卡的「要素池」：优先用库内卡里的真实剂量 / 途径 / 分级 / 时限来构造干扰项，
  // 这样干扰项的内容来自牌库而不是凭空生成（包内的数据来源铁律）。
  const peerDosePool = peers.flatMap((p) =>
    doseMatches(String(p.back || '')).map((d) => ({ text: d.full, from: p.id }))
  )
  const peerRoutePool = peers.flatMap((p) => {
    const r = routeIn(String(p.back || ''))
    return r ? [{ text: r, from: p.id }] : []
  })
  const peerStagePool = peers.flatMap((p) => {
    const st = stageIn(String(p.back || ''))
    return st ? [{ text: st, from: p.id }] : []
  })
  const peerDurationPool = peers.flatMap((p) => {
    const d = durationIn(String(p.back || ''))
    return d ? [{ text: d.full, from: p.id }] : []
  })

  // ① 剂量错数量级
  const doses = doseMatches(answer)
  if (doses.length && options.length < 4) {
    const d = doses[0]
    // 先从库内同类卡里取一个真实剂量（不同数值优先），取不到才用规则变换
    const peerPick = pick(
      peerDosePool.filter((x) => x.text !== d.full),
      1
    )[0]
    const wrongDose = peerPick ? peerPick.text : shiftDose(d)
    const wrong = answer.replace(d.full, wrongDose)
    if (!contradict(wrong)) {
      options.push({
        text: wrong,
        correct: false,
        kind: 'dose_order',
        sourceCardId: peerPick ? peerPick.from : card.id,
        why: peerPick
          ? `剂量 ${wrongDose} 来自库内另一张卡（#${peerPick.from}），那是另一个药的用量`
          : `把 ${d.full} 改成 ${wrongDose}，差一个数量级——剂量差十倍在临床上完全不同`
      })
      kinds.push('dose_order')
      if (peerPick) librarySourceIds.push(peerPick.from)
      else usedSelfTransform = true
    }
  }

  // ② 给药途径偷换
  const route = routeIn(answer)
  if (route && options.length < 4) {
    const peerPick = pick(
      peerRoutePool.filter((x) => x.text !== route),
      1
    )[0]
    const alt = peerPick
      ? peerPick.text
      : pick(
          ROUTES.filter((r) => r !== route),
          1
        )[0]
    const wrong = answer.replace(route, alt)
    if (!contradict(wrong)) {
      options.push({
        text: wrong,
        correct: false,
        kind: 'route_swap',
        sourceCardId: peerPick ? peerPick.from : card.id,
        why: peerPick
          ? `${alt} 是库内另一张卡（#${peerPick.from}）的给药途径，套到这张药上就是偷换途径`
          : `${route} 换成 ${alt} 会改变起效速度与生物利用度，不是同一件事`
      })
      kinds.push('route_swap')
      if (peerPick) librarySourceIds.push(peerPick.from)
      else usedSelfTransform = true
    }
  }

  // ③ 分级/分期错位
  const stage = stageIn(answer)
  if (stage && options.length < 4) {
    const peerPick = pick(
      peerStagePool.filter((x) => x.text !== stage),
      1
    )[0]
    const shifted = peerPick ? peerPick.text : shiftStage(stage)
    if (shifted) {
      const wrong = answer.replace(stage, shifted)
      if (!contradict(wrong)) {
        options.push({
          text: wrong,
          correct: false,
          kind: 'stage_shift',
          sourceCardId: peerPick ? peerPick.from : card.id,
          why: peerPick
            ? `${shifted} 是库内另一张卡（#${peerPick.from}）的分级，串档是最常见的失分点`
            : `${stage} 与 ${shifted} 的处理原则不同，串档是最常见的失分点`
        })
        kinds.push('stage_shift')
        if (peerPick) librarySourceIds.push(peerPick.from)
        else usedSelfTransform = true
      }
    }
  }

  // ④ 时限/疗程错位
  const dur = durationIn(answer)
  if (dur && options.length < 4) {
    const peerPick = pick(
      peerDurationPool.filter((x) => x.text !== dur.full),
      1
    )[0]
    const wrongDur = peerPick ? peerPick.text : `${dur.num * 2}${dur.unit}`
    const wrong = answer.replace(dur.full, wrongDur)
    if (!contradict(wrong)) {
      options.push({
        text: wrong,
        correct: false,
        kind: 'duration_shift',
        sourceCardId: peerPick ? peerPick.from : card.id,
        why: peerPick
          ? `疗程 ${wrongDur} 来自库内另一张卡（#${peerPick.from}），时间窗变了`
          : `疗程从 ${dur.num}${dur.unit} 改成 ${wrongDur}，时间窗变了`
      })
      kinds.push('duration_shift')
      if (peerPick) librarySourceIds.push(peerPick.from)
      else usedSelfTransform = true
    }
  }

  // ⑤ 库内同类卡内容（最优先的素材来源，包里要求干扰项来自库内卡片）
  for (const p of pick(peers, peers.length)) {
    if (options.length >= 4) break
    const text = String(p.back || '').trim().slice(0, 300)
    if (contradict(text)) continue
    options.push({
      text,
      correct: false,
      kind: 'library_peer',
      sourceCardId: p.id,
      why: `这句来自库内另一张卡（#${p.id}「${String(p.front).slice(0, 20)}」），答它说明张冠李戴了`
    })
    kinds.push('library_peer')
    librarySourceIds.push(p.id)
  }

  if (options.length < 4) {
    return {
      error: `库里可用的同类素材不够（只凑出 ${options.length} 个选项）。先多攒几张同类卡，或给这张卡补上剂量 / 途径 / 分级这类要素。`
    }
  }

  // 正确答案位置随机
  const shuffled = pick(options, 4)
  const answerIndex = shuffled.findIndex((o) => o.correct)

  const explain = [
    `正确答案：${String.fromCharCode(65 + answerIndex)}. ${shuffled[answerIndex].text}`,
    ...shuffled
      .map((o, i) => (o.correct ? null : `${String.fromCharCode(65 + i)} 为什么错：${o.why || KIND_LABEL[o.kind!]}`))
      .filter(Boolean)
  ].join('\n')

  return {
    cardId: card.id,
    question: String(card.front || '').trim(),
    options: shuffled,
    answerIndex,
    explain,
    kinds: [...new Set(kinds)],
    librarySourceIds: [...new Set(librarySourceIds)],
    usedSelfTransform
  }
}

/** 把生成的选择题落到建议表（进 inbox 走 T1 过审，不直接入库） */
export function saveMcqToInbox(cardId: number): { ok: boolean; id?: number; error?: string } {
  const g = generateMcq(cardId)
  if ('error' in g) return { ok: false, error: g.error }
  const db = getDb()
  const now = Date.now()
  const payload = {
    question: g.question,
    options: g.options.map((o) => o.text),
    answerIndex: g.answerIndex,
    explain: g.explain,
    fromCardId: cardId,
    kinds: g.kinds,
    sourceCardIds: g.librarySourceIds
  }
  const r = db
    .prepare(
      `INSERT INTO inbox_items
        (raw_text, kind, detected_type, template, fields, media_id, status, risk_flags, entity_id,
         source_pdf_id, source_page, source_quote, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    )
    .run(
      `${g.question}（由 #${cardId} 派生）`,
      'text',
      'mcq',
      'mcq',
      JSON.stringify(payload),
      null,
      'pending',
      '[]',
      null,
      null,
      null,
      g.explain,
      now,
      now
    )
  return { ok: true, id: Number(r.lastInsertRowid) }
}
