import { createHash } from 'crypto'
import fs from 'fs'
import path from 'path'
import os from 'os'
import { pathToFileURL } from 'url'
import { BrowserWindow } from 'electron'
import { getDb } from './db'
import { PDFS_DIR } from './config'
import { tokenizePage } from './tokenizer'
import { MAX_EXAMPLES, splitSentences } from './sentences'
import { scoreWord } from './wordScore'
import { autoCardFromPdf } from './autocard'
import { autoCardsFromSentences } from './examPoints'
import type { ImportPdfResult, ImportProgress } from '../shared/types'

/** 放临时渲染存根的地方（不进用户数据目录） */
const DATA_TMP = path.join(os.tmpdir(), 'zhima-render')

export class ImportError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

/**
 * 把 pdf.js 抛出来的英文解析异常翻成用户能照着做的话。
 * 常见三种：文件没下载完（End of file inside array）、带打开密码、结构被判为非法。
 */
function describePdfError(e: any): { code: string; message: string } {
  const name = String(e?.name || '')
  const msg = String(e?.message || e || '')
  if (name === 'PasswordException' || /password/i.test(msg)) {
    return {
      code: 'PDF_ENCRYPTED',
      message: '这本 PDF 带打开密码，请先用阅读器另存为无密码版本再导入'
    }
  }
  if (
    /End of file|Invalid PDF structure|XRef|bad XRef|Missing endstream|Unexpected end/i.test(msg) ||
    name === 'InvalidPDFException'
  ) {
    return {
      code: 'PDF_CORRUPT',
      message:
        '这本 PDF 的文件结构不完整，末尾数据缺失（最常见的原因是没有下载完，或导出过程被打断）。请重新下载一份，或用其他阅读器打开确认能翻到最后一页'
    }
  }
  return { code: 'PDF_PARSE_FAILED', message: `PDF 解析失败：${msg}` }
}

// pdfjs 在 Node/Electron 主进程中按需加载（legacy 构建，无需 canvas）
let pdfjsModule: any = null
async function loadPdfjs(): Promise<any> {
  if (pdfjsModule) return pdfjsModule
  if (!('withResolvers' in Promise)) {
    // pdfjs v4 依赖该 API，旧运行时兜底
    ;(Promise as any).withResolvers = function () {
      let resolve: any, reject: any
      const promise = new Promise((res, rej) => {
        resolve = res
        reject = rej
      })
      return { promise, resolve, reject }
    }
  }
  const candidates = [
    'pdfjs-dist/legacy/build/pdf.mjs',
    'pdfjs-dist/build/pdf.mjs'
  ]
  let lastErr: unknown = null
  for (const c of candidates) {
    try {
      const resolved = require.resolve(c)
      pdfjsModule = await import(pathToFileURL(resolved).href)
      return pdfjsModule
    } catch (e) {
      lastErr = e
    }
  }
  try {
    const base = path.dirname(require.resolve('pdfjs-dist/package.json'))
    pdfjsModule = await import(pathToFileURL(path.join(base, 'legacy/build/pdf.mjs')).href)
    return pdfjsModule
  } catch (e) {
    lastErr = e
  }
  throw new ImportError('PDFJS_UNAVAILABLE', `PDF 解析引擎加载失败：${String(lastErr)}`)
}

function sha1File(file: string): string {
  const buf = fs.readFileSync(file)
  return createHash('sha1').update(buf).digest('hex')
}

interface Agg {
  token: string
  count: number
  firstPage: number
  properHits: number
  examples: { page_no: number; sentence: string }[]
  /** 这个词出现在哪些页上 —— 跨页分布是「章节考点」与「全书泛词」的分界线 */
  pages: Set<number>
}
function makeAgg(token: string, page: number): Agg {
  return { token, count: 0, firstPage: page, properHits: 0, examples: [], pages: new Set([page]) }
}

