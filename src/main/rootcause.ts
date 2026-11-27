import { getDb } from './db'

/**
 * 错题根因聚类（不用文本相似度）。
 * 三个维度交叉：entity_id（L1 归一）× 字段类型（从卡面/卡型推断）× 错误次数。
 * 铁律：任何一条根因都必须带 card_ids，否则不输出（防幻觉硬闸）。
 */

export type FieldKind = '剂量' | '禁忌' | '分级/分期' | '机制' | '适应证' | '时限/疗程' | '定义' | '其他'

const FIELD_RULES: { kind: FieldKind; re: RegExp }[] = [
  { kind: '剂量', re: /\d+(\.\d+)?\s*(mg|g|ml|mL|μg|ug|IU|U|mmol|mEq|片|粒|支|滴)\b|剂量|bid|tid|qd|qid|qn|po|iv\b|静推|口服|肌注/i },
  { kind: '禁忌', re: /禁忌|禁用|不宜|慎用|contraindicat/i },
  { kind: '分级/分期', re: /[ⅠⅡⅢⅣIVX]+级|[1-4]\s*级|分期|分级|NYHA|Child|Killip|分级标准|度\b/ },
  { kind: '时限/疗程', re: /\d+\s*(天|周|个月|月|小时|分钟|年|d\b|wk)|疗程|持续\s*\d/ },
  { kind: '机制', re: /机制|作用于|抑制|阻断|激动|拮抗|转运体|受体/ },
  { kind: '适应证', re: /适应证|适应症|用于|首选|治疗|指征/ },
  { kind: '定义', re: /是指|定义为|称为|即\s|什么是/ }
]

export function inferFieldKind(card: { front?: string; back?: string; example?: string; card_type?: string; payload?: string }): FieldKind {
  const text = `${card.front || ''} ${card.back || ''} ${card.example || ''}`
  for (const r of FIELD_RULES) if (r.re.test(text)) return r.kind
  return '其他'
}

export type RootCauseKind = 'entity_field' | 'field_systemic' | 'entity_whole'

export interface RootCause {
  kind: RootCauseKind
  sig: string
  title: string
  detail: string
  card_ids: number[]
  error_count: number
  suggestion: string
  /** 该卡是否也出现在别的根因里 */
  sharedCardIds: number[]
  rejected: boolean
}

interface Row {
  card_id: number
  front: string
  back: string
  example: string
  card_type: string
  payload: string
  entity_id: string | null
  tags: string
  errors: number
  answer_snapshot: string
}

function collectRows(): Row[] {
  const db = getDb()
  return db
    .prepare(
      `SELECT c.id AS card_id, c.front, c.back, COALESCE(c.example,'') AS example,
              COALESCE(c.card_type,'basic') AS card_type, COALESCE(c.payload,'') AS payload,
              c.entity_id, COALESCE(c.tags,'') AS tags,
              COUNT(e.id) AS errors,
              (SELECT COALESCE(x.answer_snapshot,'') FROM error_events x
                 WHERE x.card_id = c.id AND x.answer_snapshot <> '' ORDER BY x.ts DESC LIMIT 1) AS answer_snapshot
       FROM error_events e
       JOIN cards c ON c.id = e.card_id
       WHERE c.deleted_at IS NULL AND e.card_deleted = 0
       GROUP BY c.id
       ORDER BY errors DESC`
    )
    .all() as Row[]
}

function rejectedSigs(): Set<string> {
  const db = getDb()
  const rows = db.prepare('SELECT sig FROM rootcause_feedback WHERE rejected = 1').all() as any[]
  return new Set(rows.map((r) => String(r.sig)))
}

export function rejectRootCause(sig: string, rejected = true): boolean {
  const db = getDb()
  db.prepare(
    `INSERT INTO rootcause_feedback (sig, rejected, created_at) VALUES (?,?,?)
     ON CONFLICT(sig) DO UPDATE SET rejected = excluded.rejected, created_at = excluded.created_at`
  ).run(sig, rejected ? 1 : 0, Date.now())
  return true
}

