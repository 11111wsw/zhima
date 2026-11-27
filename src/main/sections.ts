/**
 * 手动分节：按缩略图圈出「第 X 页到第 Y 页」当一节，在这一节范围内重新统计词频并制卡。
 *
 * 为什么要在区间内重新分词，而不是直接筛 word_stats：
 *   word_stats 记的是整本书的口径（count 是全书次数、page_hits 是全书页数），
 *   拿它按 first_page 过滤，会把「这一节里只出现两次」的词当成全书高频词。
 *   分节的意义就在于「这一节的重点」，必须用这一节的正文重新算。
 *
 * 节只存页码范围，不复制正文；卡片靠 inbox_items.section_id 回指，删节不影响已入库的卡。
 */
import { getDb } from './db'
import { tokenizePage } from './tokenizer'
import { splitSentences } from './sentences'
import { scoreWord } from './wordScore'
import { resolveEntity } from './terms'
import { autoCardsFromSentences } from './examPoints'
import type { SectionRow, SectionWord } from '../shared/types'

export type { SectionRow, SectionWord }

export type RangeWord = SectionWord

function sectionById(id: number): SectionRow | null {
  const row = getDb().prepare('SELECT * FROM sections WHERE id = ?').get(id) as any
  return row ? { ...row, pending_count: 0 } : null
}

export function listSections(pdfId: number): SectionRow[] {
  return getDb()
    .prepare(
      `SELECT s.*, (SELECT COUNT(*) FROM inbox_items i
                    WHERE i.section_id = s.id AND i.status = 'pending') AS pending_count
       FROM sections s WHERE s.pdf_id = ? ORDER BY s.start_page ASC`
    )
    .all(pdfId) as SectionRow[]
}

export function createSection(
  pdfId: number,
  name: string,
  startPage: number,
  endPage: number
): SectionRow {
  const db = getDb()
  const pdf = db.prepare('SELECT page_count, title FROM pdfs WHERE id = ?').get(pdfId) as any
  if (!pdf) throw new Error('这本 PDF 不在库里')
  const total = pdf.page_count || 1
  const s = Math.min(Math.max(1, Math.round(startPage)), total)
  const e = Math.min(Math.max(1, Math.round(endPage)), total)
  const start = Math.min(s, e)
  const end = Math.max(s, e)
  const now = Date.now()
  const title = (name || '').trim() || `第 ${start}–${end} 页`
  const r = db
    .prepare(
      `INSERT INTO sections (pdf_id, name, start_page, end_page, created_at, updated_at)
       VALUES (?,?,?,?,?,?)`
    )
    .run(pdfId, title.slice(0, 60), start, end, now, now)
  return { ...(sectionById(Number(r.lastInsertRowid)) as SectionRow) }
}

export function renameSection(id: number, name: string): boolean {
  const t = (name || '').trim().slice(0, 60)
  if (!t) return false
  return (
    getDb().prepare('UPDATE sections SET name = ?, updated_at = ? WHERE id = ?').run(t, Date.now(), id)
      .changes > 0
  )
}

/** 删节只删这个「范围」，已经写进校验箱的草稿和已入库的卡都留着 */
export function removeSection(id: number): boolean {
  const db = getDb()
  db.prepare('UPDATE inbox_items SET section_id = NULL WHERE section_id = ?').run(id)
  return db.prepare('DELETE FROM sections WHERE id = ?').run(id).changes > 0
}

/**
 * 在区间内重新分词、打分。返回按 score 降序的候选词。
 * 40 页左右的节大约 2~4 秒；整本 982 页会慢，所以 UI 上不要让用户选整本。
 */
export async function scanRange(
  pdfId: number,
  startPage: number,
  endPage: number
): Promise<RangeWord[]> {
  const rows = getDb()
    .prepare(
      `SELECT page_no, text FROM pdf_pages
       WHERE pdf_id = ? AND page_no BETWEEN ? AND ? AND text IS NOT NULL
       ORDER BY page_no ASC`
    )
    .all(pdfId, startPage, endPage) as { page_no: number; text: string }[]

  interface Agg {
    count: number
    firstPage: number
    pages: Set<number>
    examples: { page_no: number; sentence: string }[]
  }
  const agg = new Map<string, Agg>()

  for (const row of rows) {
    for (const sentence of splitSentences(row.text || '')) {
      const hits = await tokenizePage(sentence)
      for (const hit of hits) {
        let a = agg.get(hit.token)
        if (!a) {
          a = { count: 0, firstPage: row.page_no, pages: new Set(), examples: [] }
          agg.set(hit.token, a)
        }
        a.count += 1
        a.pages.add(row.page_no)
        if (a.examples.length < 3 && !a.examples.some((e) => e.sentence === sentence)) {
          a.examples.push({ page_no: row.page_no, sentence })
        }
      }
    }
  }

  const total = Math.max(1, rows.length)
  const out: RangeWord[] = []
  for (const [token, a] of agg) {
    const { score, kind } = scoreWord({
      token,
      count: a.count,
      pageHits: a.pages.size,
      totalPages: total,
      examples: a.examples.map((e) => e.sentence)
    })
    if (score <= 0) continue
    out.push({
      token,
      count: a.count,
      first_page: a.firstPage,
      page_hits: a.pages.size,
      score,
      kind,
      example: a.examples[0]
    })
  }
  out.sort((x, y) => y.score - x.score || y.count - x.count)
  return out
}

