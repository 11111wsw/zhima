import { BrowserWindow } from 'electron'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { pathToFileURL } from 'url'
import { getDb } from './db'

/**
 * 分节弹窗用的页面缩略图。
 *
 * 为什么不在渲染进程里直接开 pdfjs：《内科学》第 10 版整本 185MB，
 * 走 IPC 读进 UI 进程再交给 pdfjs，实测会直接把渲染进程撑崩（窗口白屏退出）。
 * 所以改由主进程用一个离屏窗口常驻一份 pdfjs 实例，按页渲成小 JPEG 回传，
 * 渲染进程只拿几十 KB 的图片，不碰原始 PDF。
 *
 * 缩略图在内存里缓存（按 pdfId + 页码 + 宽度），滚动来回不会重复渲。
 */

const THUMB_WIDTH = 168
const MAX_CACHE = 900

let win: BrowserWindow | null = null
let winReady: Promise<void> | null = null
let currentPath = ''
const cache = new Map<string, string>()

function pdfPath(pdfId: number): string | null {
  const row = getDb().prepare('SELECT stored_path, path FROM pdfs WHERE id = ?').get(pdfId) as any
  const p = row?.stored_path || row?.path
  return p && fs.existsSync(p) ? p : null
}

function cacheKey(pdfId: number, page: number): string {
  return `${pdfId}:${page}:${THUMB_WIDTH}`
}

async function ensureWindow(): Promise<BrowserWindow> {
  if (win && !win.isDestroyed()) {
    if (winReady) await winReady
    return win
  }
  const stubDir = path.join(os.tmpdir(), 'zhima-render')
  fs.mkdirSync(stubDir, { recursive: true })
  const stub = path.join(stubDir, 'thumb-stub.html')
  fs.writeFileSync(stub, '<!doctype html><meta charset="utf-8"><body></body>', 'utf-8')
  const w = new BrowserWindow({
    show: false,
    width: 500,
    height: 500,
    webPreferences: {
      offscreen: true,
      contextIsolation: false,
      nodeIntegration: false,
      webSecurity: false,
      sandbox: false,
      backgroundThrottling: false
    }
  })
  win = w
  winReady = w.loadFile(stub).then(() => undefined)
  await winReady
  return w
}

/** 让离屏窗口打开指定 PDF（同一个文件复用已打开的 doc，换文件先销毁旧的） */
async function ensureDoc(w: BrowserWindow, file: string): Promise<number> {
  if (currentPath === file) {
    const n = await w.webContents.executeJavaScript(
      'window.__thumbDoc ? window.__thumbDoc.numPages : 0'
    )
    if (n > 0) return n
  }
  const pdfjsUrl = pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href
  const workerUrl = pathToFileURL(
    path.join(path.dirname(require.resolve('pdfjs-dist/package.json')), 'legacy/build/pdf.worker.mjs')
  ).href
  const fileUrl = pathToFileURL(file).href
  const num = await w.webContents.executeJavaScript(`
    (async () => {
      try {
        if (window.__thumbDoc) {
          try { await window.__thumbDoc.destroy() } catch (e) {}
          window.__thumbDoc = null
        }
        const mod = await import(${JSON.stringify(pdfjsUrl)})
        mod.GlobalWorkerOptions.workerSrc = ${JSON.stringify(workerUrl)}
        window.__thumbDoc = await mod.getDocument({
          url: ${JSON.stringify(fileUrl)},
          isEvalSupported: false,
          disableFontFace: true,
          useSystemFonts: false,
          verbosity: 0
        }).promise
        return window.__thumbDoc.numPages
      } catch (e) {
        return 'ERR ' + (e && e.message ? e.message : String(e))
      }
    })()
  `)
  if (typeof num !== 'number' || num <= 0) {
    throw new Error(`打不开这本 PDF 的缩略图：${String(num)}`)
  }
  currentPath = file
  return num
}

function trimCache(): void {
  while (cache.size > MAX_CACHE) {
    const first = cache.keys().next().value
    if (first === undefined) break
    cache.delete(first)
  }
}

/**
 * 取若干页的缩略图（data URL）。命中的直接返回，不重复渲染。
 * 一次最多 24 页 —— 渲染是串行的，页数给太多会让弹窗显得很慢。
 */
export async function pageThumbs(pdfId: number, pages: number[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const todo: number[] = []
  for (const p of pages.slice(0, 24)) {
    const hit = cache.get(cacheKey(pdfId, p))
    if (hit) out[String(p)] = hit
    else todo.push(p)
  }
  if (todo.length === 0) return out

  const file = pdfPath(pdfId)
  if (!file) return out

  const w = await ensureWindow()
  let numPages = 0
  try {
    numPages = await ensureDoc(w, file)
  } catch (e) {
    console.warn('[thumb]', String(e))
    return out
  }

  const list = todo.filter((p) => p >= 1 && p <= numPages)
  if (list.length === 0) return out

  const res: Record<string, string> = await w.webContents.executeJavaScript(`
    (async () => {
      const doc = window.__thumbDoc
      const out = {}
      for (const no of ${JSON.stringify(list)}) {
        try {
          const page = await doc.getPage(no)
          const base = page.getViewport({ scale: 1 })
          const vp = page.getViewport({ scale: ${THUMB_WIDTH} / base.width })
          const c = document.createElement('canvas')
          c.width = Math.round(vp.width)
          c.height = Math.round(vp.height)
          const ctx = c.getContext('2d')
          ctx.fillStyle = '#fff'
          ctx.fillRect(0, 0, c.width, c.height)
          await page.render({ canvasContext: ctx, viewport: vp }).promise
          out[no] = c.toDataURL('image/jpeg', 0.72)
          page.cleanup()
        } catch (e) {}
      }
      return out
    })()
  `)

  for (const [k, v] of Object.entries(res || {})) {
    if (typeof v === 'string' && v.startsWith('data:image/')) {
      out[k] = v
      cache.set(cacheKey(pdfId, Number(k)), v)
    }
  }
  trimCache()
  return out
}

/** 关掉分节弹窗时释放那份 pdfjs 实例（窗口留着给下次用） */
export async function releaseThumbs(): Promise<void> {
  currentPath = ''
  if (!win || win.isDestroyed()) return
  try {
    await win.webContents.executeJavaScript(`
      (async () => {
        try { if (window.__thumbDoc) await window.__thumbDoc.destroy() } catch (e) {}
        window.__thumbDoc = null
        return true
      })()
    `)
  } catch {
    /* ignore */
  }
}

export function destroyThumbs(): void {
  cache.clear()
  currentPath = ''
  if (win && !win.isDestroyed()) win.destroy()
  win = null
  winReady = null
}