export function cluster(minCards = 20): {
  ok: boolean
  message: string
  causes: RootCause[]
  scanned: number
} {
  const rows = collectRows()
  if (rows.length < minCards) {
    return {
      ok: false,
      message: `错题还太少（${rows.length} 张），先攒到 ${minCards} 张再来看根因会更准`,
      causes: [],
      scanned: rows.length
    }
  }
  const bad = rejectedSigs()
  const byEntity = new Map<string, Row[]>()
  const byEntityField = new Map<string, Row[]>()
  const byFieldEntity = new Map<string, Set<string>>()
  const byEntityFields = new Map<string, Set<FieldKind>>()

  for (const r of rows) {
    const fk = inferFieldKind(r)
    const ent = r.entity_id || ''
    if (ent) {
      byEntity.set(ent, [...(byEntity.get(ent) || []), r])
      const ef = `${ent}||${fk}`
      byEntityField.set(ef, [...(byEntityField.get(ef) || []), r])
      if (!byEntityFields.has(ent)) byEntityFields.set(ent, new Set())
      byEntityFields.get(ent)!.add(fk)
    }
    const fe = `${fk}||${ent || `#${r.card_id}`}`
    if (!byFieldEntity.has(fe)) byFieldEntity.set(fe, new Set())
    byFieldEntity.get(fe)!.add(ent || `#${r.card_id}`)
    if (!byFieldEntity.has(`${fk}||__rows`)) byFieldEntity.set(`${fk}||__rows`, new Set())
    byFieldEntity.get(`${fk}||__rows`)!.add(String(r.card_id))
  }

  const causes: RootCause[] = []

  // 1) 同 entity + 同字段，错 ≥3 → 强信号
  for (const [key, list] of byEntityField) {
    const [ent, fk] = key.split('||')
    const errs = list.reduce((a, b) => a + b.errors, 0)
    if (list.length >= 1 && errs >= 3) {
      const sig = `entity_field|${ent}|${fk}`
      if (bad.has(sig)) continue
      const confuse = list.map((l) => l.answer_snapshot).filter(Boolean)
      causes.push({
        kind: 'entity_field',
        sig,
        title: `${ent} 的${fk}部分反复错`,
        detail: `这 ${list.length} 张卡共错 ${errs} 次${confuse.length ? `，其中 ${confuse.length} 次是答成了别的内容` : ''}`,
        card_ids: list.map((l) => l.card_id),
        error_count: errs,
        suggestion:
          list.length > 1
            ? '这几张只有个别字不同，建议合并成一张对比表，把差别摆在同一个画面里'
            : '把这张卡的问法改具体些（比如限定条件或单位），减少模糊空间',
        sharedCardIds: [],
        rejected: false
      })
    }
  }

  // 2) 同字段类型跨 ≥4 个 entity 都错 → 系统性根因
  const fieldRows = new Map<FieldKind, Row[]>()
  for (const r of rows) {
    const fk = inferFieldKind(r)
    fieldRows.set(fk, [...(fieldRows.get(fk) || []), r])
  }
  for (const [fk, list] of fieldRows) {
    const ents = new Set(list.map((r) => r.entity_id).filter(Boolean))
    if (fk === '其他' || fk === '定义') continue
    if (ents.size >= 4) {
      const sig = `field_systemic|${fk}`
      if (bad.has(sig)) continue
      const errs = list.reduce((a, b) => a + b.errors, 0)
      causes.push({
        kind: 'field_systemic',
        sig,
        title: `${fk}类卡片整体不牢`,
        detail: `涉及 ${ents.size} 个不同知识点、${list.length} 张卡，共错 ${errs} 次`,
        card_ids: list.map((r) => r.card_id),
        error_count: errs,
        suggestion: `把这类卡集中过一遍，先做一轮「只看${fk}」的专项练习（下面可以直接开始）`,
        sharedCardIds: [],
        rejected: false
      })
    }
  }

  // 3) 同 entity 跨字段都错 → 整块知识缺失
  for (const [ent, list] of byEntity) {
    const fields = byEntityFields.get(ent) || new Set()
    const errs = list.reduce((a, b) => a + b.errors, 0)
    if (fields.size >= 2 && errs >= 3) {
      const sig = `entity_whole|${ent}`
      if (bad.has(sig)) continue
      causes.push({
        kind: 'entity_whole',
        sig,
        title: `${ent} 整体不熟`,
        detail: `涉及 ${fields.size} 个方面（${[...fields].join('、')}）、${list.length} 张卡，共错 ${errs} 次`,
        card_ids: list.map((r) => r.card_id),
        error_count: errs,
        suggestion: '建议回到教材把这块读一遍，再重做这几张卡（而不是只反复刷）',
        sharedCardIds: [],
        rejected: false
      })
    }
  }

  // 影响面排序：涉及卡数 × 错误次数（系统性优先）
  causes.sort((a, b) => b.error_count * b.card_ids.length - a.error_count * a.card_ids.length)

  // 标注跨根因重复出现的卡
  const counter = new Map<number, number>()
  for (const c of causes) for (const id of c.card_ids) counter.set(id, (counter.get(id) || 0) + 1)
  for (const c of causes) c.sharedCardIds = c.card_ids.filter((id) => (counter.get(id) || 0) > 1)

  return { ok: true, message: '', causes: causes.slice(0, 20), scanned: rows.length }
}

/** 一键练习：把某条根因的卡抽出来 */
export function causeCards(sig: string): number[] {
  const r = cluster()
  return r.causes.find((c) => c.sig === sig)?.card_ids || []
}
