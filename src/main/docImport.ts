import { BrowserWindow } from 'electron'
import path from 'path'
import os from 'os'
import fs from 'fs'
import crypto from 'crypto'
import AdmZip from 'adm-zip'
import { getDb } from './db'
import { importPdf, ImportError } from './pdfImport'
import { logLine } from './logger'

/**
 * 文档导入：Word / EPUB / TXT / Markdown / RTF。
 *
 * 思路不是「自己实现一个阅读器」，而是把正文抽出来 → 排成 A4 HTML → 用
 * Chromium 的 printToPDF 变成真正的 PDF → 交给已有的 PDF 管线（分页、词频、缩略图、
 * 选中文字、出处跳转全部复用）。
 */

export const DOC_FORMATS: Record<string, string> = {
  '.pdf': 'PDF',
  '.docx': 'Word',
  '.doc': 'Word 97',
  '.epub': 'EPUB',
  '.txt': '文本',
  '.md': 'Markdown',
  '.markdown': 'Markdown',
  '.rtf': 'RTF'
}
export const DOC_EXTS = Object.keys(DOC_FORMATS)

function decodeEntities(t: string): string {
  return String(t || '')
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_m, d) => String.fromCodePoint(Number(d)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function htmlToText(html: string): string {
  let t = String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<head[\s\S]*?<\/head>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|\/p|\/div|\/h[1-6]|\/li|\/tr|\/section)\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
  t = decodeEntities(t)
  return t
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function extractDocxText(filePath: string): string {
  let zip: AdmZip
  try {
    zip = new AdmZip(filePath)
  } catch {
    throw new ImportError('DOC_PARSE', '这个 .docx 打不开，文件可能损坏或被加密')
  }
  const entry = zip.getEntry('word/document.xml')
  if (!entry) throw new ImportError('DOC_PARSE', '这个 .docx 里没有正文（可能是空文档或被加密）')
  const xml = entry.getData().toString('utf8')
  const text = xml
    .replace(/<w:tab[^>]*\/>/g, '\t')
    .replace(/<w:br[^>]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<\/w:tc>/g, '\t')
    .replace(/<[^>]+>/g, '')
  return decodeEntities(text)
    .replace(/\t+\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function extractEpubText(filePath: string): { text: string; title: string } {
  let zip: AdmZip
  try {
    zip = new AdmZip(filePath)
  } catch {
    throw new ImportError('DOC_PARSE', '这个 EPUB 打不开，文件可能损坏')
  }
  const pickOpf = (): string => {
    const c = zip.getEntry('META-INF/container.xml')
    if (c) {
      const m = /full-path\s*=\s*"([^"]+)"/i.exec(c.getData().toString('utf8'))
      if (m) return m[1]
    }
    const guess = zip.getEntries().find((e) => /\.opf$/i.test(e.entryName))
    return guess ? guess.entryName : ''
  }
  const opfPath = pickOpf()
  if (!opfPath) throw new ImportError('DOC_PARSE', '这个 EPUB 结构不完整，读不出章节')
  const opf = zip.readAsText(opfPath)
  const base = path.posix.dirname(opfPath)
  const items = new Map<string, { href: string; type: string }>()
  for (const m of opf.matchAll(/<item\b[^>]*>/gi)) {
    const tag = m[0]
    const id = /id\s*=\s*"([^"]+)"/i.exec(tag)
    const href = /href\s*=\s*"([^"]+)"/i.exec(tag)
    const type = /media-type\s*=\s*"([^"]+)"/i.exec(tag)
    if (id && href) {
      items.set(id[1], {
        href: decodeURIComponent(href[1].split('#')[0]),
        type: (type ? type[1] : '').toLowerCase()
      })
    }
  }
  const order: string[] = []
  for (const m of opf.matchAll(/<itemref\b[^>]*idref\s*=\s*"([^"]+)"/gi)) {
    const it = items.get(m[1])
    if (it && /html|xml/.test(it.type || 'html')) order.push(it.href)
  }
  if (!order.length) {
    for (const it of items.values()) {
      if (/x?html?$/i.test(it.type || '') || /\.x?html?$/i.test(it.href)) order.push(it.href)
    }
  }
  const parts: string[] = []
  for (const href of order) {
    const full = base && base !== '.' ? path.posix.join(base, href) : href
    const e = zip.getEntry(full) || zip.getEntry(href)
    if (!e) continue
    const txt = htmlToText(e.getData().toString('utf8'))
    if (txt) parts.push(txt)
    if (parts.join('').length > 3_000_000) break
  }
  const title = /<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i.exec(opf)
  return { text: parts.join('\n\n'), title: title ? decodeEntities(title[1]).trim() : '' }
}

