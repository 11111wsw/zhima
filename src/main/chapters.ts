import { getDb } from './db'

/**
 * 长篇 PDF 的章节切分。
 *
 * 逐页看「页首几行」的文字形态，命中任一条就当作一章的开头：
 *   1. 中文：第 X 章 / 第 X 节 / 第 X 篇 / 第 X 部分（支持中文数字）
 *   2. 英文：Chapter 3 / CHAPTER THREE / Section 2 / Unit 5 / Part II
 *   3. 编号条款：1.2 标题 / §3 标题
 *   4. 固定大标题：绪论、总论、前言、附录、参考文献、索引、致谢
 * 纯数字行（页码）不算；在 8% 以上页面重复出现的行（页眉、书眉）也不算。
 *
 * 一个都识别不到（纯正文排版或扫描件）就按每 40 页切一块，
 * 保证用户总能按块选，而不是面对整本书。
 */
export interface ChapterRow {
  idx: number
  title: string
  startPage: number
  endPage: number
  /** 首次出现在本章范围内的词条数 */
  tokenCount: number
  /** 本章高频词，前 6 个 */
  topWords: string[]
}

const HEAD_PATTERNS: RegExp[] = [
  /^第\s*[一二三四五六七八九十百零〇\d]{1,4}\s*[章回节篇]\s*[、.．:：）)]?\s*\S*/,
  /^第\s*[一二三四五六七八九十百零〇\d]{1,4}\s*(部分)\s*[、.．:：）)]?\s*\S*/,
  /^(chapter|chap\.?)\s*([0-9]{1,3}|[ivxlc]{1,6}|[a-z]+)\b/i,
  /^(section|unit|part)\s*([0-9]{1,3}|[ivxlc]{1,6})\b/i,
  /^\d{1,2}(\.\d{1,2}){0,2}\s+[\u4e00-\u9fffA-Za-z].{0,40}$/,
  /^§\s*\d{1,3}/,
  /^(绪论|引言|导论|总论|前言|序言|后记|结语|附录\s*[A-Z一二三四五六七八九十]?|参考文献|索引|致谢|术语表|缩略语表)$/
]

const MAX_TITLE_LEN = 48

function isPageNumberLine(s: string): boolean {
  const t = s.trim()
  return /^[-—–\s]*\d{1,4}[-—–\s]*$/.test(t) || /^(page|p\.)\s*\d+/i.test(t)
}

function headLines(text: string, max = 4): string[] {
  return text
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l && !isPageNumberLine(l))
    .slice(0, max)
}

export function detectChapters(pdfId: number): ChapterRow[] {
  const db = getDb()
  const pdf = db.prepare('SELECT page_count FROM pdfs WHERE id = ?').get(pdfId) as any
  if (!pdf) return []
  const pages = db
    .prepare('SELECT page_no, text FROM pdf_pages WHERE pdf_id = ? ORDER BY page_no')
    .all(pdfId) as { page_no: number; text: string }[]
  if (!pages.length) return []
  const total = Math.max(pdf.page_count || 0, pages[pages.length - 1].page_no)

  // 页首行出现频率：同一行在 8% 以上页面（至少 4 页）出现，视作页眉，不当章节标题
  const lineFreq = new Map<string, number>()
  for (const p of pages) {
    for (const l of new Set(headLines(p.text, 2))) lineFreq.set(l, (lineFreq.get(l) || 0) + 1)
  }
  const repeatGate = Math.max(4, Math.floor(pages.length * 0.08))

  const marks: { page: number; title: string }[] = []
  for (const p of pages) {
    for (const raw of headLines(p.text, 4)) {
      if (raw.length > MAX_TITLE_LEN * 3) continue
      if ((lineFreq.get(raw) || 0) >= repeatGate) continue
      if (!HEAD_PATTERNS.some((re) => re.test(raw))) continue
      marks.push({
        page: p.page_no,
        title: raw.length > MAX_TITLE_LEN ? `${raw.slice(0, MAX_TITLE_LEN - 1)}…` : raw
      })
      break // 一页只取一个标题
    }
  }

  // 识别不到两章 → 等分页面；识别到的章过多（> 90）也等分，免得列表刷屏
  const useMarks = marks.length >= 2 && marks.length <= 90
  const anchors = useMarks ? marks : null

  if (!anchors) {
    const chunk = total > 120 ? 40 : Math.max(8, Math.ceil(total / 6))
    const rows: ChapterRow[] = []
    for (let p = 1; p <= total; p += chunk) {
      const end = Math.min(total, p + chunk - 1)
      rows.push({ idx: rows.length, title: `第 ${p}–${end} 页`, startPage: p, endPage: end, tokenCount: 0, topWords: [] })
    }
    return withWordCounts(pdfId, rows)
  }

  // 第一章之前还有内容（封面、序、目录），单独成一段
  if (anchors[0].page > 3) anchors.unshift({ page: 1, title: '封面与前置页' })

  const rows: ChapterRow[] = anchors.map((m, i) => ({
    idx: i,
    title: m.title,
    startPage: m.page,
    endPage: anchors[i + 1] ? anchors[i + 1].page - 1 : total,
    tokenCount: 0,
    topWords: []
  }))
  return withWordCounts(pdfId, rows)
}

/** 填上每章词条数与高频词（只统计「首次出现在本章」的词，避免页间串味） */
function withWordCounts(pdfId: number, rows: ChapterRow[]): ChapterRow[] {
  const db = getDb()
  const stats = db
    .prepare('SELECT token, first_page FROM word_stats WHERE pdf_id = ? ORDER BY count DESC')
    .all(pdfId) as { token: string; first_page: number }[]
  if (!stats.length) return rows
  return rows.map((r) => {
    const words = stats.filter((s) => s.first_page >= r.startPage && s.first_page <= r.endPage)
    return { ...r, tokenCount: words.length, topWords: words.slice(0, 6).map((w) => w.token) }
  })
}
