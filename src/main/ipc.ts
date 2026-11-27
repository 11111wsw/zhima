import { BrowserWindow, dialog, ipcMain, nativeImage, nativeTheme, shell, app } from 'electron'
import fs from 'fs'
import path from 'path'
import AdmZip from 'adm-zip'
import { getDb } from './db'
import { DATA_DIR, MEDIA_DIR, readConfig, writeConfig, resetSchedulerParams, ensureDirs, CONFIG_FILE, changeDataDir } from './config'
import { listPdfs, readPdfBytes, ImportError } from './pdfImport'
import { importAny, DOC_EXTS } from './docImport'
import { locateQuote } from './highlight'
import { logDir, openLogFile, tailLog } from './logger'
import { exportDeckToApkg, importApkg, ApkgError } from './apkg'
import { buildKeySet, cardKey } from './cardDedupe'
import { FSRS_VERSION } from './fsrs'
import { captureCard, recordChange, recordDelete, newBatchId } from './versions'
import { resolveEntity } from './terms'
import {
  listSections,
  createSection,
  renameSection,
  removeSection,
  sectionWords,
  autoCardsForSection,
  createSectionCard
} from './sections'
import type { AppConfig, ImportProgress, Rating } from '../shared/types'

const ADD_COLUMNS = `deck_id, front, back, example, source_pdf_id, source_page, source_title, tags, due_at, interval_days, ease, reps, lapses, state, created_at, updated_at`

/**
 * 壁纸 data URL 的进程内缓存。
 * 原来每次渲染进程要壁纸都重新读文件 + base64（几 MB），
 * 窗口重绘/切页时会反复走 IPC，这也是「自定义壁纸很卡」的一半原因。
 */
let wallpaperCache: string | null = null

/**
 * 删卡前清掉挂在卡上的行。
 * 这些表没有外键，之前硬删卡片后它们会一直留着，
 * 变成指向不存在卡片的历史（实测库里积了 8 条 card_courses、30 条 error_events）。
 * review_log 与 card_versions 故意保留：前者是统计历史（查询都 JOIN cards 了），
 * 后者是「已删除卡片可找回」的唯一依据。
 */
function purgeCardDependents(cardIds: number[]): void {
  const ids = (cardIds || []).filter((n) => Number.isFinite(n))
  if (!ids.length) return
  const db = getDb()
  const ph = ids.map(() => '?').join(',')
  db.prepare(`DELETE FROM card_nodes WHERE card_id IN (${ph})`).run(...ids)
  db.prepare(`DELETE FROM card_courses WHERE card_id IN (${ph})`).run(...ids)
  db.prepare(`DELETE FROM exam_options WHERE card_id IN (${ph})`).run(...ids)
  db.prepare(`DELETE FROM fav_items WHERE card_id IN (${ph})`).run(...ids)
  // 错题事件留档但标记为「所属卡片已删」，列表查询都带 card_deleted = 0 / JOIN cards
  db.prepare(`UPDATE error_events SET card_deleted = 1 WHERE card_id IN (${ph})`).run(...ids)
}

function deckStats() {
  const db = getDb()
  const endOfToday = (() => {
    const d = new Date()
    d.setHours(23, 59, 59, 999)
    return d.getTime()
  })()
  return db
    .prepare(
      `SELECT d.id, d.name, d.created_at,
        (SELECT COUNT(*) FROM cards c WHERE c.deck_id = d.id) AS card_count,
        /* 「到期」只算旧卡：新卡还没学过，不该混进到期数（否则新导入的牌组会显示「到期 262」） */
        (SELECT COUNT(*) FROM cards c WHERE c.deck_id = d.id AND c.state <> 'new' AND c.due_at <= ?) AS due_count
       FROM decks d ORDER BY d.created_at ASC`
    )
    .all(endOfToday) as any[]
}

