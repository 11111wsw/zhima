import { getDb } from './db'
import { captureCard, recordChange } from './versions'

export const LEECH_THRESHOLD = 8

export type LeechKind = 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'unknown'

export interface Diagnosis {
  kind: LeechKind
  title: string
  advice: string
  rewrites?: string[]
}

const UNIT_RE = /(mg|g|μg|ug|ml|mL|L|mmol|mol|%|次|分|h|小时|天|d|mmHg|U|IU|cm|kg)/

/** 规则诊断：判断这张卡属于哪一类“坏卡”，责任在卡不在人 */
export function diagnose(card: any): Diagnosis {
  const front = String(card.front || '')
  const back = String(card.back || '')
  const text = `${front} ${back}`
  let payload: any = {}
  try {
    payload = JSON.parse(card.payload || '{}')
  } catch {
    payload = {}
  }

  if ((card.card_type === 'occlusion' || payload.regions) && (payload.regions?.length || 0) > 6) {
    return {
      kind: 'F',
      title: '遮挡太多',
      advice: `这张图上有 ${payload.regions.length} 个遮罩，一次记不住。建议拆成 2~3 张，每张 3~4 个区域。`
    }
  }
  if (front.length + back.length > 120) {
    return {
      kind: 'A',
      title: '信息量过大',
      advice: `正反面合计 ${front.length + back.length} 字，建议拆成 2~3 张，每张只留一个考点。`,
      rewrites: splitSuggestions(text)
    }
  }
  const q = (front.match(/[？?]/g) || []).length
  const connectors = (front.match(/和|以及|与/g) || []).length
  if (q >= 2 || (connectors >= 2 && front.length < 60)) {
    return {
      kind: 'B',
      title: '一卡多问',
      advice: '题干里塞了不止一个考点。建议拆开，每张只问一件事。',
      rewrites: splitSuggestions(front)
    }
  }
  if (/(不属于|除外|不正确|不包括|错误的是|以下哪项错)/.test(front)) {
    return {
      kind: 'C',
      title: '否定式题干',
      advice: '否定式题干容易记反。建议改成正面提问，或把“除外”放到答案里。',
      rewrites: positiveRewrites(front)
    }
  }
  if (front.trim().length < 8 || /^[A-Za-z0-9\-\s/]+$/.test(front.trim())) {
    return {
      kind: 'D',
      title: '缺少语境',
      advice: '题干太短或全是缩写，脱离上下文就不知道在问什么。建议补一句限定（章节/部位/人群）。'
    }
  }
  if (/\d/.test(text) && !UNIT_RE.test(text)) {
    return {
      kind: 'E',
      title: '数值无单位',
      advice: '出现了数字但没有单位，复习时无法核对。建议补上单位与给药途径。'
    }
  }
  return { kind: 'unknown', title: '原因不明', advice: '规则没能判定，建议直接重写题干，把它写得具体一点。' }
}

function splitSuggestions(text: string): string[] {
  const parts = text
    .split(/[；;]|[。]/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4)
  if (parts.length <= 1) return []
  return parts.slice(0, 3).map((p) => (p.length > 40 ? `${p.slice(0, 40)}…` : p))
}

function positiveRewrites(front: string): string[] {
  const cleaned = front
    .replace(/不属于|不包括|除外|不正确|错误的是|以下哪项错/g, '属于')
    .replace(/[？?]+$/, '')
    .trim()
  const out = [`${cleaned}？（正面提问）`]
  const m = /下列|以下/.exec(front)
  if (m) out.push(front.replace(/不属于|不包括|除外|不正确|错误的是/g, '').trim())
  return out
}

/** 评分后调用：达到阈值就打上 leech 标记（不自动暂停，只是移出队列） */
export function maybeMarkLeech(cardId: number): boolean {
  const db = getDb()
  const card = db.prepare('SELECT * FROM cards WHERE id = ?').get(cardId) as any
  if (!card || card.leech) return false
  if ((card.lapses || 0) < LEECH_THRESHOLD) return false
  const diag = diagnose(card)
  const history = safeHistory(card.leech_history)
  history.push({ at: Date.now(), action: 'mark', reason: diag.kind, lapses: card.lapses })
  db.prepare('UPDATE cards SET leech = 1, leech_since = ?, leech_reason = ?, leech_history = ? WHERE id = ?').run(
    Date.now(),
    `${diag.kind}:${diag.title}`,
    JSON.stringify(history),
    cardId
  )
  return true
}

function safeHistory(text: string): any[] {
  try {
    const v = JSON.parse(text || '[]')
    return Array.isArray(v) ? v : []
  } catch {
    return []
  }
}

