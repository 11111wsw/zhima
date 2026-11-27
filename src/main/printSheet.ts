import { BrowserWindow, dialog } from 'electron'
import fs from 'fs'
import path from 'path'
import os from 'os'
import { getDb } from './db'

/**
 * 16 · 打印与 PDF 复习册。
 *
 * 版式由渲染层生成 HTML（公式用 KaTeX 渲成矢量字形、图片内嵌 data URL），
 * 这里只负责：写临时文件 → 隐藏窗口加载 → printToPDF → 落盘。
 * 用 Electron 自带能力，不引入任何新依赖；输出是标准 PDF（阅读器兼容性好）。
 */

export interface SheetOptions {
  title: string
  layout: 'cheatsheet' | 'blank' | 'wrong'
  colored?: boolean
  bindingMm?: number
}

export interface SheetBuildResult {
  html: string
  count: number
  /** 估算页数（按每种版式的每页容量算） */
  pages: number
  byChapter: { chapter: string; count: number }[]
}

/** 每页容量（包里的目标值）：速查册 28~35，填空卷 15~18 */
const PER_PAGE: Record<SheetOptions['layout'], number> = {
  cheatsheet: 30,
  blank: 16,
  wrong: 24
}

const CSS = (opts: SheetOptions) => `
  @page {
    size: A4;
    margin: 10mm 10mm 12mm ${opts.bindingMm ?? 12}mm;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif;
    color: #111;
    background: #fff;
  }
  .sheet-header {
    display: flex; align-items: baseline; gap: 8px;
    border-bottom: 1px solid #999; padding-bottom: 4px; margin-bottom: 8px;
    font-size: 10pt;
  }
  .sheet-header .t { font-weight: 600; }
  .sheet-header .m { color: #666; font-size: 8.5pt; margin-left: auto; }

  .chapter { margin-bottom: 10px; }
  .chapter-title {
    font-size: 10pt; font-weight: 600; margin: 6px 0 4px;
    padding-bottom: 2px; border-bottom: 1px dashed #bbb;
  }
  /* 每章强制换页（用户会按章撕开 / 抽取） */
  .chapter + .chapter { break-before: page; page-break-before: always; }

  .cols { column-count: 2; column-gap: 8mm; }
  .card {
    break-inside: avoid; page-break-inside: avoid;   /* 一张卡绝不跨页 */
    margin-bottom: 3.2mm;
    font-size: 8pt;
    line-height: 1.45;
  }
  .qa { display: flex; gap: 2mm; }
  .qa .q { font-weight: 600; flex: 0 0 46%; }
  .qa .a { flex: 1; background: #f2f2f2; padding: 1.5mm 2mm; border-radius: 1mm; }
  .idx { color: #888; font-size: 7pt; margin-right: 1mm; }

  /* 填空卷：只印问题 + 书写留白 */
  .blank-card { break-inside: avoid; margin-bottom: 6mm; font-size: 9.5pt; }
  .blank-card .q { font-weight: 600; line-height: 1.5; }
  .blank-lines { margin-top: 3mm; }
  .blank-line { border-bottom: 1px solid #bbb; height: 6.5mm; }

  /* 错题卷 */
  .wrong-card { break-inside: avoid; margin-bottom: 4mm; font-size: 9pt; }
  .wrong-tag { font-size: 7.5pt; color: #b3261e; margin-left: 2mm; }

  table { border-collapse: collapse; width: 100%; font-size: 7.5pt; }
  th, td { border: 0.4pt solid #999; padding: 0.8mm 1.2mm; text-align: left; }
  thead { display: table-header-group; }   /* 表格跨页时重复表头 */
  .table-wrap { max-width: 100%; overflow: hidden; }

  img { max-width: 100%; }
  ${opts.colored ? '' : 'img { filter: grayscale(1); }'}

  .katex { font-size: 1em; }
  .note { color: #555; font-size: 7.5pt; }
  .muted { color: #888; }
`

/**
 * 组装复习册 HTML。公式/图片的渲染由渲染层负责（KaTeX / dataUrl），
 * 这里只做分页与版式拼装，保证「一卡不跨页」「表格重复表头」「每章换页」。
 */