export function registerIpc(getWindow: () => BrowserWindow | null): void {
  const db = () => getDb()

  /* ---------------- 牌组 ---------------- */
  ipcMain.handle('decks:list', () => deckStats())

  ipcMain.handle('decks:create', (_e, name: string) => {
    const trimmed = String(name || '').trim()
    if (!trimmed) throw new Error('牌组名不能为空')
    const r = db().prepare('INSERT INTO decks (name, created_at) VALUES (?, ?)').run(trimmed, Date.now())
    return { id: Number(r.lastInsertRowid), name: trimmed, created_at: Date.now() }
  })

  ipcMain.handle('decks:rename', (_e, id: number, name: string) => {
    const trimmed = String(name || '').trim()
    if (!trimmed) throw new Error('牌组名不能为空')
    db().prepare('UPDATE decks SET name = ? WHERE id = ?').run(trimmed, id)
    return true
  })

  ipcMain.handle('decks:delete', (_e, id: number) => {
    const tx = db().transaction(() => {
      const ids = db().prepare('SELECT id FROM cards WHERE deck_id = ?').all(id).map((r: any) => r.id)
      purgeCardDependents(ids)
      db().prepare('DELETE FROM cards WHERE deck_id = ?').run(id)
      db().prepare('DELETE FROM decks WHERE id = ?').run(id)
    })
    tx()
    return true
  })

  /* ---------------- 卡片 ---------------- */
  ipcMain.handle('cards:list', (_e, opts: { deckId?: number; q?: string; limit?: number } = {}) => {
    const where: string[] = []
    const params: any[] = []
    if (opts.deckId) {
      where.push('deck_id = ?')
      params.push(opts.deckId)
    }
    if (opts.q && opts.q.trim()) {
      const like = `%${opts.q.trim()}%`
      where.push('(front LIKE ? OR back LIKE ? OR example LIKE ? OR tags LIKE ?)')
      params.push(like, like, like, like)
    }
    const sql = `SELECT * FROM cards ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT ?`
    params.push(opts.limit ?? 500)
    return db().prepare(sql).all(...params)
  })

  // 单张卡：导图点节点、收藏列表跳转都要它，别为了取一张卡把全库拉一遍
  ipcMain.handle('cards:get', (_e, id: number) =>
    db().prepare('SELECT * FROM cards WHERE id = ? AND deleted_at IS NULL').get(id) || null
  )

  ipcMain.handle(
    'cards:create',
    (
      _e,
      payload: {
        deckId: number
        front: string
        back?: string
        example?: string
        tags?: string
        sourcePdfId?: number | null
        sourcePage?: number | null
        sourceTitle?: string
        cardType?: string
        payload?: Record<string, unknown>
        mediaId?: number | null
      }
    ) => {
      const front = String(payload.front || '').trim()
      if (!front) throw new Error('正面内容不能为空')
      // 同一张卡（正面+背面完全一致）不重复入库：查词页反复点「生成卡片」时
      // 直接返回已有的那张，让调用方按「已存在」处理，而不是又插一条。
      const dupRow = db()
        .prepare(
          `SELECT * FROM cards
           WHERE deleted_at IS NULL AND front = ? AND back = ?
           ORDER BY id LIMIT 1`
        )
        .get(front, String(payload.back || '').trim())
      if (dupRow) return dupRow
      // 阅读页制卡只把出处塞在 payload.source 里；这里回填成列，
      // 列表/校验面板才能直接渲染「原文 Pn」并跳回去。
      // 注意：阅读页写的字段名是 fileId，老数据可能叫 pdfId，两个都认。
      // 调用方可能传对象，也可能传 JSON 字符串（阅读页历史上两种都出现过）
      let payloadObj: Record<string, any> = {}
      const rawPayload: any = payload.payload
      if (typeof rawPayload === 'string') {
        try {
          payloadObj = JSON.parse(rawPayload) || {}
        } catch {
          payloadObj = {}
        }
      } else if (rawPayload && typeof rawPayload === 'object') {
        payloadObj = rawPayload as Record<string, any>
      }
      const src = (payloadObj.source || {}) as {
        page?: number
        title?: string
        fileId?: number
        pdfId?: number
      }
      const sourcePage = payload.sourcePage ?? (typeof src.page === 'number' ? src.page : null)
      const sourceTitle = payload.sourceTitle || src.title || ''
      const sourcePdfId =
        payload.sourcePdfId ??
        (typeof src.fileId === 'number' ? src.fileId : typeof src.pdfId === 'number' ? src.pdfId : null)
      const now = Date.now()
      const r = db()
        .prepare(`INSERT INTO cards (${ADD_COLUMNS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(
          payload.deckId,
          front,
          payload.back || '',
          payload.example || '',
          payload.sourcePdfId ?? sourcePdfId ?? null,
          sourcePage,
          sourceTitle,
          payload.tags || '',
          now,
          0,
          2.5,
          0,
          0,
          'new',
          now,
          now
        )
      const id = Number(r.lastInsertRowid)
      // 术语归一：新建卡时顺手写 entity_id（原文不动，只多一个字段）
      const hit = resolveEntity(`${front} ${payload.back || ''}`)
      db()
        .prepare(
          'UPDATE cards SET algorithm_version = ?, card_type = ?, payload = ?, media_id = ?, entity_id = ? WHERE id = ?'
        )
        .run(
          FSRS_VERSION,
          String(payload.cardType || 'basic'),
          JSON.stringify(payloadObj),
          payload.mediaId ?? null,
          hit?.canonical || null,
          id
        )
      recordChange(id, 'create', null)
      return db().prepare('SELECT * FROM cards WHERE id = ?').get(id)
    }
  )

  ipcMain.handle('cards:update', (_e, id: number, patch: Record<string, any>) => {
    const allowed = [
      'front',
      'back',
      'example',
      'tags',
      'deck_id',
      'source_page',
      'source_title',
      'due_at',
      'card_type',
      'payload',
      'media_id'
    ]
    const sets: string[] = []
    const params: any[] = []
    for (const k of allowed) {
      if (patch[k] !== undefined) {
        sets.push(`${k} = ?`)
        params.push(patch[k])
      }
    }
    if (!sets.length) return false
    const before = captureCard(id)
    // 正/背面变了就重算术语归属
    if (patch.front !== undefined || patch.back !== undefined) {
      const cur = db().prepare('SELECT front, back FROM cards WHERE id = ?').get(id) as any
      const front = patch.front !== undefined ? patch.front : cur?.front || ''
      const back = patch.back !== undefined ? patch.back : cur?.back || ''
      const hit = resolveEntity(`${front} ${back}`)
      sets.push('entity_id = ?')
      params.push(hit?.canonical || null)
    }
    sets.push('updated_at = ?')
    params.push(Date.now(), id)
    db().prepare(`UPDATE cards SET ${sets.join(', ')} WHERE id = ?`).run(...params)
    recordChange(id, 'update', before)
    return true
  })

  ipcMain.handle('cards:delete', (_e, id: number) => {
    const before = captureCard(id)
    // 先把挂在卡上的附属行清掉，否则会留下指向不存在卡片的历史（目录、课程、选择题缓存）
    purgeCardDependents([id])
    db().prepare('DELETE FROM cards WHERE id = ?').run(id)
    if (before) recordDelete(id, before, newBatchId('delete'))
    return true
  })

  ipcMain.handle(
    'cards:batchCreate',
    (
      _e,
      payload: {
        deckId: number
        backMode: 'empty' | 'example'
        items: {
          front: string
          example?: string
          sourcePdfId?: number | null
          sourcePage?: number | null
          sourceTitle?: string
        }[]
      }
    ) => {
      const now = Date.now()
      const ins = db().prepare(`INSERT INTO cards (${ADD_COLUMNS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      const setAlgo = db().prepare('UPDATE cards SET algorithm_version = ? WHERE id = ?')
      // 批量制卡最容易刷出重复卡：同一个词反复点「生成卡片」，
      // 库里的卡一张没多、牌组里却堆了一串一模一样的。这里整批复用同一个键集。
      const existing = buildKeySet(db())
      let added = 0
      let skipped = 0
      const batchId = newBatchId('batch-create')
      const tx = db().transaction(() => {
        for (const it of payload.items) {
          const front = String(it.front || '').trim()
          if (!front) continue
          const example = it.example || ''
          const back = payload.backMode === 'example' ? example : ''
          const key = cardKey(front, back)
          if (existing.has(key)) {
            skipped += 1
            continue
          }
          existing.add(key)
          const r = ins.run(
            payload.deckId,
            front,
            back,
            example,
            it.sourcePdfId ?? null,
            it.sourcePage ?? null,
            it.sourceTitle || '',
            '',
            now,
            0,
            2.5,
            0,
            0,
            'new',
            now,
            now
          )
          const cardId = Number(r.lastInsertRowid)
          setAlgo.run(FSRS_VERSION, cardId)
          recordChange(cardId, 'batch', null, batchId)
          added += 1
        }
      })
      tx()
      return { added, skipped, batchId }
    }
  )

  /* ---------------- 复习 ---------------- */
  /* ---------------- PDF ---------------- */
  ipcMain.handle('pdfs:list', () => listPdfs())

  ipcMain.handle('pdfs:import', async (_e, filePath: string, force = false) => {
    const win = getWindow()
    const onProgress = (p: ImportProgress) => win?.webContents.send('pdfs:progress', p)
    try {
      return await importAny(filePath, { force }, onProgress)
    } catch (e: any) {
      if (e?.code === 'SQLITE_BUSY') {
        throw new Error('数据库正被另一个窗口占用（是否开了两个知脉？），关掉多余的窗口后重试')
      }
      throw e
    }
  })

  ipcMain.handle('pdfs:pick', async () => {
    const win = getWindow()
    const res = await dialog.showOpenDialog(win!, {
      title: '选择要导入的文档',
      filters: [
        { name: '支持的全部格式', extensions: DOC_EXTS.map((e) => e.slice(1)) },
        { name: 'PDF', extensions: ['pdf'] },
        { name: 'Word / EPUB / 文本', extensions: ['docx', 'doc', 'epub', 'txt', 'md', 'markdown', 'rtf'] }
      ],
      properties: ['openFile', 'multiSelections']
    })
    if (res.canceled || !res.filePaths.length) return []
    const out: any[] = []
    for (const p of res.filePaths) {
      try {
        const r = await importAny(p, {}, (pr) => win?.webContents.send('pdfs:progress', pr))
        out.push({ ok: true, ...r })
      } catch (e: any) {
        // 库被别的窗口占着时，别把 SqliteError 原文抛给用户
        const code = e?.code || 'ERROR'
        const message =
          code === 'SQLITE_BUSY'
            ? '数据库正被另一个窗口占用（是否开了两个知脉？），关掉多余的窗口后重试'
            : e?.message || String(e)
        out.push({ ok: false, path: p, code, message })
      }
    }
    return out
  })

  ipcMain.handle('pdfs:remove', (_e, id: number) => {
    const row = db().prepare('SELECT stored_path FROM pdfs WHERE id = ?').get(id) as any
    if (row?.stored_path && fs.existsSync(row.stored_path)) {
      try {
        fs.unlinkSync(row.stored_path)
      } catch {
        /* ignore */
      }
    }
    const tx = db().transaction(() => {
      db().prepare('DELETE FROM pdf_pages WHERE pdf_id = ?').run(id)
      db().prepare('DELETE FROM word_stats WHERE pdf_id = ?').run(id)
      db().prepare('DELETE FROM word_examples WHERE pdf_id = ?').run(id)
      db().prepare('DELETE FROM pdfs WHERE id = ?').run(id)
    })
    tx()
    return true
  })

  ipcMain.handle('pdfs:read', (_e, id: number) => readPdfBytes(id))

  ipcMain.handle('pdfs:reparse', async (_e, id: number) => {
    const row = db().prepare('SELECT path FROM pdfs WHERE id = ?').get(id) as any
    if (!row) throw new ImportError('PDF_NOT_FOUND', '找不到该 PDF 记录')
    const win = getWindow()
    return importAny(row.path, { force: true }, (p: any) => win?.webContents.send('pdfs:progress', p))
  })

  /* ---------------- 词表 ---------------- */
  ipcMain.handle(
    'words:list',
    (
      _e,
      opts: {
        pdfId: number
        limit?: number
        q?: string
        onlyNew?: boolean
        /** 只取这一章范围内的词（按首次出现页判断） */
        startPage?: number
        endPage?: number
      }
    ) => {
      const limit = opts.limit ?? 50
      const params: any[] = [opts.pdfId]
      let sql = `SELECT w.token, w.lemma, w.count, w.first_page, w.is_proper, w.score, w.page_hits, w.kind,
        (SELECT COUNT(*) FROM cards c WHERE lower(trim(c.front)) = lower(w.token)) AS card_count
        FROM word_stats w WHERE w.pdf_id = ?`
      if (opts.startPage && opts.startPage > 0) {
        sql += ' AND w.first_page >= ?'
        params.push(opts.startPage)
      }
      if (opts.endPage && opts.endPage > 0) {
        sql += ' AND w.first_page <= ?'
        params.push(opts.endPage)
      }
      if (opts.q && opts.q.trim()) {
        sql += ' AND w.token LIKE ?'
        params.push(`%${opts.q.trim()}%`)
      }
      if (opts.onlyNew) {
        sql += ' AND NOT EXISTS (SELECT 1 FROM cards c WHERE lower(trim(c.front)) = lower(w.token))'
      }
      sql += ' ORDER BY w.score DESC, w.count DESC, w.token ASC LIMIT ?'
      params.push(limit)
      return db().prepare(sql).all(...params)
    }
  )

  ipcMain.handle('words:detail', (_e, pdfId: number, token: string) => {
    const stat = db()
      .prepare('SELECT * FROM word_stats WHERE pdf_id = ? AND token = ?')
      .get(pdfId, token) as any
    if (!stat) return null
    const examples = db()
      .prepare('SELECT page_no, sentence FROM word_examples WHERE pdf_id = ? AND token = ? ORDER BY page_no ASC')
      .all(pdfId, token) as any[]
    const cardCount = (
      db().prepare('SELECT COUNT(*) AS c FROM cards WHERE lower(trim(front)) = lower(?)').get(token) as any
    ).c
    return { ...stat, examples, card_count: cardCount }
  })

  ipcMain.handle('words:forPage', (_e, pdfId: number, pageNo: number) => {
    const row = db()
      .prepare('SELECT text FROM pdf_pages WHERE pdf_id = ? AND page_no = ?')
      .get(pdfId, pageNo) as any
    return row?.text ?? ''
  })

  /* ---------------- 手动分节 ---------------- */
  // 用户在缩略图上圈「第 X 页到第 Y 页」，之后在这一节里重新分词、选词、制卡。
  ipcMain.handle('sections:list', (_e, pdfId: number) => listSections(pdfId))
  ipcMain.handle(
    'sections:create',
    (_e, input: { pdfId: number; name?: string; startPage: number; endPage: number }) =>
      createSection(input.pdfId, input.name || '', input.startPage, input.endPage)
  )
  ipcMain.handle('sections:rename', (_e, id: number, name: string) => renameSection(id, name))
  ipcMain.handle('sections:remove', (_e, id: number) => removeSection(id))
  ipcMain.handle('sections:words', (_e, id: number, limit?: number) => sectionWords(id, limit ?? 60))
  ipcMain.handle(
    'sections:autoCards',
    (_e, id: number, opts?: { words?: number; sentences?: number }) =>
      autoCardsForSection(id, opts)
  )
  ipcMain.handle(
    'sections:createCard',
    (_e, id: number, front: string, back: string, page?: number | null) =>
      createSectionCard(id, front, back, page)
  )

  /* ---------------- 设置 ---------------- */
  ipcMain.handle('settings:get', () => ({ ...readConfig(), dataDir: DATA_DIR }))
  ipcMain.handle('settings:set', (_e, patch: Partial<AppConfig>) => {
    const cfg = writeConfig(patch)
    if (patch.theme) {
      // 壁纸模式不是系统深浅色，交给渲染进程按壁纸亮度自己决定
      nativeTheme.themeSource = patch.theme === 'wallpaper' ? 'system' : patch.theme
    }
    return cfg
  })

  /* ---------------- 壁纸 ---------------- */
  ipcMain.handle('wallpaper:pick', async () => {
    const win = getWindow()
    const res = await dialog.showOpenDialog(win!, {
      title: '选一张图片做壁纸',
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }],
      properties: ['openFile']
    })
    if (res.canceled || !res.filePaths.length) return null
    const src = res.filePaths[0]
    ensureDirs()

    // 之前是把原图直接 copy 过来、再 base64 整张塞给渲染进程，4K 截图能到十几 MB，
    // 每帧都要解码一张超大位图，选「自定义」壁纸后就非常卡。
    // 现在统一压到长边 2560 的 JPEG，体积通常 < 1MB，够 2K 屏用。
    const WALL_MAX_EDGE = 2560
    let out: Buffer
    try {
      let img = nativeImage.createFromPath(src)
      if (img.isEmpty()) throw new Error('无法识别的图片')
      const { width, height } = img.getSize()
      const longEdge = Math.max(width, height)
      if (longEdge > WALL_MAX_EDGE) {
        const scale = WALL_MAX_EDGE / longEdge
        img = img.resize(
          width >= height
            ? { width: WALL_MAX_EDGE, height: Math.round(height * scale) }
            : { width: Math.round(width * scale), height: WALL_MAX_EDGE }
        )
      }
      out = img.toJPEG(84)
      if (!out.length) out = fs.readFileSync(src)
    } catch {
      // nativeImage 读不了的格式（个别 webp/ bmp）就退回原文件，至少能用
      out = fs.readFileSync(src)
    }

    const name = 'wallpaper.jpg'
    const dst = path.join(MEDIA_DIR, name)
    // 只保留一张壁纸，换图时把旧的壁纸文件清掉
    for (const old of fs.readdirSync(MEDIA_DIR)) {
      if (old.startsWith('wallpaper.')) {
        try {
          fs.rmSync(path.join(MEDIA_DIR, old), { force: true })
        } catch {
          /* 旧文件删不掉不影响换新 */
        }
      }
    }
    fs.writeFileSync(dst, out)
    wallpaperCache = null
    const cfg = writeConfig({ wallpaper: name, theme: 'wallpaper' })
    return { ...cfg, dataDir: DATA_DIR }
  })

  /** 壁纸以 data URL 回传，渲染进程直接当背景用，不用开 file:// 权限 */
  ipcMain.handle('wallpaper:data', () => {
    if (wallpaperCache) return wallpaperCache
    const cfg = readConfig()
    if (!cfg.wallpaper) return null
    const file = path.join(MEDIA_DIR, cfg.wallpaper)
    if (!fs.existsSync(file)) return null
    try {
      const buf = fs.readFileSync(file)
      const ext = path.extname(file).slice(1).toLowerCase() || 'png'
      const mime = ext === 'jpg' || ext === 'jpeg' ? 'jpeg' : ext
      wallpaperCache = `data:image/${mime};base64,${buf.toString('base64')}`
      return wallpaperCache
    } catch {
      return null
    }
  })

  ipcMain.handle('wallpaper:clear', () => {
    const cfg = readConfig()
    wallpaperCache = null
    if (cfg.wallpaper) {
      try {
        fs.rmSync(path.join(MEDIA_DIR, cfg.wallpaper), { force: true })
      } catch {
        /* 清不掉就算了，配置里已经不再引用 */
      }
    }
    const next = writeConfig({ wallpaper: '', theme: 'dark' })
    nativeTheme.themeSource = 'dark'
    return { ...next, dataDir: DATA_DIR }
  })
  ipcMain.handle('settings:openDataDir', () => {
    shell.openPath(DATA_DIR)
    return DATA_DIR
  })

  /** 数据目录：路径 + 占用大小，设置页直接展示 */
  ipcMain.handle('settings:dataDir', () => {
    const walk = (dir: string, acc = { bytes: 0, files: 0 }): { bytes: number; files: number } => {
      let items: fs.Dirent[] = []
      try {
        items = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return acc
      }
      for (const it of items) {
        if (acc.files > 50_000) break
        const p = path.join(dir, it.name)
        try {
          if (it.isDirectory()) walk(p, acc)
          else if (it.isFile()) {
            acc.bytes += fs.statSync(p).size
            acc.files += 1
          }
        } catch {
          /* 单个文件读不到不影响整体统计 */
        }
      }
      return acc
    }
    const st = walk(DATA_DIR)
    return { dir: DATA_DIR, configFile: CONFIG_FILE, bytes: st.bytes, files: st.files }
  })

  /**
   * 改数据目录：选一个新文件夹 → 复制现有数据过去 → 记下位置 → 重启生效。
   * 不直接搬移是怕半路失败把库弄坏；复制成功才写指针，原目录留作回退。
   */
  ipcMain.handle('settings:changeDataDir', async () => {
    const win = getWindow()
    const res = await dialog.showOpenDialog(win!, {
      title: '选择新的数据目录（放数据库、书籍和图片）',
      properties: ['openDirectory', 'createDirectory'],
      buttonLabel: '用这个文件夹'
    })
    if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true }
    const target = path.join(res.filePaths[0], 'ZhiMaiData')
    const r = changeDataDir(target, true)
    if (!r.ok) return { ...r, canceled: false }
    const ask = await dialog.showMessageBox(win!, {
      type: 'question',
      title: '数据目录已切换',
      message: `新目录：${r.dir}`,
      detail: r.copied
        ? '现有数据已复制过去。重启知脉后生效（原目录保留，确认没问题后可以自己删）。'
        : '重启知脉后生效。',
      buttons: ['立即重启', '稍后'],
      defaultId: 0,
      cancelId: 1
    })
    if (ask.response === 0) {
      app.relaunch()
      app.exit(0)
    }
    return { ...r, canceled: false, restarting: ask.response === 0 }
  })

  ipcMain.handle('logs:open', () => {
    openLogFile()
    return logDir()
  })

  ipcMain.handle('logs:tail', (_e, lines = 300) => tailLog(Number(lines) || 300))

  /** 出处回跳：在系统里打开这本书（docx/epub 也能打开原文件） */
  ipcMain.handle('pdfs:openSource', async (_e, id: number) => {
    const row = db().prepare('SELECT path FROM pdfs WHERE id = ?').get(id) as any
    if (!row?.path) return false
    if (!fs.existsSync(row.path)) return false
    const err = await shell.openPath(row.path)
    return !err
  })
  ipcMain.handle('pdfs:locateQuote', async (_e, pdfId: number, page: number, query: string) =>
    locateQuote(pdfId, page, query)
  )
  ipcMain.handle('settings:backup', async () => {
    const win = getWindow()
    const stamp = new Date().toISOString().slice(0, 10)
    const res = await dialog.showSaveDialog(win!, {
      title: '导出备份',
      defaultPath: path.join(app.getPath('documents'), `Zhima-backup-${stamp}.zip`),
      filters: [{ name: 'ZIP 压缩包', extensions: ['zip'] }]
    })
    if (res.canceled || !res.filePath) return null
    const zip = new AdmZip()
    const dbFile = path.join(DATA_DIR, 'db.sqlite')
    if (fs.existsSync(dbFile)) zip.addLocalFile(dbFile)
    if (fs.existsSync(CONFIG_FILE)) zip.addLocalFile(CONFIG_FILE)
    zip.writeZip(res.filePath)
    return res.filePath
  })

  /* ---------------- apkg ---------------- */
  ipcMain.handle('apkg:export', async (_e, deckId: number) => {
    const deck = db().prepare('SELECT name FROM decks WHERE id = ?').get(deckId) as any
    const win = getWindow()
    const res = await dialog.showSaveDialog(win!, {
      title: '导出 apkg',
      defaultPath: path.join(app.getPath('documents'), `${deck?.name || 'deck'}.apkg`),
      filters: [{ name: 'Anki 牌组包', extensions: ['apkg'] }]
    })
    if (res.canceled || !res.filePath) return null
    const r = exportDeckToApkg(deckId, res.filePath)
    return { path: res.filePath, count: r.count, media: r.media }
  })

  // 指定路径版本：供自动化验收与脚本调用（不弹系统对话框）
  ipcMain.handle('apkg:import', async () => {
    const win = getWindow()
    const res = await dialog.showOpenDialog(win!, {
      title: '导入 apkg',
      filters: [{ name: 'Anki 牌组包', extensions: ['apkg'] }],
      properties: ['openFile']
    })
    if (res.canceled || !res.filePaths.length) return null
    try {
      return importApkg(res.filePaths[0])
    } catch (e: any) {
      if (e instanceof ApkgError) throw new Error(e.message)
      throw e
    }
  })

  // 修复：用原 apkg 回填被误映射的答案（先预览、再执行）
  /* ---------------- 窗口 ---------------- */
  ipcMain.handle('win:minimize', () => getWindow()?.minimize())
  ipcMain.handle('win:maximize', () => {
    const w = getWindow()
    if (!w) return false
    if (w.isMaximized()) w.unmaximize()
    else w.maximize()
    return w.isMaximized()
  })
  ipcMain.handle('win:close', () => getWindow()?.close())
  ipcMain.handle('win:isMaximized', () => getWindow()?.isMaximized() ?? false)
  // 全屏：小窗尺寸固定，但允许 F11 / 标题栏按钮铺满屏幕
  ipcMain.handle('win:fullscreen', () => {
    const w = getWindow()
    if (!w) return false
    w.setFullScreen(!w.isFullScreen())
    return w.isFullScreen()
  })

}
