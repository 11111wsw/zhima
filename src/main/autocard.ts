import { getDb } from './db'
import { resolveEntity } from './terms'
import { RE_DEF, RE_DOSE, RE_FIRST } from './wordScore'
import { buildDupIndex } from './cardDedupe'
import { logLine } from './logger'

/** 三条例句里挑最能当卡片背面的：定义句 > 数值句 > 首选/禁忌句 > 最先出现的那条 */
function pickExample(
  rows: { page_no: number; sentence: string }[]
): { page_no: number; sentence: string } | undefined {
  if (rows.length === 0) return undefined
  const rank = (s: string) => (RE_DEF.test(s) ? 3 : RE_DOSE.test(s) ? 2 : RE_FIRST.test(s) ? 1 : 0)
  return [...rows].sort((a, b) => rank(b.sentence) - rank(a.sentence) || a.page_no - b.page_no)[0]
}

export interface AutoCardResult {
  created: number
  skipped: number
  scanned: number
  budget: number
}

/**
 * 导入后自动制卡。
 *
 * 旧实现固定只取 20 条：一本 800 页的书和一本 20 页的讲义拿到的卡一样多，
 * 用户看到的就是「只做了 20 张，而且全挤在前几页」。
 *
 * 现在按「整本书」来：
 *   - 预算随篇幅走（约每 2 页 1 张，最少 6 张、最多 400 张），不再写死；
 *   - 候选按多信号打分排序，但每页最多取 2 张、全书均匀铺开，避免全挤在第 1 页；
 *   - 必须有一条像样的原句（含该词、长度合理）才收，纯粹的关键词不做卡；
 *   - 近义重复（心肌梗死 / 心肌梗塞）由 cardDedupe 拦掉，不再重复收集知识点。
 */
export function autoCardFromPdf(pdfId: number, budgetHint?: number): number {
  return autoCardWithStats(pdfId, budgetHint).created
}

export function autoCardWithStats(pdfId: number, budgetHint?: number): AutoCardResult {
  const db = getDb()
  const pdf = db.prepare('SELECT page_count, title FROM pdfs WHERE id = ?').get(pdfId) as any
  const pageCount = Math.max(1, Number(pdf?.page_count) || 1)

  const budget =
    Number(budgetHint) > 0
      ? Math.min(400, Math.max(1, Number(budgetHint)))
      : Math.min(400, Math.max(6, Math.round(pageCount / 2)))

  const words = db
    .prepare(
      `SELECT token, count, first_page, score, page_hits, kind FROM word_stats
       WHERE pdf_id = ? AND score > 0 AND kind IN ('term', 'plain')
       ORDER BY score DESC, count DESC`
    )
    .all(pdfId) as {
    token: string
    count: number
    first_page: number
    score: number
    page_hits: number
    kind: string
  }[]

  const getExamples = db.prepare(
    `SELECT page_no, sentence FROM word_examples WHERE pdf_id = ? AND token = ? ORDER BY page_no, id LIMIT 4`
  )
  const ins = db.prepare(
    `INSERT INTO inbox_items
      (raw_text, kind, detected_type, template, fields, media_id, status, risk_flags, entity_id,
       source_pdf_id, source_page, source_quote, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  )

  const dup = buildDupIndex(db)
  const perPage = new Map<number, number>()
  const MAX_PER_PAGE = 2
  const now = Date.now()
  let made = 0
  let skipped = 0
  let scanned = 0

  for (const w of words) {
    if (made >= budget) break
    scanned += 1
    const token = String(w.token || '').trim()
    // 太短、纯数字、纯符号的不要
    if (token.length < 2 || token.length > 24) continue
    if (/^[\d.\-+%/]+$/.test(token)) continue
    if (!/[\u4e00-\u9fffA-Za-z]/.test(token)) continue
    // 全书都在出现的泛词不做卡；但专业名词是这本书的核心概念，
    // 「迷走神经」在解剖学里每页都出现也该成卡，只拦近乎每页都有的页眉级重复。
    const ratio = w.page_hits > 0 ? w.page_hits / pageCount : 0
    if (ratio > (w.kind === 'term' ? 0.92 : 0.6)) continue

    const ex = pickExample(getExamples.all(pdfId, w.token) as { page_no: number; sentence: string }[])
    if (!ex) continue
    const sentence = String(ex.sentence || '').trim()
    if (sentence.length < 10 || sentence.length > 220) continue
    if (!sentence.includes(token)) continue

    const n = perPage.get(ex.page_no) || 0
    if (n >= MAX_PER_PAGE) continue

    const front = token
    const back = sentence
    if (dup.find(front, back)) {
      skipped += 1
      continue
    }

    const entity = resolveEntity(`${token} ${back}`)
    const raw = `${front}\n${back}`
    ins.run(
      raw,
      'text',
      'plain',
      'plain',
      JSON.stringify({ front, back }),
      null,
      'pending',
      '[]',
      entity?.canonical || null,
      pdfId,
      ex.page_no,
      back,
      now,
      now
    )
    perPage.set(ex.page_no, n + 1)
    made += 1
  }

  logLine(
    'info',
    `autocard pdf=${pdfId} pages=${pageCount} budget=${budget} scanned=${scanned} made=${made} skipped=${skipped}`
  )
  return { created: made, skipped, scanned, budget }
}