function extractLegacyDocText(filePath: string): string {
  const buf = fs.readFileSync(filePath)
  const wide = buf.toString('utf16le')
  const runs =
    wide.match(/[\u4e00-\u9fff\u3000-\u303fA-Za-z0-9\s.,;:!?()[\]{}%'"’”·—…、，。；：！？（）【】《》+-]{10,}/g) || []
  const wideText = runs
    .map((r) => r.replace(/\s+/g, ' ').trim())
    .filter((r) => r.length > 8)
    .join('\n')
  const cjk = (wideText.match(/[\u4e00-\u9fff]/g) || []).length
  if (cjk >= 20 || wideText.replace(/\s/g, '').length >= 80) return wideText
  try {
    const gbk = new TextDecoder('gbk').decode(buf)
    const gbkRuns =
      gbk.match(/[\u4e00-\u9fff\u3000-\u303fA-Za-z0-9\s.,;:!?()[\]{}%·—…、，。；：！？（）【】《》+-]{8,}/g) || []
    const gbkText = gbkRuns
      .map((r) => r.replace(/\s+/g, ' ').trim())
      .filter((r) => r.length > 6)
      .join('\n')
    if ((gbkText.match(/[\u4e00-\u9fff]/g) || []).length >= 20) return gbkText
  } catch {
    /* 没有 GBK 解码器就走下面 */
  }
  return buf
    .toString('latin1')
    .replace(/[^\x20-\x7e\u00a0-\u00ff\n]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function extractPlainText(filePath: string): string {
  const buf = fs.readFileSync(filePath)
  let utf8 = buf.toString('utf8')
  const bad = (utf8.match(/\ufffd/g) || []).length
  if (bad > 0 && bad / Math.max(1, utf8.length) > 0.02) {
    try {
      utf8 = new TextDecoder('gbk').decode(buf)
    } catch {
      /* 保底用 utf8 */
    }
  }
  return utf8.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n').trim()
}

function rtfToText(raw: string): string {
  let t = String(raw || '').replace(/\{\\\*[\s\S]*?\}/g, ' ')
  t = t.replace(/\\'([0-9a-f]{2})/gi, (_m, h) => {
    try {
      return new TextDecoder('gbk').decode(Buffer.from([parseInt(h, 16)]))
    } catch {
      return ''
    }
  })
  t = t.replace(/\\u(-?\d+)\??/g, (_m, n) => String.fromCharCode(((Number(n) % 65536) + 65536) % 65536))
  t = t.replace(/\\par[d]?\b/g, '\n').replace(/\\line\b/g, '\n').replace(/\\tab\b/g, '\t')
  t = t.replace(/\\[a-z]+-?\d*\s?/gi, ' ').replace(/[{}]/g, ' ')
  return t
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function readDocText(filePath: string): { text: string; title: string } {
  const ext = path.extname(filePath).toLowerCase()
  if (ext === '.docx') return { text: extractDocxText(filePath), title: '' }
  if (ext === '.epub') return extractEpubText(filePath)
  if (ext === '.doc') return { text: extractLegacyDocText(filePath), title: '' }
  if (ext === '.rtf') return { text: rtfToText(extractPlainText(filePath)), title: '' }
  return { text: extractPlainText(filePath), title: '' }
}

const escDoc = (t: string): string =>
  String(t || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

/** 段落切块：只在「块」这一层控制，页面由浏览器自然分页，避免人为断页留下大片空白 */
const PARAGRAPH_GROUP_CHARS = 900

function groupParagraphs(text: string): string[] {
  const paras = String(text || '')
    .split(/\n+/)
    .map((t) => t.trim())
    .filter(Boolean)
  const groups: string[] = []
  let cur: string[] = []
  let chars = 0
  for (const p of paras) {
    if (cur.length && chars + p.length > PARAGRAPH_GROUP_CHARS) {
      groups.push(cur.join('\n'))
      cur = []
      chars = 0
    }
    cur.push(p)
    chars += p.length
  }
  if (cur.length) groups.push(cur.join('\n'))
  return groups
}

/**
 * 把纯文本排成 HTML 再打印成 PDF。
 *
 * 关键改动（对应反馈「导入后每页留一大片空白」）：
 *   - 不再给每个文字块强制 page-break-after：内容连续流动，页面自然填满；
 *   - 页边距、字号、行距按中文正文重排（A4、14mm 边距、10.5pt、1.75 行距）；
 *   - 段落首行缩进，标题单独断页，视觉上就是一本正常排版的电子书。
 */
async function textToTempPdf(text: string, title: string): Promise<{ pdfPath: string; htmlPath: string }> {
  const groups = groupParagraphs(text)
  if (!groups.length) throw new ImportError('DOC_EMPTY', '这份文档里没有可读的文字')

  const body = groups
    .map((g, i) => {
      const head = i === 0 ? `<h1>${escDoc(title)}</h1>` : ''
      const ps = g
        .split('\n')
        .map((p) => `<p>${escDoc(p)}</p>`)
        .join('')
      return `<section class="chunk">${head}${ps}</section>`
    })
    .join('\n')

  const html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8" /><title>${escDoc(title)}</title>
<style>
  @page { size: A4; margin: 16mm 14mm; }
  html, body { margin: 0; padding: 0; }
  body {
    font-family: "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", "Source Han Sans SC", serif;
    font-size: 10.5pt; line-height: 1.75; color: #111;
    text-align: justify; word-break: break-word; hyphens: auto;
  }
  h1 { font-size: 17pt; line-height: 1.4; margin: 0 0 8mm; text-align: center; font-weight: 600; }
  p { margin: 0 0 2.6mm; text-indent: 2em; orphans: 2; widows: 2; }
  p:empty { display: none; }
</style></head><body>${body}</body></html>`

  const stamp = `${Date.now()}-${Math.round(Math.random() * 1e6)}`
  const tmpHtml = path.join(os.tmpdir(), `zhima-doc-${stamp}.html`)
  const tmpPdf = path.join(os.tmpdir(), `zhima-doc-${stamp}.pdf`)
  fs.writeFileSync(tmpHtml, html, 'utf-8')

  let win: BrowserWindow | null = null
  try {
    win = new BrowserWindow({
      show: false,
      width: 1240,
      height: 1754,
      webPreferences: { sandbox: false, backgroundThrottling: false, javascript: true }
    })
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new ImportError('DOC_TIMEOUT', '文档排版超时，这本书可能太大，试试先转成 PDF 再导入')),
        180_000
      )
      win!.webContents.once('did-finish-load', () => {
        clearTimeout(timer)
        resolve()
      })
      win!.webContents.once('did-fail-load', (_e, code, desc) => {
        clearTimeout(timer)
        reject(new Error(`文档排版失败（${code} ${desc}）`))
      })
      win!.loadFile(tmpHtml).catch((e) => {
        clearTimeout(timer)
        reject(e)
      })
    })
    await win.webContents
      .executeJavaScript('document.fonts && document.fonts.ready ? document.fonts.ready.then(() => 1) : 1')
      .catch(() => 0)
    const pdf = await win.webContents.printToPDF({
      pageSize: 'A4',
      printBackground: true,
      preferCSSPageSize: true,
      margins: { marginType: 'default' }
    })
    if (!pdf || pdf.length < 800) throw new ImportError('DOC_EMPTY', '转换出来的 PDF 是空的，换个文件试试')
    fs.writeFileSync(tmpPdf, pdf)
    return { pdfPath: tmpPdf, htmlPath: tmpHtml }
  } finally {
    try {
      win?.destroy()
    } catch {
      /* ignore */
    }
  }
}

function sha1File(file: string): string {
  return crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex')
}

export interface ImportAnyResult {
  pdfId: number
  title: string
  sourceFormat: string
  pageCount: number
  tokenCount: number
  autoCards: number
  cached?: boolean
}

/** 统一入口：PDF 直接走原管线，其它格式先转 PDF */
export async function importAny(
  filePath: string,
  opts: { force?: boolean; title?: string } = {},
  onProgress?: (p: any) => void
): Promise<ImportAnyResult> {
  if (!fs.existsSync(filePath)) {
    throw new ImportError('FILE_NOT_FOUND', '找不到该文件，请确认路径是否正确')
  }
  const ext = path.extname(filePath).toLowerCase()
  const label = DOC_FORMATS[ext]
  if (!label) {
    throw new ImportError(
      'UNSUPPORTED',
      `不支持这种格式：${ext || '（无扩展名）'}（可导入 PDF / Word / EPUB / TXT / Markdown）`
    )
  }

  if (ext === '.pdf') {
    const r = await importPdf(filePath, opts, onProgress)
    return { ...(r as any), sourceFormat: 'pdf' } as ImportAnyResult
  }

  onProgress?.({ stage: 'reading', page: 0, total: 0, message: `正在读取 ${label} 正文…` })
  const doc = readDocText(filePath)
  if (!doc.text || doc.text.replace(/\s/g, '').length < 40) {
    throw new ImportError(
      'DOC_EMPTY',
      `「${path.basename(filePath)}」里读不到正文（可能是扫描件或加密文档）`
    )
  }

  const title = String(opts.title || doc.title || path.basename(filePath, ext)).slice(0, 120)
  onProgress?.({ stage: 'converting', page: 0, total: 0, message: `正在把 ${label} 排成可阅读的页面…` })
  const { pdfPath, htmlPath } = await textToTempPdf(doc.text, title)

  try {
    // 用原文件的 hash 做去重键：同一本 docx 重复导入不会变成两本书
    const hash = sha1File(filePath)
    const r = await importPdf(
      pdfPath,
      { ...opts, force: opts.force, hash, title, logicalPath: filePath } as any,
      onProgress
    )
    try {
      getDb()
        .prepare('UPDATE pdfs SET source_format = ?, path = ? WHERE id = ?')
        .run(ext.slice(1), filePath, (r as any).pdfId)
    } catch (e) {
      logLine('warn', `记录文档来源失败：${String(e)}`)
    }
    return { ...(r as any), title, sourceFormat: ext.slice(1) } as ImportAnyResult
  } finally {
    for (const f of [pdfPath, htmlPath]) {
      try {
        fs.rmSync(f, { force: true })
      } catch {
        /* 临时文件删不掉不影响导入结果 */
      }
    }
  }
}