export function buildSheetHtml(
  cards: {
    id: number
    front: string
    back: string
    example: string
    chapter: string
    lapses: number
    /** 已渲染好的 HTML（含公式与图片） */
    frontHtml?: string
    backHtml?: string
    exampleHtml?: string
    bodyHtml?: string
  }[],
  opts: SheetOptions
): SheetBuildResult {
  const esc = (s: string) =>
    String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

  // 按章节分组（每章强制换页）
  const groups = new Map<string, typeof cards>()
  for (const c of cards) {
    const ch = c.chapter || '未分类'
    groups.set(ch, [...(groups.get(ch) || []), c])
  }

  const parts: string[] = []
  let n = 0
  for (const [chapter, list] of groups) {
    const items: string[] = []
    for (const c of list) {
      n += 1
      const q = c.frontHtml || esc(c.front)
      const a = c.backHtml || esc(c.back)
      if (opts.layout === 'cheatsheet') {
        items.push(
          `<div class="card"><div class="qa"><div class="q"><span class="idx">${n}.</span>${q}</div><div class="a">${a}${
            c.example ? `<div class="note">${c.exampleHtml || esc(c.example)}</div>` : ''
          }</div></div></div>`
        )
      } else if (opts.layout === 'blank') {
        items.push(
          `<div class="blank-card"><div class="q"><span class="idx">${n}.</span>${q}</div><div class="blank-lines">${'<div class="blank-line"></div>'.repeat(3)}</div></div>`
        )
      } else {
        items.push(
          `<div class="wrong-card"><div class="q"><span class="idx">${n}.</span>${q}${
            c.lapses > 0 ? `<span class="wrong-tag">错 ${c.lapses} 次</span>` : ''
          }</div><div class="a">${a}</div></div>`
        )
      }
    }
    parts.push(
      `<section class="chapter"><div class="chapter-title">${esc(chapter)}（${list.length} 张）</div>${
        opts.layout === 'cheatsheet' ? `<div class="cols">${items.join('')}</div>` : items.join('')
      }</section>`
    )
  }

  const today = new Date().toLocaleDateString('zh-CN')
  const html = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8" />
<title>${esc(opts.title)}</title>
<style>${CSS(opts)}</style>
</head><body>
<div class="sheet-header"><span class="t">${esc(opts.title)}</span>
  <span class="m">${opts.layout === 'cheatsheet' ? '速查册' : opts.layout === 'blank' ? '填空卷' : '错题卷'} · 导出于 ${today} · 共 ${n} 张卡</span></div>
${parts.join('\n')}
</body></html>`

  const byChapter = [...groups.entries()].map(([chapter, list]) => ({ chapter, count: list.length }))
  return { html, count: n, pages: Math.max(1, Math.ceil(n / PER_PAGE[opts.layout])), byChapter }
}

/** 把 HTML 渲成 PDF（隐藏窗口 → printToPDF），并让用户挑保存位置 */
export async function exportSheetPdf(
  html: string,
  defaultName: string,
  /** 指定路径时不弹对话框（自动化验证用） */
  outPath?: string
): Promise<{ ok: boolean; path?: string; error?: string; canceled?: boolean }> {
  const tmp = path.join(os.tmpdir(), `zhima-sheet-${Date.now()}.html`)
  let win: BrowserWindow | null = null
  try {
    fs.writeFileSync(tmp, html, 'utf-8')
    win = new BrowserWindow({
      show: false,
      webPreferences: { offscreen: true, sandbox: false }
    })
    await win.loadFile(tmp)
    // 等图片与字体就绪，避免首屏空白被打印进去
    await new Promise((r) => setTimeout(r, 600))

    const pdf = await win.webContents.printToPDF({
      pageSize: 'A4',
      printBackground: true,
      preferCSSPageSize: true,
      margins: { marginType: 'default' }
    })

    let target = outPath
    if (!target) {
      const picked = await dialog.showSaveDialog({
        title: '保存复习册 PDF',
        defaultPath: path.join(require('electron').app.getPath('downloads'), defaultName),
        filters: [{ name: 'PDF', extensions: ['pdf'] }]
      })
      if (picked.canceled || !picked.filePath) return { ok: false, canceled: true }
      target = picked.filePath
    }
    fs.writeFileSync(target, pdf)
    return { ok: true, path: target }
  } catch (e: any) {
    return { ok: false, error: String(e?.message || e) }
  } finally {
    try {
      win?.destroy()
    } catch {
      /* ignore */
    }
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* ignore */
    }
  }
}

/** 按范围取卡（整副 / 只错题 / 按来源章节） */
export function collectSheetCards(opts: {
  deckId?: number
  wrongOnly?: boolean
  from?: number
  to?: number
  limit?: number
}): {
  id: number
  front: string
  back: string
  example: string
  chapter: string
  lapses: number
  mediaId: number | null
  cardType: string
  payload: string
}[] {
  const db = getDb()
  const where: string[] = ['c.deleted_at IS NULL']
  const params: any[] = []
  if (opts.deckId) {
    where.push('c.deck_id = ?')
    params.push(opts.deckId)
  }
  if (opts.wrongOnly) where.push('c.lapses >= 1')
  if (opts.from) {
    where.push('c.created_at >= ?')
    params.push(opts.from)
  }
  if (opts.to) {
    where.push('c.created_at <= ?')
    params.push(opts.to)
  }
  const limit = Math.min(opts.limit ?? 3000, 3000)
  const order = opts.wrongOnly ? 'c.lapses DESC, c.id ASC' : 'c.source_page ASC, c.id ASC'
  return db
    .prepare(
      `SELECT c.id, c.front, c.back, COALESCE(c.example,'') AS example,
              COALESCE(NULLIF(c.source_title,''), '未分类') AS chapter,
              c.lapses, c.media_id AS mediaId, COALESCE(c.card_type,'basic') AS cardType, COALESCE(c.payload,'') AS payload
       FROM cards c WHERE ${where.join(' AND ')}
       ORDER BY ${order} LIMIT ?`
    )
    .all(...params, limit) as any[]
}