/** 把渲染进程选中的乱序字符整理成一句话（PDF 文字层按行切块时用） */
export function normalizeSentence(input: string): string {
  return input.replace(/\s+/g, ' ').trim()
}

/**
 * 把某几页渲成 PNG。
 *
 * 主进程没有 canvas，而 pdfjs 渲染必须要有真的 canvas（它读 canvas.width、
 * 调 getImageData）。nativeImage 也不认 SVG。所以借一个离屏 BrowserWindow：
 * 在窗口里 import pdfjs 画完，toDataURL 取回来。不引入任何原生依赖。
 */
export async function renderPagesToPng(
  filePath: string,
  pageNumbers: number[],
  width = 1000
): Promise<Map<number, Buffer>> {
  const out = new Map<number, Buffer>()
  const pdfjsUrl = pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href
  const workerUrl = pathToFileURL(
    path.join(path.dirname(require.resolve('pdfjs-dist/package.json')), 'legacy/build/pdf.worker.mjs')
  ).href
  const bytes = fs.readFileSync(filePath).toString('base64')

  const win = new BrowserWindow({
    show: false,
    width: 1200,
    height: 1600,
    webPreferences: {
      offscreen: true,
      contextIsolation: false,
      nodeIntegration: false,
      webSecurity: false,
      sandbox: false
    }
  })
  try {
    // about:blank 是透明源，import file:// 会被拦；用 data: 起步也一样的限制，
    // 所以直接 load 一个空 HTML 文件，来源是 file://，同源就能 import
    const stub = path.join(DATA_TMP, 'render-stub.html')
    fs.mkdirSync(DATA_TMP, { recursive: true })
    fs.writeFileSync(stub, '<!doctype html><meta charset="utf-8"><body></body>', 'utf-8')
    await win.loadFile(stub)

    const res: Record<string, string> = await win.webContents.executeJavaScript(`
      (async () => {
        const mod = await import(${JSON.stringify(pdfjsUrl)})
        mod.GlobalWorkerOptions.workerSrc = ${JSON.stringify(workerUrl)}
        const b64 = ${JSON.stringify(bytes)}
        const bin = atob(b64)
        const data = new Uint8Array(bin.length)
        for (let i = 0; i < bin.length; i++) data[i] = bin.charCodeAt(i)
        const doc = await mod.getDocument({
          data, isEvalSupported: false, disableFontFace: true,
          useSystemFonts: false, verbosity: 0
        }).promise
        const out = {}
        for (const no of ${JSON.stringify(pageNumbers)}) {
          if (no < 1 || no > doc.numPages) continue
          const page = await doc.getPage(no)
          const base = page.getViewport({ scale: 1 })
          const scale = Math.min(2.4, ${width} / base.width)
          const viewport = page.getViewport({ scale })
          const canvas = document.createElement('canvas')
          canvas.width = Math.round(viewport.width)
          canvas.height = Math.round(viewport.height)
          const ctx = canvas.getContext('2d')
          ctx.fillStyle = '#fff'
          ctx.fillRect(0, 0, canvas.width, canvas.height)
          await page.render({ canvasContext: ctx, viewport }).promise
          out[no] = canvas.toDataURL('image/jpeg', 0.85)
          page.cleanup()
        }
        await doc.destroy()
        return out
      })()
    `)
    for (const [k, v] of Object.entries(res || {})) {
      const png = decodeDataUrl(v)
      if (png.length) out.set(Number(k), png)
    }
  } catch (e: any) {
    console.error('[render] 渲染失败', e?.message)
  } finally {
    if (!win.isDestroyed()) win.destroy()
  }
  return out
}

/** data:image/...;base64,… → Buffer */
export function decodeDataUrl(url: string): Buffer {
  const m = /^data:image\/\w+;base64,([\s\S]*)$/.exec(url || '')
  return m ? Buffer.from(m[1], 'base64') : Buffer.alloc(0)
}

