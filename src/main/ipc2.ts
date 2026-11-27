import { BrowserWindow, dialog, ipcMain } from 'electron'
import fs from 'fs'
import { getDb } from './db'
import * as terms from './terms'
import * as rootcause from './rootcause'
import * as weekly from './weekly'
import * as distractors from './distractors'
import * as provenance from './provenance'
import * as aiTools from './aiTools'
import * as printSheet from './printSheet'
import * as medpack from './medpack'
import * as exam from './exam'
import * as mindmap from './mindmap'
import * as readerState from './readerState'
import * as favorites from './favorites'
import * as jumps from './jumps'
import * as chapters from './chapters'
import * as thumbs from './thumbs'
import * as pagecards from './pagecards'
import { renderPagesToPng } from './pdfImport'
import { detect } from './inboxDetect'
import { listInbox, safeJson, riskFlagsFor } from './triage'
import { resolveEntity } from './terms'
import { saveImageBuffer, mediaDataUrl } from './media'
import * as versions from './versions'
import * as backup from './backup'
import * as review from './review'
import { FSRS_VERSION } from './fsrs'
import { applyQuickHotkey, currentQuickHotkey } from './hotkeys'
import * as leech from './leech'
import * as errors from './errors'
import * as goal from './goal'
import * as llm from './llm'
import * as aiCards from './aiCards'
import * as aiReview from './aiReview'
import type { Rating } from '../shared/types'

export interface QuickWindowApi {
  toggle: () => void
  hide: () => void
  show: () => void
}

const LAST_ACTION_KEY = 'triage:last'

function saveLastAction(action: any): void {
  getDb().prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)').run(LAST_ACTION_KEY, JSON.stringify(action))
}

function readLastAction(): any {
  const row = getDb().prepare('SELECT v FROM kv WHERE k = ?').get(LAST_ACTION_KEY) as any
  if (!row) return null
  try {
    return JSON.parse(row.v)
  } catch {
    return null
  }
}

function cleanupTrash(): void {
  const db = getDb()
  const cutoff = Date.now() - 7 * 24 * 3_600_000
  db.prepare('DELETE FROM inbox_items WHERE status = ? AND rejected_at IS NOT NULL AND rejected_at < ?').run(
    'trashed',
    cutoff
  )
}

