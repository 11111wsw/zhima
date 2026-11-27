import { getDb } from './db'
import { hasNumericMatch, looksMultiQuestion } from './inboxDetect'

export type RiskCode = 'numeric_unverified' | 'multi_question' | 'no_source'

export interface RiskFlag {
  code: RiskCode
  label: string
  detail?: string
}

const LABEL: Record<RiskCode, string> = {
  numeric_unverified: '含数字未校验',
  multi_question: '一卡多问',
  no_source: '无出处'
}

export interface InboxRow {
  id: number
  raw_text: string
  kind: string
  detected_type: string
  template: string
  fields: Record<string, string>
  media_id: number | null
  status: string
  risk_flags: RiskFlag[]
  risk_score: number
  source_pdf_id: number | null
  source_page: number | null
  source_quote: string
  card_id: number | null
  created_at: number
  updated_at: number
}

export function riskFlagsFor(row: {
  raw_text: string
  fields: Record<string, string>
  source_quote: string
}): RiskFlag[] {
  const flags: RiskFlag[] = []
  const text = `${row.fields.front || ''} ${row.fields.back || ''} ${row.raw_text}`.trim()
  if (hasNumericMatch(text)) {
    flags.push({ code: 'numeric_unverified', label: LABEL.numeric_unverified, detail: '数值尚未人工核对' })
  }
  if (looksMultiQuestion(row.fields.front || '') || looksMultiQuestion(row.raw_text)) {
    flags.push({ code: 'multi_question', label: LABEL.multi_question, detail: '一张卡里含多个问题' })
  }
  // 无出处：X1（AI 生成）尚未接入，保留空接口
  if (!row.source_quote) {
    flags.push({ code: 'no_source', label: LABEL.no_source, detail: '没有来源原文锚定' })
  }
  return flags
}

export interface ListInboxOptions {
  status?: 'pending' | 'triaged' | 'trashed' | 'all'
  limit?: number
  offset?: number
}

export function listInbox(opts: ListInboxOptions = {}): { items: InboxRow[]; total: number } {
  const db = getDb()
  const status = opts.status || 'pending'
  const where = status === 'all' ? '1=1' : 'status = ?'
  const params: any[] = status === 'all' ? [] : [status]

  const total = (
    db.prepare(`SELECT COUNT(*) AS c FROM inbox_items WHERE ${where}`).get(...params) as any
  ).c

  const rows = db
    .prepare(
      `SELECT * FROM inbox_items WHERE ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`
    )
    .all(...params, opts.limit ?? 500, opts.offset ?? 0) as any[]

  const items: InboxRow[] = rows.map((r) => {
    const fields = safeJson(r.fields)
    const flags = riskFlagsFor({
      raw_text: r.raw_text,
      fields,
      source_quote: r.source_quote || ''
    })
    return {
      id: r.id,
      raw_text: r.raw_text,
      kind: r.kind,
      detected_type: r.detected_type,
      template: r.template,
      fields,
      media_id: r.media_id ?? null,
      status: r.status,
      risk_flags: flags,
      risk_score: flags.length,
      source_pdf_id: r.source_pdf_id ?? null,
      source_page: r.source_page ?? null,
      source_quote: r.source_quote || '',
      card_id: r.card_id ?? null,
      created_at: r.created_at,
      updated_at: r.updated_at
    }
  })

  // 默认按风险从高到低，再按时间倒序
  items.sort((a, b) => b.risk_score - a.risk_score || b.created_at - a.created_at)
  return { items, total }
}

export function safeJson(text: string): Record<string, string> {
  try {
    const v = JSON.parse(text || '{}')
    return typeof v === 'object' && v ? (v as Record<string, string>) : {}
  } catch {
    return {}
  }
}