export async function importPdf(
  filePath: string,
  opts: { force?: boolean; hash?: string; title?: string; logicalPath?: string } = {},
  onProgress?: (p: ImportProgress) => void
): Promise<ImportPdfResult> {
  if (!fs.existsSync(filePath)) {
    throw new ImportError('FILE_NOT_FOUND', '找不到该文件，请确认路径是否正确')
  }
  const stat = fs.statSync(filePath)
  const ext = path.extname(filePath).toLowerCase()
  if (ext !== '.pdf') {
    throw new ImportError('NOT_PDF', '只支持导入 PDF 文件')
  }

  onProgress?.({ stage: 'reading', page: 0, total: 0, message: '正在读取文件…' })
  // 文档导入（docx/epub…）时传的是原文件的 hash：同一本书重复导入会被认成同一本
  const hash = opts.hash || sha1File(filePath)
  const db = getDb()

  const existing = db
    .prepare('SELECT * FROM pdfs WHERE file_hash = ? OR path = ? LIMIT 1')
    .get(hash, filePath) as any

  if (existing && !opts.force) {
    return {
      pdfId: existing.id,
      cached: true,
      pageCount: existing.page_count,
      tokenCount: existing.token_count,
      autoCards: 0,
      title: existing.title
    }
  }

  onProgress?.({ stage: 'extracting', page: 0, total: 0, message: '正在解析 PDF 文字层…' })
  const pdfjs = await loadPdfjs()
  const data = new Uint8Array(fs.readFileSync(filePath))
  const fileName = path.basename(filePath)
  let doc: any
  try {
    doc = await pdfjs.getDocument({
      data,
      isEvalSupported: false,
      disableFontFace: true,
      useSystemFonts: false,
      verbosity: 0
    }).promise
  } catch (e: any) {
    const d = describePdfError(e)
    throw new ImportError(d.code, `「${fileName}」${d.message}`)
  }

  const pageCount: number = doc.numPages
  const pages: string[] = []
  /** 文字层几乎没有字的页 */
  const thinPages: number[] = []
  let totalChars = 0
  /** 单页解析失败不拖垮整本：坏页留空、记数，最后告诉用户跳过了几页 */
  let failedPages = 0
  try {
    for (let p = 1; p <= pageCount; p++) {
      try {
        const page = await doc.getPage(p)
        const tc = await page.getTextContent()
        let out = ''
        for (const item of tc.items as any[]) {
          const str: string = item.str ?? ''
          if (!str) {
            if (item.hasEOL) out += '\n'
            continue
          }
          const prev = out.slice(-1)
          const needSpace =
            out.length > 0 &&
            !/\s$/.test(out) &&
            !/[\u4e00-\u9fff]/.test(str[0] ?? '') &&
            !/[\u4e00-\u9fff]$/.test(prev) &&
            !/^[.,;:!?%)\]、。，；：！？]/.test(str)
          out += (needSpace ? ' ' : '') + str
          if (item.hasEOL) out += '\n'
        }
        const text = out.trim()
        pages.push(text)
        totalChars += text.length
        if (text.replace(/\s/g, '').length < 40) thinPages.push(p)
        page.cleanup?.()
      } catch {
        failedPages += 1
        pages.push('')
      }
      onProgress?.({
        stage: 'extracting',
        page: p,
        total: pageCount,
        message: `正在解析第 ${p}/${pageCount} 页`
      })
    }
  } finally {
    await doc.destroy?.()
  }

  // 全部页面都解析失败：不是扫描件，是文件本身坏了 —— 别当成图片册收进来
  if (failedPages > 0 && totalChars === 0) {
    throw new ImportError(
      'PDF_CORRUPT',
      `「${fileName}」${pageCount} 页全部解析失败，文件很可能已损坏或不完整。请重新下载一份再试`
    )
  }

  const textOk = totalChars >= 50 && totalChars / Math.max(1, pageCount) >= 20
  const imagePages = textOk ? thinPages.length : pageCount

  /**
   * 扫描件 / 图谱册：不识别文字，直接当图片册入库——页能翻、能做图片卡。
   * 词频表留空，可到「分节制卡」按页做图片卡。
   */
  if (!textOk) {
    // 认不出文字时不建词表，但也不该拦着用户用图片卡
    thinPages.length = 0
  }

  // 认不出文字的（扫描件、纯图谱册）按图片册入库：页能翻、能做图片卡，只是没有词表
  const scanOnly = !textOk

  if (!scanOnly) {
    onProgress?.({ stage: 'tokenizing', page: 0, total: pageCount, message: '正在分词统计词频…' })
  }
  const aggMap = new Map<string, Agg>()
  for (let i = 0; i < pages.length; i++) {
    if (scanOnly) break
    const pageNo = i + 1
    const sentences = splitSentences(pages[i])
    for (const sentence of sentences) {
      const hits = await tokenizePage(sentence)
      for (const hit of hits) {
        let agg = aggMap.get(hit.token)
        if (!agg) {
          agg = makeAgg(hit.token, pageNo)
          aggMap.set(hit.token, agg)
        }
        agg.count += 1
        agg.pages.add(pageNo)
        if (hit.proper) agg.properHits += 1
        if (agg.examples.length < MAX_EXAMPLES && !agg.examples.some((e) => e.sentence === sentence)) {
          agg.examples.push({ page_no: pageNo, sentence })
        }
      }
    }
    if (pageNo % 5 === 0 || pageNo === pages.length) {
      onProgress?.({
        stage: 'tokenizing',
        page: pageNo,
        total: pageCount,
        message: `正在统计词频 ${pageNo}/${pageCount}`
      })
    }
  }

  onProgress?.({ stage: 'saving', page: pageCount, total: pageCount, message: '正在写入数据库…' })
  const now = Date.now()
  const title = opts.title || path.basename(filePath, path.extname(filePath))
  // 文档导入时 filePath 是临时 PDF，库里记的 path 要指回用户真正选的那个文件
  const logicalPath = opts.logicalPath || filePath

  const tx = db.transaction(() => {
    let pdfId: number
    if (existing) {
      pdfId = existing.id
      db.prepare('DELETE FROM pdf_pages WHERE pdf_id = ?').run(pdfId)
      db.prepare('DELETE FROM word_stats WHERE pdf_id = ?').run(pdfId)
      db.prepare('DELETE FROM word_examples WHERE pdf_id = ?').run(pdfId)
      db.prepare(
        `UPDATE pdfs SET path=?, title=?, page_count=?, file_hash=?, file_size=?, mtime=?, imported_at=? WHERE id=?`
      ).run(logicalPath, title, pageCount, hash, stat.size, stat.mtimeMs, now, pdfId)
    } else {
      const r = db
        .prepare(
          `INSERT INTO pdfs (path, stored_path, title, page_count, file_hash, file_size, mtime, imported_at, token_count)
           VALUES (?,?,?,?,?,?,?,?,0)`
        )
        .run(logicalPath, '', title, pageCount, hash, stat.size, stat.mtimeMs, now)
      pdfId = Number(r.lastInsertRowid)
    }

    const stored = path.join(PDFS_DIR, `${pdfId}.pdf`)
    try {
      fs.copyFileSync(filePath, stored)
      db.prepare('UPDATE pdfs SET stored_path = ? WHERE id = ?').run(stored, pdfId)
    } catch {
      db.prepare('UPDATE pdfs SET stored_path = ? WHERE id = ?').run(filePath, pdfId)
    }

    const insPage = db.prepare('INSERT INTO pdf_pages (pdf_id, page_no, text) VALUES (?,?,?)')
    pages.forEach((text, idx) => insPage.run(pdfId, idx + 1, text))

    const insWord = db.prepare(
      `INSERT INTO word_stats (pdf_id, token, lemma, count, first_page, is_proper, score, page_hits, kind)
       VALUES (?,?,?,?,?,?,?,?,?)`
    )
    const insEx = db.prepare(
      'INSERT INTO word_examples (pdf_id, token, page_no, sentence) VALUES (?,?,?,?)'
    )
    for (const agg of aggMap.values()) {
      const isProper = agg.properHits / agg.count >= 0.6 ? 1 : 0
      // 多信号打分（见 wordScore.ts）：泛词/单位/噪声打 0 分，只沉底，不删除
      const { score, kind } = scoreWord({
        token: agg.token,
        count: agg.count,
        pageHits: agg.pages.size,
        totalPages: pageCount,
        examples: agg.examples.map((e) => e.sentence)
      })
      insWord.run(pdfId, agg.token, agg.token, agg.count, agg.firstPage, isProper, score, agg.pages.size, kind)
      for (const ex of agg.examples) insEx.run(pdfId, agg.token, ex.page_no, ex.sentence)
    }
    db.prepare('UPDATE pdfs SET token_count = ? WHERE id = ?').run(aggMap.size, pdfId)
    return pdfId
  })

  const pdfId = tx()

  // 自动制卡：两类候选都进收件箱（校验），不直接进牌组
  //   ① 考点句卡：句子里挖掉一处数值/分级/定义 —— 自动生成里真正可复习的形态
  //   ② 术语卡：按多信号打分挑出来的专业术语（泛词早已被过滤）
  let autoCards = 0
  try {
    autoCards += autoCardsFromSentences(pdfId, 30)
  } catch {
    /* 抽句失败不影响导入本身 */
  }
  try {
    // 预算由篇幅决定（约每 2 页 1 张），不再固定 20 张
    autoCards += autoCardFromPdf(pdfId)
  } catch {
    /* 术语卡失败不影响导入本身 */
  }
  const skipNote = failedPages > 0 ? `（${failedPages} 页解析失败已跳过）` : ''
  onProgress?.({
    stage: 'done',
    page: pageCount,
    total: pageCount,
    message: scanOnly
      ? '导入完成。这本没有文字层，可以到「分节制卡」里按页做成图片卡'
      : autoCards > 0
        ? `导入完成，已自动生成 ${autoCards} 张卡待校验${skipNote}`
        : `导入完成${skipNote}`
  })

  return {
    pdfId,
    cached: false,
    pageCount,
    tokenCount: aggMap.size,
    autoCards,
    title,
    imagePages,
    failedPages
  }
}

