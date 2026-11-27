/**
 * 图谱页 / 扫描页 → 卡片。
 *
 * 医学复习里有一大类内容天生没有「词」：心电图、影像、病理切片、解剖图、
 * 流程图。这些东西不该硬拆成词，正确做法是把整页当成图片卡，
 * 正面问「这张图提示什么」，背面放答案。
 *
 * 这里只负责把页渲成图存进 media/，并按给定的页区间批量建卡。
 */
import fs from 'fs'
import { getDb } from './db'
import { saveImageBuffer } from './media'
import { renderPagesToPng } from './pdfImport'
import { FSRS_VERSION } from './fsrs'
import { resolveEntity } from './terms'
import type { ImportProgress } from '../shared/types'

export interface PageCardResult {
  created: number
  pages: number
  skipped: number
  cardIds: number[]
}

/** 这一页只把图给人看，文字当答案 */
export async function pagesToImageCards(
  pdfId: number,
  pageNumbers: number[],
  opts: {
    deckId: number
    /** 正面模板，{page} 会替换成页码 */
    frontTemplate?: string
    /** 背面放什么：识别出的文字 / 空 / 自定义 */
    backMode?: 'text' | 'empty' | 'custom'
    backText?: string
    tags?: string
  },
  onProgress?: (p: ImportProgress) => void
): Promise<PageCardResult> {
  const db = getDb()
  const pdf = db.prepare('SELECT * FROM pdfs WHERE id = ?').get(pdfId) as any
  if (!pdf) throw new Error('找不到这本 PDF')
  const file = [pdf.stored_path, pdf.path].find((p: string) => p && fs.existsSync(p))
  if (!file) throw new Error('PDF 原文件已丢失，没法渲图')

  const front = opts.frontTemplate || '第 {page} 页这张图，说明什么？'
  const backMode = opts.backMode || 'text'

  onProgress?.({ stage: 'images', page: 0, total: pageNumbers.length, message: '正在把页面渲成图片…' })
  const pngs = await renderPagesToPng(file, pageNumbers, 1200)

  const cardIds: number[] = []
  let skipped = 0
  let done = 0
  const now = Date.now()

  for (const pageNo of pageNumbers) {
    const png = pngs.get(pageNo)
    if (!png) {
      skipped += 1
      continue
    }
    let mediaId: number | null = null
    try {
      const m = saveImageBuffer(png, `pdf:${pdfId}:p${pageNo}`)
      mediaId = m.id
    } catch {
      skipped += 1
      continue
    }

    const pageText = (db.prepare('SELECT text FROM pdf_pages WHERE pdf_id = ? AND page_no = ?').get(pdfId, pageNo) as any)
      ?.text as string | undefined
    const back =
      backMode === 'empty' ? '' : backMode === 'custom' ? opts.backText || '' : (pageText || '').slice(0, 1500)

    const r = db
      .prepare(
        `INSERT INTO cards (deck_id, front, back, example, source_pdf_id, source_page, source_title,
          tags, due_at, interval_days, ease, reps, lapses, state, created_at, updated_at,
          card_type, payload, media_id, algorithm_version, entity_id)
         VALUES (@deck, @front, @back, '', @pdfId, @page, @title,
          @tags, @now, 0, 2.5, 0, 0, 'new', @now2, @now3,
          'basic', @payload, @media, @alg, @entity)`
      )
      .run({
        deck: opts.deckId,
        front: front.replace(/\{page\}/g, String(pageNo)),
        back,
        pdfId,
        page: pageNo,
        title: pdf.title || '',
        tags: opts.tags || '',
        now,
        now2: now,
        now3: now,
        payload: JSON.stringify({ source: { fileId: pdfId, page: pageNo, chapterPath: '' } }),
        media: mediaId,
        alg: FSRS_VERSION,
        entity: resolveEntity(`${front} ${back}`)?.canonical || null
      })
    cardIds.push(Number(r.lastInsertRowid))
    done += 1
    onProgress?.({
      stage: 'images',
      page: done,
      total: pageNumbers.length,
      message: `已生成 ${done}/${pageNumbers.length} 张图片卡`
    })
  }

  // 章节页范围记进 pdf_pages，方便界面标出「这页是图」
  if (cardIds.length) {
    db.prepare('UPDATE pdfs SET token_count = token_count WHERE id = ?').run(pdfId)
  }

  return { created: cardIds.length, pages: pageNumbers.length, skipped, cardIds }
}

/** 把一页的文字清空（纯图谱页保留文字会污染词表） */
export function blankPageText(pdfId: number, pageNo: number): boolean {
  const db = getDb()
  const r = db
    .prepare('UPDATE pdf_pages SET text = ? WHERE pdf_id = ? AND page_no = ?')
    .run('', pdfId, pageNo)
  return r.changes > 0
}

/** 列出这本里「几乎没有文字」的页，界面上提示用户转图卡 */
export function thinPages(pdfId: number, minChars = 40): number[] {
  const db = getDb()
  const rows = db
    .prepare('SELECT page_no, text FROM pdf_pages WHERE pdf_id = ? ORDER BY page_no')
    .all(pdfId) as { page_no: number; text: string }[]
  return rows.filter((r) => (r.text || '').replace(/\s/g, '').length < minChars).map((r) => r.page_no)
}