export function registerIpc2(quick: QuickWindowApi): void {
  const db = () => getDb()

  /* ---------------- D1 收件箱 ---------------- */
  ipcMain.handle('inbox:detect', (_e, text: string) => detect(String(text || '')))

  ipcMain.handle(
    'inbox:create',
    (
      _e,
      payload: {
        raw: string
        template?: string
        fields?: Record<string, string>
        mediaId?: number | null
        kind?: string
        sourceQuote?: string
        sourcePdfId?: number | null
        sourcePage?: number | null
      }
    ) => {
      const raw = String(payload.raw || '').trim()
      const mediaId = payload.mediaId ?? null
      if (!raw && !mediaId) throw new Error('内容为空')
      const det = payload.template ? null : detect(raw)
      const template = payload.template || det?.template || 'plain'
      const fields = payload.fields || det?.fields || { front: raw.slice(0, 60), back: raw }
      const kind = payload.kind || (mediaId ? 'image' : 'text')
      const entity = resolveEntity(`${fields.front || ''} ${raw}`)
      const now = Date.now()
      const r = db()
        .prepare(
          `INSERT INTO inbox_items
            (raw_text, kind, detected_type, template, fields, media_id, status, risk_flags, entity_id,
             source_pdf_id, source_page, source_quote, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .run(
          raw,
          kind,
          det?.detectedType || template,
          template,
          JSON.stringify(fields),
          mediaId,
          'pending',
          '[]',
          entity?.canonical || null,
          payload.sourcePdfId ?? null,
          payload.sourcePage ?? null,
          payload.sourceQuote || raw,
          now,
          now
        )
      const row = db().prepare('SELECT * FROM inbox_items WHERE id = ?').get(Number(r.lastInsertRowid)) as any
      return {
        id: row.id,
        template: row.template,
        fields: safeJson(row.fields),
        media_id: row.media_id,
        risk_flags: riskFlagsFor({
          raw_text: row.raw_text,
          fields: safeJson(row.fields),
          source_quote: row.source_quote || ''
        })
      }
    }
  )

  ipcMain.handle('inbox:counts', () => {
    cleanupTrash()
    const rows = db().prepare('SELECT status, COUNT(*) AS c FROM inbox_items GROUP BY status').all() as any[]
    const map: Record<string, number> = { pending: 0, triaged: 0, trashed: 0 }
    for (const r of rows) map[r.status] = r.c
    return map
  })

  ipcMain.handle('inbox:list', (_e, opts: { status?: 'pending' | 'triaged' | 'trashed' | 'all'; limit?: number; offset?: number } = {}) => {
    cleanupTrash()
    return listInbox(opts)
  })

  ipcMain.handle('inbox:update', (_e, id: number, patch: { fields?: Record<string, string>; template?: string }) => {
    const dbv = db()
    const row = dbv.prepare('SELECT * FROM inbox_items WHERE id = ?').get(id) as any
    if (!row) return false
    const fields = patch.fields ? JSON.stringify(patch.fields) : row.fields
    dbv
      .prepare('UPDATE inbox_items SET fields = ?, template = ?, updated_at = ? WHERE id = ?')
      .run(fields, patch.template ?? row.template, Date.now(), id)
    return true
  })

  ipcMain.handle('inbox:trash', (_e, ids: number[]) => {
    const dbv = db()
    const now = Date.now()
    const prev: any[] = []
    const tx = dbv.transaction(() => {
      for (const id of ids) {
        const row = dbv.prepare('SELECT id, status, rejected_at FROM inbox_items WHERE id = ?').get(id) as any
        if (!row) continue
        prev.push(row)
        dbv.prepare('UPDATE inbox_items SET status = ?, rejected_at = ?, updated_at = ? WHERE id = ?').run(
          'trashed',
          now,
          now,
          id
        )
      }
    })
    tx()
    saveLastAction({ type: 'trash', prev, at: now })
    return { trashed: prev.length }
  })

  ipcMain.handle('inbox:restore', (_e, ids: number[]) => {
    const dbv = db()
    const now = Date.now()
    let n = 0
    const tx = dbv.transaction(() => {
      for (const id of ids) {
        const row = dbv.prepare('SELECT status FROM inbox_items WHERE id = ?').get(id) as any
        if (!row) continue
        dbv.prepare('UPDATE inbox_items SET status = ?, rejected_at = NULL, updated_at = ? WHERE id = ?').run(
          'pending',
          now,
          id
        )
        n += 1
      }
    })
    tx()
    return { restored: n }
  })

  /* 待删区里「彻底删除」：不等 7 天自动清理，用户点一次就真删 */
  ipcMain.handle('inbox:purge', (_e, ids: number[]) => {
    const dbv = db()
    let n = 0
    const tx = dbv.transaction(() => {
      const del = dbv.prepare("DELETE FROM inbox_items WHERE id = ? AND status = 'trashed'")
      for (const id of ids) n += del.run(id).changes
    })
    tx()
    return { purged: n }
  })

  /* keep：草稿转正，写入 cards（带版本留档） */
  const acceptInboxIds = (payload: { ids: number[]; deckId: number; nodeId?: number | null }) => {
      const dbv = db()
      const batch = versions.newBatchId('inbox')
      const createdIds: number[] = []
      const now = Date.now()
      const tx = dbv.transaction(() => {
        for (const id of payload.ids) {
          const it = dbv.prepare('SELECT * FROM inbox_items WHERE id = ?').get(id) as any
          if (!it || it.status === 'triaged') continue
          const f = safeJson(it.fields)
          const front = String(f.front || it.raw_text || '').slice(0, 500).trim()
          if (!front && !it.media_id) continue
          const entity = resolveEntity(`${front} ${it.raw_text}`)
          const r = dbv
            .prepare(
              `INSERT INTO cards (deck_id, front, back, example, source_pdf_id, source_page, source_title,
                 tags, due_at, interval_days, ease, reps, lapses, state, created_at, updated_at,
                 card_type, type_version, payload, media_id, entity_id, stability, difficulty, algorithm_version)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
            )
            .run(
              payload.deckId,
              front,
              String(f.back || ''),
              it.source_quote || it.raw_text || '',
              it.source_pdf_id ?? null,
              it.source_page ?? null,
              '',
              '',
              now,
              0,
              2.5,
              0,
              0,
              'new',
              now,
              now,
              it.media_id ? 'image' : 'basic',
              1,
              JSON.stringify({ template: it.template, fields: f, mediaId: it.media_id || null }),
              it.media_id || null,
              entity?.canonical || null,
              0,
              0,
              FSRS_VERSION
            )
          const cardId = Number(r.lastInsertRowid)
          versions.recordChange(cardId, 'create', null, batch)
          dbv
            .prepare('UPDATE inbox_items SET status = ?, card_id = ?, updated_at = ? WHERE id = ?')
            .run('triaged', cardId, now, id)
          if (payload.nodeId) {
            dbv
              .prepare('INSERT OR IGNORE INTO card_nodes (card_id, node_id, created_at) VALUES (?,?,?)')
              .run(cardId, payload.nodeId, now)
          }
          createdIds.push(cardId)
        }
      })
      tx()
      saveLastAction({ type: 'keep', ids: payload.ids, cardIds: createdIds, at: now })
      return { created: createdIds.length, cardIds: createdIds, batchId: batch }
  }
  ipcMain.handle('inbox:accept', (_e, payload: { ids: number[]; deckId: number; nodeId?: number | null }) =>
    acceptInboxIds(payload)
  )

  /* AI 校验：先给建议（不落库），用户确认后再 apply */
  ipcMain.handle('inbox:aiReview', (e, ids: number[], opts?: { limit?: number }) => {
    const total = Array.isArray(ids) ? ids.length : 0
    return aiReview.aiReviewInbox(Array.isArray(ids) ? ids : [], {
      ...(opts || {}),
      onProgress: (done, all) => {
        try {
          e.sender.send('inbox:aiReviewProgress', { done, total: all || total })
        } catch {
          /* 窗口关了就忽略 */
        }
      }
    })
  })
  ipcMain.handle('inbox:aiApply', (_e, payload: { items?: aiReview.AiReviewItem[]; deckId?: number }) => {
    const deckId = Number(payload?.deckId)
    if (!deckId) return { ok: false, error: '先选一个入库牌组' }
    const items = Array.isArray(payload?.items) ? payload!.items : []
    if (!items.length) return { ok: false, error: '没有要应用的条目' }
    const { keepIds, dropped } = aiReview.applyAiReview(items)
    const acc = keepIds.length ? acceptInboxIds({ ids: keepIds, deckId }) : { created: 0, cardIds: [] as number[] }
    return { ok: true, accepted: acc.created, dropped, reviewed: keepIds.length + dropped, cardIds: acc.cardIds }
  })

  ipcMain.handle('inbox:bulkTag', (_e, ids: number[], tags: string) => {
    const dbv = db()
    let n = 0
    const tx = dbv.transaction(() => {
      for (const id of ids) {
        const it = dbv.prepare('SELECT fields FROM inbox_items WHERE id = ?').get(id) as any
        if (!it) continue
        const f = safeJson(it.fields)
        f.tags = tags
        dbv.prepare('UPDATE inbox_items SET fields = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(f), Date.now(), id)
        n += 1
      }
    })
    tx()
    return { tagged: n }
  })

  /* 撤销上一次 triage 操作（单条或整批） */
  ipcMain.handle('triage:undo', () => {
    const action = readLastAction()
    if (!action) return { ok: false, message: '没有可撤销的操作' }
    const dbv = db()
    const now = Date.now()
    if (action.type === 'trash') {
      const tx = dbv.transaction(() => {
        for (const p of action.prev) {
          dbv.prepare('UPDATE inbox_items SET status = ?, rejected_at = ?, updated_at = ? WHERE id = ?').run(
            p.status,
            p.rejected_at,
            now,
            p.id
          )
        }
      })
      tx()
      dbv.prepare('DELETE FROM kv WHERE k = ?').run(LAST_ACTION_KEY)
      return { ok: true, restored: action.prev.length, type: 'trash' }
    }
    if (action.type === 'keep') {
      const tx = dbv.transaction(() => {
        for (const cardId of action.cardIds || []) {
          const before = versions.captureCard(cardId)
          if (before) {
            dbv.prepare('DELETE FROM cards WHERE id = ?').run(cardId)
            versions.recordDelete(cardId, before, versions.newBatchId('undo-keep'))
          }
        }
        for (const id of action.ids || []) {
          dbv.prepare('UPDATE inbox_items SET status = ?, card_id = NULL, updated_at = ? WHERE id = ?').run(
            'pending',
            now,
            id
          )
        }
      })
      tx()
      dbv.prepare('DELETE FROM kv WHERE k = ?').run(LAST_ACTION_KEY)
      return { ok: true, restored: (action.ids || []).length, type: 'keep' }
    }
    return { ok: false, message: '未知操作' }
  })

  /* ---------------- 媒体 ---------------- */
  ipcMain.handle('media:saveImage', (_e, data: Uint8Array, origin?: string) =>
    saveImageBuffer(Buffer.from(data), origin || 'clipboard')
  )
  ipcMain.handle('media:dataUrl', (_e, id: number) => mediaDataUrl(id))

  /* ---------------- D3 目录树 ---------------- */
  /* ---------------- D3 智能牌组 ---------------- */
  /* ---------------- D7 版本历史 ---------------- */
  ipcMain.handle('versions:undoBatch', (_e, batchId: string) => versions.undoBatch(batchId))
  ipcMain.handle('versions:recentBatches', () => versions.listRecentBatches())
  ipcMain.handle('versions:deletedCards', () => versions.listDeletedCards())
  ipcMain.handle('versions:recoverCard', (_e, cardId: number) => {
    const rows = db()
      .prepare("SELECT id FROM card_versions WHERE card_id = ? AND change_kind = 'delete' ORDER BY id DESC LIMIT 1")
      .get(cardId) as any
    if (!rows) return false
    return versions.rollbackTo(cardId, rows.id)
  })

  /* ---------------- D7 快照 ---------------- */
  ipcMain.handle('backup:list', () => backup.listSnapshots())
  ipcMain.handle('backup:create', async (_e, note?: string) => backup.createSnapshot('manual', note || ''))
  ipcMain.handle('backup:verify', (_e, id: number) => backup.verifySnapshot(id))
  ipcMain.handle('backup:restore', async (_e, id: number) => backup.restoreFromSnapshot(id))
  /* ---------------- D6 复习引擎 ---------------- */
  ipcMain.handle('review2:modes', (_e, scope: review.ReviewScope = {}) => review.modeCounts(scope))

  ipcMain.handle(
    'review2:start',
    (
      _e,
      mode: review.ReviewMode,
      scope: review.ReviewScope = {},
      intensity: review.ReviewIntensity = 'recall',
      surface: review.ReviewSurface = 'review'
    ) => review.startOrResume(mode, scope, intensity, surface)
  )
  ipcMain.handle(
    'review2:answer',
    (
      _e,
      sessionId: number,
      cardId: number,
      rating: Rating,
      opts?: {
        elapsedMs?: number
        timedOut?: boolean
        selectedOption?: string
        intensity?: string
        surface?: review.ReviewSurface
      }
    ) => review.answer(sessionId, cardId, rating, opts || {})
  )
  ipcMain.handle('review2:resumeLatest', () => review.resumeLatest())
  ipcMain.handle('review2:view', (_e, cardId: number) => review.recordView(cardId))
  ipcMain.handle('review2:undo', (_e, sessionId: number) => review.undoLast(sessionId))
  ipcMain.handle('review2:finish', (_e, sessionId: number) => review.finishSession(sessionId))
  ipcMain.handle('review2:explain', (_e, cardId: number) => review.explainCard(cardId))
  ipcMain.handle('review2:preview', (_e, cardId: number) => review.previewNext(cardId))
  ipcMain.handle('review2:session', (_e, sessionId: number) => review.getSession(sessionId))
  /* ---------------- leech（13） ---------------- */
  ipcMain.handle('leech:list', () => leech.listLeech())
  ipcMain.handle('leech:count', () => leech.leechCount())
  ipcMain.handle('leech:action', (_e, cardId: number, input: leech.LeechActionInput) =>
    leech.applyLeechAction(cardId, input)
  )

  /* ---------------- 错题本（14） ---------------- */
  ipcMain.handle('errors:count', (_e, limit?: number) => errors.byCount(limit))
  ipcMain.handle('errors:time', (_e, limit?: number) => errors.byTime(limit))
  ipcMain.handle('errors:queue', (_e, limit?: number) => errors.errorQueue(limit))
  ipcMain.handle('errors:manual', (_e, cardId: number) => errors.manualAdd(cardId))
  ipcMain.handle('errors:removeBatch', (_e, cardIds: number[]) => errors.removeBatch(cardIds))
  ipcMain.handle('errors:cardDetail', (_e, cardId: number) => errors.cardDetail(cardId))

  /* ---------------- AI 接入（LLM） ---------------- */
  /* ---------------- L1 术语归一 ---------------- */
  /* ---------------- 错题根因聚类 ---------------- */
  ipcMain.handle('rootcause:cluster', (_e, minCards?: number) => rootcause.cluster(minCards))
  ipcMain.handle('rootcause:reject', (_e, sig: string, rejected: boolean) => rootcause.rejectRootCause(sig, rejected))
  /* ---------------- 周报 ---------------- */
  ipcMain.handle('weekly:report', () => weekly.buildWeeklyReport())

  /* ---------------- X3 干扰项工厂 ---------------- */
  ipcMain.handle('distractors:generate', (_e, cardId: number) => distractors.generateMcq(cardId))
  ipcMain.handle('distractors:save', (_e, cardId: number) => distractors.saveMcqToInbox(cardId))

  /* ---------------- X1 出处反驳 ---------------- */
  ipcMain.handle('provenance:verifyDeck', (_e, deckId: number, opts?: any) => provenance.verifyDeck(deckId, opts || {}))
  ipcMain.handle('provenance:deckVerdicts', (_e, deckId: number) => provenance.deckVerdicts(deckId))
  /* ---------------- 36 病例推理链 ----------------
     这个功能完全靠联网模型生成病例，且界面上没有入口（「分析」页已删除），
     所以连同实现一起移除。保留 IPC 名字是为了让旧的 preload 调用拿到明确的失败而不是崩溃。 */
  const caseGone = () => ({ error: '病例推理已移除：这个功能依赖联网模型，当前版本不再提供' })
  /* ---------------- 16 打印与 PDF 复习册 ---------------- */
  ipcMain.handle('print:collect', (_e, opts: any) => printSheet.collectSheetCards(opts || {}))
  ipcMain.handle('print:export', (_e, cards: any[], opts: any, name: string, outPath?: string) => {
    const built = printSheet.buildSheetHtml(cards, opts)
    return printSheet.exportSheetPdf(built.html, name, outPath)
  })
  /* ---------------- 阅读位置 / 最近卡片 ---------------- */
  ipcMain.handle('reader:setLast', (_e, pdfId: number, page: number) => readerState.setLastRead(pdfId, page))
  ipcMain.handle('reader:last', () => readerState.getLastRead())
  ipcMain.handle('card:setLast', (_e, cardId: number) => readerState.setLastCard(cardId))
  ipcMain.handle('card:last', () => readerState.getLastCard())

  /* ---------------- 划词翻译（离线词表） ---------------- */
  ipcMain.handle('translate:run', (_e, text: string, opts?: any) => aiTools.translateText(text, opts || {}))

  /* ---------------- 收藏 ---------------- */
  ipcMain.handle('fav:groups', () => favorites.listGroups())
  ipcMain.handle('fav:createGroup', (_e, name: string, note?: string) => favorites.createGroup(name, note || ''))
  ipcMain.handle('fav:renameGroup', (_e, id: number, name: string) => favorites.renameGroup(id, name))
  ipcMain.handle('fav:deleteGroup', (_e, id: number) => favorites.deleteGroup(id))
  ipcMain.handle('fav:items', (_e, groupId: number) => favorites.listItems(groupId))
  ipcMain.handle('fav:cardGroups', (_e, cardId: number) => favorites.cardGroups(cardId))
  ipcMain.handle('fav:cardFavCounts', (_e, cardIds: number[]) => favorites.cardFavCounts(cardIds || []))
  ipcMain.handle('fav:setCardGroups', (_e, cardId: number, groupIds: number[]) =>
    favorites.setCardGroups(cardId, groupIds || [])
  )
  ipcMain.handle('fav:removeFromGroup', (_e, groupId: number, cardIds: number[]) =>
    favorites.removeFromGroup(groupId, cardIds || [])
  )
  /* ---------------- 首页「继续」随机入口 ---------------- */
  ipcMain.handle('jumps:options', (_e, limit?: number) => jumps.jumpOptions(limit ?? 4))

  /* ---------------- 导图 ---------------- */
  ipcMain.handle('mindmap:keyword', (_e, keyword: string, opts?: any) =>
    mindmap.buildKeywordMapWithAi(keyword, opts || {})
  )
  ipcMain.handle('mindmap:rejudge', (_e, keyword: string, nodes: any[]) =>
    mindmap.rejudgeKeywordMap(keyword, Array.isArray(nodes) ? nodes : [])
  )

  /* ---------------- 考一遍：出题 ---------------- */
  ipcMain.handle('exam:get', (_e, cardId: number) => exam.getExamQuestion(cardId))
  ipcMain.handle('exam:warm', (_e, cardIds: number[], limit?: number) =>
    exam.warmExamQuestions(cardIds, limit ?? 30)
  )
  ipcMain.handle('exam:stats', () => exam.examStats())
  ipcMain.handle('exam:buildAll', async (e, opts?: { force?: boolean }) =>
    exam.buildExamBank(opts || {}, (p) => {
      if (!e.sender.isDestroyed()) e.sender.send('exam:buildProgress', p)
    })
  )
  ipcMain.handle('exam:cancel', () => exam.cancelExamBuild())

  /* ---------------- 28 共享牌组（.medpack） ---------------- */
  ipcMain.handle('medpack:pick', async () => {
    const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0]
    const r = await dialog.showOpenDialog(win, {
      title: '选择要导入的共享包',
      filters: [{ name: '医学共享包', extensions: ['medpack', 'zip'] }],
      properties: ['openFile']
    })
    return r.canceled ? null : r.filePaths[0]
  })
  ipcMain.handle('medpack:pickSave', async (_e, defaultName: string) => {
    const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0]
    const r = await dialog.showSaveDialog(win, {
      title: '保存共享包',
      defaultPath: defaultName,
      filters: [{ name: '医学共享包', extensions: ['medpack'] }]
    })
    return r.canceled ? null : r.filePath
  })
  ipcMain.handle('medpack:export', (_e, opts: any) => medpack.exportMedpack(opts))
  ipcMain.handle('medpack:inspect', (_e, file: string) => medpack.inspectMedpack(file))
  ipcMain.handle('medpack:import', (_e, file: string, opts: any) => medpack.importMedpack(file, opts))
  /** 只拼版式不出文件（预览 / 自动化验证用） */
  /* ---------------- 每日目标（12） ---------------- */
  ipcMain.handle('goal:get', () => goal.getGoalConfig())
  ipcMain.handle('goal:set', (_e, patch: Partial<goal.GoalConfig>) => goal.setGoalConfig(patch))
  ipcMain.handle('goal:snapshot', () => goal.goalSnapshot())
  // 今日应学：从新卡池里抽出「每日目标」张，去掉今天已经答对过的
  ipcMain.handle('goal:learnQueue', () => goal.learnQueue())
  // 今日复习：FSRS 判定的到期旧卡，去掉今天已经答对过的
  ipcMain.handle('goal:reviewQueue', () => goal.reviewQueue())

  /* ---------------- 碎片模式（11） ---------------- */

  /* ---------------- 长篇 PDF 章节切分 ---------------- */
  ipcMain.handle('pdfs:chapters', (_e, pdfId: number) => chapters.detectChapters(pdfId))

  /* ---------------- 扫描件 / 图谱页 ---------------- */
  ipcMain.handle('pdfs:thinPages', (_e, pdfId: number) => pagecards.thinPages(pdfId))

  /* ---------------- 分节弹窗的页面缩略图 ---------------- */
  // 主进程按页渲染成小 JPEG 回传，渲染进程不读原始 PDF（185MB 的教材会把 UI 进程撑崩）
  ipcMain.handle('pdfs:thumbs', (_e, pdfId: number, pages: number[]) => thumbs.pageThumbs(pdfId, pages))
  ipcMain.handle('pdfs:thumbsRelease', () => thumbs.releaseThumbs())

  ipcMain.handle(
    'pdfs:pagesToCards',
    (
      _e,
      pdfId: number,
      pageNumbers: number[],
      opts: Parameters<typeof pagecards.pagesToImageCards>[2]
    ) => {
      const win = BrowserWindow.getAllWindows()[0]
      return pagecards.pagesToImageCards(pdfId, pageNumbers, opts, (p) =>
        win?.webContents.send('pdfs:progress', p)
      )
    }
  )

  /* ---------------- 快捷键 ---------------- */
  ipcMain.handle('hotkeys:get', () => ({ quickCapture: currentQuickHotkey() }))
  ipcMain.handle('hotkeys:update', (_e, accel: string) => applyQuickHotkey(accel))

  /* ---------------- 快速收集浮窗 ---------------- */
  ipcMain.handle('quick:hide', () => quick.hide())
  ipcMain.handle('quick:show', () => quick.show())

  /* ---------------- 模型接口（设置页） ---------------- */
  ipcMain.handle('llm:status', () => llm.llmStatus())
  ipcMain.handle('llm:presets', () => llm.llmPresets())
  ipcMain.handle('llm:test', () => llm.llmTest())

  /* ---------------- AI 制卡（按页范围 / 按张数） ---------------- */
  ipcMain.handle('ai:cards', (_e, input: Parameters<typeof aiCards.aiCards>[0]) => {
    const win = BrowserWindow.getAllWindows()[0]
    return aiCards.aiCards(input, (p) => win?.webContents.send('ai:cardsProgress', p))
  })
}