export function listPdfs() {
  const db = getDb()
  const rows = db.prepare('SELECT * FROM pdfs ORDER BY imported_at DESC').all() as any[]
  return rows.map((r) => {
    const storedOk = r.stored_path && fs.existsSync(r.stored_path)
    const origOk = fs.existsSync(r.path)
    return {
      id: r.id,
      path: r.path,
      stored_path: r.stored_path,
      title: r.title,
      page_count: r.page_count,
      file_hash: r.file_hash,
      file_size: r.file_size,
      mtime: r.mtime,
      imported_at: r.imported_at,
      token_count: r.token_count,
      status: storedOk || origOk ? (origOk ? 'ok' : 'moved') : 'missing'
    }
  })
}

/** 读取用于渲染的 PDF 字节 */
export function readPdfBytes(pdfId: number): Uint8Array {
  const db = getDb()
  const row = db.prepare('SELECT path, stored_path FROM pdfs WHERE id = ?').get(pdfId) as any
  if (!row) throw new ImportError('PDF_NOT_FOUND', '找不到该 PDF 记录')
  const candidates = [row.stored_path, row.path].filter(Boolean) as string[]
  for (const p of candidates) {
    if (fs.existsSync(p)) return new Uint8Array(fs.readFileSync(p))
  }
  throw new ImportError('PDF_FILE_MISSING', 'PDF 文件已丢失，请重新导入或重新定位')
}