export async function sectionWords(id: number, limit = 60): Promise<RangeWord[]> {
  const sec = sectionById(id)
  if (!sec) throw new Error('这一节不存在')
  const words = await scanRange(sec.pdf_id, sec.start_page, sec.end_page)
  return words.slice(0, limit)
}

export interface SectionAutoResult {
  words: number
  sentences: number
}

/**
 * 在这一节里自动选词制卡：术语卡 + 考点句卡，全部进校验箱等人工过审。
 * 不做「直接入库」——保持机器只给候选这条线。
 */
export async function autoCardsForSection(
  id: number,
  opts?: { words?: number; sentences?: number }
): Promise<SectionAutoResult> {
  const sec = sectionById(id)
  if (!sec) throw new Error('这一节不存在')
  const wordN = Math.max(0, opts?.words ?? 15)
  const sentN = Math.max(0, opts?.sentences ?? 15)
  const db = getDb()

  let madeWords = 0
  if (wordN > 0) {
    // 只在这一节的正文里重新统计（scanRange 内部就是按页区间重新分词的）
    const candidates = await scanRange(sec.pdf_id, sec.start_page, sec.end_page)
    const use = candidates.filter((w) => w.kind === 'term' || w.kind === 'plain')

    const dupCard = db.prepare('SELECT 1 FROM cards WHERE front = ? AND deleted_at IS NULL LIMIT 1')
    const dupInbox = db.prepare(
      `SELECT 1 FROM inbox_items WHERE status = 'pending' AND raw_text = ? LIMIT 1`
    )
    const ins = db.prepare(
      `INSERT INTO inbox_items
        (raw_text, kind, detected_type, template, fields, media_id, status, risk_flags, entity_id,
         source_pdf_id, source_page, source_quote, section_id, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    )
    const now = Date.now()
    for (const w of use) {
      if (madeWords >= wordN) break
      const ex = w.example
      if (!ex) continue
      if (dupCard.get(w.token)) continue
      const raw = `${w.token}\n${ex.sentence}`
      if (dupInbox.get(raw)) continue
      const entity = resolveEntity(`${w.token} ${raw}`)
      ins.run(
        raw,
        'text',
        'plain',
        'plain',
        JSON.stringify({ front: w.token, back: ex.sentence }),
        null,
        'pending',
        '[]',
        entity?.canonical || null,
        sec.pdf_id,
        ex.page_no,
        ex.sentence,
        sec.id,
        now,
        now
      )
      madeWords += 1
    }
  }

  const madeSentences =
    sentN > 0
      ? autoCardsFromSentences(sec.pdf_id, sentN, {
          startPage: sec.start_page,
          endPage: sec.end_page,
          sectionId: sec.id
        })
      : 0

  return { words: madeWords, sentences: madeSentences }
}

/** 手动加一张卡：同样进校验箱，但记上属于哪一节、哪一页 */
export function createSectionCard(
  id: number,
  front: string,
  back: string,
  page?: number | null
): number {
  const sec = sectionById(id)
  if (!sec) throw new Error('这一节不存在')
  const f = (front || '').trim()
  const b = (back || '').trim()
  if (!f) throw new Error('正面不能为空')
  const db = getDb()
  if (db.prepare('SELECT 1 FROM cards WHERE front = ? AND deleted_at IS NULL LIMIT 1').get(f)) {
    throw new Error('这个正面已经有卡片了')
  }
  const pageNo =
    page && page >= sec.start_page && page <= sec.end_page ? Math.round(page) : sec.start_page
  const quote =
    pageNo && db.prepare('SELECT 1 FROM pdf_pages WHERE pdf_id = ? AND page_no = ?').get(sec.pdf_id, pageNo)
      ? b
      : ''
  const now = Date.now()
  const raw = `${f}\n${b}`
  const entity = resolveEntity(raw)
  const r = db
    .prepare(
      `INSERT INTO inbox_items
        (raw_text, kind, detected_type, template, fields, media_id, status, risk_flags, entity_id,
         source_pdf_id, source_page, source_quote, section_id, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    )
    .run(
      raw,
      'text',
      'plain',
      'plain',
      JSON.stringify({ front: f, back: b }),
      null,
      'pending',
      '[]',
      entity?.canonical || null,
      sec.pdf_id,
      pageNo,
      quote,
      sec.id,
      now,
      now
    )
  return Number(r.lastInsertRowid)
}