export function listLeech(): any[] {
  const db = getDb()
  const rows = db.prepare('SELECT * FROM cards WHERE leech = 1 AND deleted_at IS NULL ORDER BY lapses DESC').all() as any[]
  return rows.map((r) => {
    const diag = diagnose(r)
    let history: any[] = []
    try {
      history = JSON.parse(r.leech_history || '[]')
    } catch {
      history = []
    }
    return {
      ...r,
      diagnosis: diag,
      history,
      nodeNames: (
        db
          .prepare('SELECT n.name FROM card_nodes cn JOIN nodes n ON n.id = cn.node_id WHERE cn.card_id = ?')
          .all(r.id) as any[]
      ).map((x) => x.name)
    }
  })
}

export function leechCount(): number {
  return (getDb().prepare('SELECT COUNT(*) AS c FROM cards WHERE leech = 1 AND deleted_at IS NULL').get() as any).c
}

export interface LeechActionInput {
  action: 'split' | 'rewrite' | 'suspend' | 'delete' | 'restore'
  front?: string
  parts?: string[]
}

/** 处理 leech 卡：处理完清零计数、恢复进队列，但保留历史 */
export function applyLeechAction(cardId: number, input: LeechActionInput): { ok: boolean; message: string } {
  const db = getDb()
  const card = db.prepare('SELECT * FROM cards WHERE id = ?').get(cardId) as any
  if (!card) return { ok: false, message: '卡片不存在' }
  const history = safeHistory(card.leech_history)

  if (input.action === 'split') {
    const parts = (input.parts || []).map((p) => p.trim()).filter(Boolean).slice(0, 4)
    if (parts.length < 2) return { ok: false, message: '至少要拆成 2 段' }
    const ins = db.prepare(
      `INSERT INTO cards (deck_id, front, back, example, source_pdf_id, source_page, source_title, tags,
        due_at, interval_days, ease, reps, lapses, state, created_at, updated_at, card_type, payload, algorithm_version)
       VALUES (?,?,?,?,?,?,?,?,?,0,2.5,0,0,'new',?,?,?,?,?)`
    )
    const now = Date.now()
    const tx = db.transaction(() => {
      for (const p of parts) {
        ins.run(
          card.deck_id,
          p,
          card.back,
          card.example,
          card.source_pdf_id,
          card.source_page,
          card.source_title,
          card.tags,
          now,
          now,
          now,
          card.card_type || 'basic',
          card.payload || '{}',
          card.algorithm_version || 'fsrs-4.5'
        )
      }
      history.push({ at: now, action: 'split', parts: parts.length, beforeLapses: card.lapses })
      db.prepare(
        "UPDATE cards SET leech = 0, lapses = 0, reps = 0, state = 'new', leech_history = ?, due_at = ? WHERE id = ?"
      ).run(JSON.stringify(history), now, cardId)
    })
    tx()
    return { ok: true, message: `已拆成 ${parts.length} 张新卡，原卡清零重新开始` }
  }

  if (input.action === 'rewrite') {
    const front = String(input.front || '').trim()
    if (!front) return { ok: false, message: '改写后的题干不能为空' }
    const before = captureCard(cardId)
    history.push({ at: Date.now(), action: 'rewrite', before: card.front, after: front, beforeLapses: card.lapses })
    db.prepare(
      "UPDATE cards SET front = ?, leech = 0, lapses = 0, leech_history = ?, updated_at = ? WHERE id = ?"
    ).run(front, JSON.stringify(history), Date.now(), cardId)
    recordChange(cardId, 'update', before)
    return { ok: true, message: '已改写，错误计数清零重新开始' }
  }

  if (input.action === 'suspend') {
    history.push({ at: Date.now(), action: 'suspend', beforeLapses: card.lapses })
    db.prepare('UPDATE cards SET suspend = 1, leech = 0, leech_history = ? WHERE id = ?').run(
      JSON.stringify(history),
      cardId
    )
    return { ok: true, message: '已暂停，不再出现在队列里（可在牌组恢复）' }
  }

  if (input.action === 'delete') {
    const before = captureCard(cardId)
    db.prepare('UPDATE cards SET deleted_at = ?, leech = 0 WHERE id = ?').run(Date.now(), cardId)
    if (before) recordChange(cardId, 'delete', before)
    return { ok: true, message: '已删除，可在设置里找回' }
  }

  history.push({ at: Date.now(), action: 'restore', beforeLapses: card.lapses })
  db.prepare(
    "UPDATE cards SET leech = 0, lapses = 0, due_at = ?, leech_history = ? WHERE id = ?"
  ).run(Date.now(), JSON.stringify(history), cardId)
  return { ok: true, message: '已放回队列' }
}
