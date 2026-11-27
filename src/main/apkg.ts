import AdmZip from 'adm-zip'
import Database from 'better-sqlite3'
import { createHash } from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { getDb } from './db'
import { saveImageBuffer } from './media'
import { CACHE_DIR } from './config'
import { buildKeySet, cardKey } from './cardDedupe'
import type { ApkgImportResult } from '../shared/types'

export class ApkgError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

function stripHtml(input: string): string {
  return input
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim()
}

function ankiChecksum(text: string): number {
  const sha1 = createHash('sha1').update(stripHtml(text)).digest('hex')
  return parseInt(sha1.slice(0, 8), 16)
}

function guidOf(seed: string): string {
  return createHash('sha1').update(seed).digest('base64').slice(0, 10)
}

const ANKI_SCHEMA = `
CREATE TABLE col (id integer primary key, crt integer not null, mod integer not null, scm integer not null,
  ver integer not null, dty integer not null, usn integer not null, ls integer not null, conf text not null,
  models text not null, decks text not null, dconf text not null, tags text not null);
CREATE TABLE notes (id integer primary key, guid text not null, mid integer not null, mod integer not null,
  usn integer not null, tags text not null, flds text not null, sfld integer not null, csum integer not null,
  flags integer not null, data text not null);
CREATE TABLE cards (id integer primary key, nid integer not null, did integer not null, ord integer not null,
  mod integer not null, usn integer not null, type integer not null, queue integer not null, due integer not null,
  ivl integer not null, factor integer not null, reps integer not null, lapses integer not null, left integer not null,
  odue integer not null, odid integer not null, flags integer not null, data text not null);
CREATE TABLE revlog (id integer primary key, cid integer not null, usn integer not null, ease integer not null,
  ivl integer not null, lastIvl integer not null, factor integer not null, time integer not null, type integer not null);
CREATE TABLE graves (usn integer not null, oid integer not null, type integer not null);
CREATE INDEX ix_notes_usn on notes (usn);
CREATE INDEX ix_cards_usn on cards (usn);
CREATE INDEX ix_revlog_usn on revlog (usn);
CREATE INDEX ix_cards_nid on cards (nid);
CREATE INDEX ix_cards_sched on cards (did, queue, due);
CREATE INDEX ix_revlog_cid on revlog (cid);
CREATE INDEX ix_notes_csum on notes (csum);
`

function buildModelJson(modelId: number, now: number) {
  const mkField = (name: string, ord: number) => ({
    name,
    ord,
    sticky: false,
    rtl: false,
    font: 'Microsoft YaHei UI',
    size: 20,
    media: []
  })
  return {
    [String(modelId)]: {
      id: modelId,
      name: '知脉基础',
      type: 0,
      mod: now,
      usn: -1,
      sortf: 0,
      did: 1,
      tmpls: [
        {
          name: '正向',
          ord: 0,
          qfmt: '{{正面}}',
          afmt: '{{FrontSide}}<hr id=answer>{{背面}}<br>{{例句}}<br><span class="src">{{来源}}</span>',
          did: null,
          bqfmt: '',
          bafmt: '',
          bfont: '',
          bsize: 0
        }
      ],
      flds: [mkField('正面', 0), mkField('背面', 1), mkField('例句', 2), mkField('来源', 3)],
      css:
        '.card { font-family: "Microsoft YaHei UI", "Segoe UI", sans-serif; font-size: 20px; text-align: left; color: #1b1e24; background: #ffffff; padding: 16px; } .src { color: #7a7f8a; font-size: 13px; } img { max-width: 100%; height: auto; } .zhima-table { border-collapse: collapse; margin-top: 6px; } .zhima-table th, .zhima-table td { border: 1px solid #c8ccd4; padding: 4px 10px; text-align: left; vertical-align: top; } .zhima-table th { background: #f2f4f7; }',
      latexPre:
        '\\documentclass[12pt]{article}\\special{papersize=3in,5in}\\usepackage[utf8]{inputenc}\\usepackage{amssymb,amsmath}\\pagestyle{empty}\\setlength{\\parindent}{0in}\\begin{document}',
      latexPost: '\\end{document}',
      latexsvg: false,
      req: [[0, 'any', [0]]],
      tags: [],
      vers: [],
      sortfIndex: 0
    }
  }
}

function buildDeckJson(deckName: string, now: number) {
  return {
    '1': {
      id: 1,
      name: deckName,
      mod: now,
      usn: -1,
      collapsed: false,
      browserCollapsed: false,
      newToday: [0, 0],
      revToday: [0, 0],
      lrnToday: [0, 0],
      timeToday: [0, 0],
      conf: 1,
      desc: '',
      dyn: 0,
      extendNew: 0,
      extendRev: 0
    }
  }
}

const DCONF = {
  '1': {
    id: 1,
    name: 'Default',
    mod: 0,
    usn: -1,
    maxTaken: 60,
    autoplay: true,
    timer: 0,
    replayq: true,
    new: { delays: [1, 10], ints: [1, 4, 7], initialFactor: 2500, order: 1, perDay: 20, bury: false },
    rev: { perDay: 200, ease4: 1.3, fuzz: 0.05, ivlFct: 1, maxIvl: 36500, bury: false, hardFactor: 1.2 },
    lapse: { delays: [10], mult: 0, minInt: 1, leechFct: 0, leech: 0, leechAction: 1 },
    dyn: false
  }
}

function safePayload(raw: unknown): any {
  try {
    return raw ? JSON.parse(String(raw)) : {}
  } catch {
    return {}
  }
}

function esc(text: unknown): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\n/g, '<br>')
}

/** 把卡型 payload 展开成 Anki 能显示的 HTML（正面 / 背面） */
function renderCardFields(
  card: any,
  imgTag: string
): { front: string; back: string; example: string } {
  const payload = safePayload(card.payload)
  const type = card.card_type || 'basic'
  const example = esc(card.example || '')
  const withImg = (html: string) => html + (imgTag ? `<br>${imgTag}` : '')

  if (type === 'table') {
    const headers: string[] = Array.isArray(payload.headers) ? payload.headers : []
    const rows: string[][] = Array.isArray(payload.rows) ? payload.rows : []
    const head = headers.length
      ? `<thead><tr>${headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead>`
      : ''
    const body = `<tbody>${rows
      .map((r) => `<tr>${(Array.isArray(r) ? r : []).map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`)
      .join('')}</tbody>`
    return {
      front: withImg(esc(card.front || '')),
      back: headers.length || rows.length ? `<table class="zhima-table">${head}${body}</table>` : esc(card.back || ''),
      example
    }
  }

  if (type === 'mcq') {
    const options: string[] = Array.isArray(payload.options) ? payload.options : []
    const answer = Number(payload.answerIndex ?? -1)
    const list = options
      .map((o, i) => `${String.fromCharCode(65 + i)}. ${esc(o)}${i === answer ? ' ✓' : ''}`)
      .join('<br>')
    const answerLine =
      answer >= 0 && options[answer]
        ? `<b>答案：${String.fromCharCode(65 + answer)}. ${esc(options[answer])}</b>`
        : ''
    return {
      front: withImg(esc(payload.question || card.front || '')),
      back: [list, answerLine, payload.explain ? `<span class="src">${esc(payload.explain)}</span>` : '']
        .filter(Boolean)
        .join('<br>'),
      example
    }
  }

  if (type === 'case') {
    const head = [esc(payload.vignette || card.front || ''), payload.question ? `<b>${esc(payload.question)}</b>` : '']
      .filter(Boolean)
      .join('<br><br>')
    return {
      front: withImg(head),
      back: esc(payload.answer || card.back || ''),
      example
    }
  }

  if (type === 'occlusion') {
    const regions: any[] = Array.isArray(payload.regions) ? payload.regions : []
    const labels = regions.map((r, i) => `${i + 1}. ${esc(r?.label || `区域 ${i + 1}`)}`).join('<br>')
    return {
      front: withImg(esc(card.front || '')),
      back: labels ? `遮挡区域：<br>${labels}` : esc(card.back || ''),
      example
    }
  }

  return {
    front: withImg(esc(card.front || '')),
    back: esc(card.back || ''),
    example
  }
}

export function exportDeckToApkg(deckId: number, outPath: string): { count: number; media: number } {
  const db = getDb()
  const deck = db.prepare('SELECT * FROM decks WHERE id = ?').get(deckId) as any
  if (!deck) throw new ApkgError('DECK_NOT_FOUND', '牌组不存在')
  // 已删除的卡不进包（暂停/归档的仍然导出，用户可能需要备份）
  const cards = db
    .prepare('SELECT * FROM cards WHERE deck_id = ? AND deleted_at IS NULL ORDER BY id')
    .all(deckId) as any[]

  const now = Math.floor(Date.now() / 1000)
  const modelId = 1700000000001
  const crt = now - (now % 86400) + 4 * 3600 // 以凌晨 4 点为日界，近似 Anki 行为

  // 图片先进 zip，字段里只写文件名
  const zip = new AdmZip()
  const mediaIndex: Record<string, string> = {} // "0" -> "yika_ab12cd34.jpg"
  const mediaByName = new Map<string, string>() // name -> index
  const mediaLookup = db.prepare('SELECT sha1, path FROM media WHERE id = ?')

  const addMedia = (mediaId: number | null | undefined): string | null => {
    if (!mediaId) return null
    let row: any
    try {
      row = mediaLookup.get(mediaId)
    } catch {
      return null
    }
    if (!row?.path || !fs.existsSync(row.path)) return null
    const ext = (path.extname(row.path) || '.jpg').toLowerCase()
    const name = `yika_${String(row.sha1).slice(0, 12)}${ext}`
    const known = mediaByName.get(name)
    if (known !== undefined) return name
    const idx = String(mediaByName.size)
    mediaByName.set(name, idx)
    mediaIndex[idx] = name
    zip.addFile(idx, fs.readFileSync(row.path))
    return name
  }

  const tmpFile = path.join(CACHE_DIR, `export_${Date.now()}.anki2`)
  if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile)
  const adb = new Database(tmpFile)
  try {
    adb.exec(ANKI_SCHEMA)
    adb
      .prepare(
        'INSERT INTO col (id, crt, mod, scm, ver, dty, usn, ls, conf, models, decks, dconf, tags) VALUES (1,?,?,?,?,?,?,?,?,?,?,?,?)'
      )
      .run(
        crt,
        now * 1000,
        now * 1000,
        11,
        0,
        0,
        0,
        '{}',
        JSON.stringify(buildModelJson(modelId, now)),
        JSON.stringify(buildDeckJson(deck.name, now)),
        JSON.stringify(DCONF),
        '{}'
      )

    const insNote = adb.prepare(
      'INSERT INTO notes (id, guid, mid, mod, usn, tags, flds, sfld, csum, flags, data) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
    )
    const insCard = adb.prepare(
      'INSERT INTO cards (id, nid, did, ord, mod, usn, type, queue, due, ivl, factor, reps, lapses, left, odue, odid, flags, data) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
    )

    cards.forEach((c, idx) => {
      const noteId = Date.now() + idx
      const cardId = Date.now() + 100000 + idx
      const payload = safePayload(c.payload)
      const imgName = addMedia(c.media_id ?? payload.mediaId ?? null)
      const imgTag = imgName ? `<img src="${imgName}">` : ''
      const fields = renderCardFields(c, imgTag)
      const flds = [fields.front, fields.back, fields.example, esc(c.source_title || '')].join('\x1f')
      const tags = (c.tags || '')
        .split(/[,\s]+/)
        .filter(Boolean)
        .map((t: string) => ` ${t} `)
        .join('')
      insNote.run(noteId, guidOf(`${deckId}-${c.id}-${idx}`), modelId, now, -1, tags, flds, stripHtml(fields.front), ankiChecksum(fields.front), 0, '')
      const isNew = !c.reps || c.reps === 0
      if (isNew) {
        insCard.run(cardId, noteId, 1, 0, now, -1, 0, 0, idx + 1, 0, 0, 0, 0, 0, 0, 0, 0, '')
      } else {
        const dueDay = Math.max(0, Math.floor(c.due_at / 1000 / 86400 - crt / 86400))
        insCard.run(
          cardId,
          noteId,
          1,
          0,
          now,
          -1,
          2,
          2,
          dueDay,
          Math.max(1, Math.round(c.interval_days)),
          Math.round((c.ease || 2.5) * 1000),
          c.reps || 0,
          c.lapses || 0,
          0,
          0,
          0,
          0,
          ''
        )
      }
    })
  } finally {
    adb.close()
  }

  zip.addFile('collection.anki2', fs.readFileSync(tmpFile))
  zip.addFile('media', Buffer.from(JSON.stringify(mediaIndex)))
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  zip.writeZip(outPath)
  try {
    fs.unlinkSync(tmpFile)
  } catch {
    /* ignore */
  }
  return { count: cards.length, media: mediaByName.size }
}

const IMG_RE = /<img[^>]+src="([^"]+)"[^>]*>/gi
const SOUND_RE = /\[sound:([^\]]+)\]/gi

/**
 * 按**字段名语义**映射 anki 字段（不再死取前两个）。
 * 背景：很多中文 anki 模板的字段顺序是 [问题 | 《》 | 答案 | 引用 | ...]，
 * 直接取 flds[1] 会把「出处」当成答案，而真正的答案被丢弃。
 */
const FRONT_HINT = /问题|正面|题干|question|^front$|提问/i
const BACK_HINT = /答案|背面|answer|^back$|解答|结论/i
const SIDE_HINT = /引用|例子|例$|来源|出处|·源|联系|编码|备注|note|example|hint|提示|《》|参考/i

interface FieldPlan {
  frontIdx: number
  backIdx: number
  /** 作为「出处 / 备注」展示的字段下标 */
  extraIdx: number[]
  /** 全部字段名（写进 payload 便于以后追溯） */
  names: string[]
}

function planFields(names: string[], count: number): FieldPlan {
  const ok = names.length === count && count > 0
  if (!ok) {
    // 字段名拿不到：退回位置约定，但把第 3 个起的字段全部留作出处，绝不丢弃
    return {
      frontIdx: 0,
      backIdx: count > 1 ? 1 : -1,
      extraIdx: count > 2 ? Array.from({ length: count - 2 }, (_, i) => i + 2) : [],
      names: []
    }
  }
  let frontIdx = names.findIndex((n) => FRONT_HINT.test(n))
  let backIdx = names.findIndex((n) => BACK_HINT.test(n))
  if (frontIdx < 0) frontIdx = 0
  if (backIdx < 0 || backIdx === frontIdx) {
    // 没找到明确的答案字段：取第一个不是正面、也不是明显出处的字段
    backIdx = names.findIndex((n, i) => i !== frontIdx && !SIDE_HINT.test(n))
    if (backIdx < 0) backIdx = frontIdx === 0 ? (count > 1 ? 1 : -1) : 0
  }
  const extraIdx = names
    .map((_, i) => i)
    .filter((i) => i !== frontIdx && i !== backIdx)
  return { frontIdx, backIdx, extraIdx, names }
}

function clozeToBasic(text: string): { front: string; back: string; isCloze: boolean } {
  const re = /\{\{c\d+::([\s\S]*?)(?:::([\s\S]*?))?\}\}/g
  if (!re.test(text)) return { front: text, back: '', isCloze: false }
  const answers: string[] = []
  const front = text.replace(re, (_m, body: string) => {
    answers.push(String(body).split('|')[0])
    return '［…］'
  })
  return { front, back: answers.join('；'), isCloze: true }
}

function collectImages(html: string): string[] {
  const out: string[] = []
  let m: RegExpExecArray | null
  IMG_RE.lastIndex = 0
  while ((m = IMG_RE.exec(html))) out.push(m[1])
  return out
}

export function importApkg(filePath: string): ApkgImportResult & { decks: string[] } {
  if (!fs.existsSync(filePath)) throw new ApkgError('FILE_NOT_FOUND', '找不到该文件')
  const zip = new AdmZip(filePath)
  const entries = zip.getEntries().map((e) => e.entryName)
  const pick = ['collection.anki21', 'collection.anki2', 'collection.anki21b'].find((n) =>
    entries.includes(n)
  )
  if (!pick) throw new ApkgError('BAD_APKG', '这不是有效的 apkg 文件（缺少 collection 数据库）')
  if (pick === 'collection.anki21b') {
    throw new ApkgError(
      'APKG_ZSTD',
      '该 apkg 使用了 Anki 新版 zstd 压缩格式，暂不支持；请在 Anki 中导出为“支持旧版 Anki 的格式”后重试'
    )
  }

  const tmpDir = fs.mkdtempSync(path.join(CACHE_DIR, 'apkg-'))
  const dbFile = path.join(tmpDir, 'collection.db')
  fs.writeFileSync(dbFile, zip.readFile(pick) as Buffer)

  const db = getDb()
  const result: ApkgImportResult & { decks: string[] } = { deckName: '', added: 0, skipped: 0, decks: [] }

  // media 索引表：{"0":"a.jpg","1":"b.png"}
  let mediaMap: Record<string, string> = {}
  try {
    const raw = zip.readFile('media')
    if (raw) mediaMap = JSON.parse(raw.toString('utf8') || '{}')
  } catch {
    mediaMap = {}
  }
  const mediaIndexByName = new Map<string, string>()
  for (const [idx, name] of Object.entries(mediaMap)) mediaIndexByName.set(String(name), idx)

  const savedMedia = new Map<string, number | null>()
  const saveMedia = (name: string): number | null => {
    if (savedMedia.has(name)) return savedMedia.get(name)!
    try {
      const idx = mediaIndexByName.get(name)
      if (!idx) {
        savedMedia.set(name, null)
        return null
      }
      const entry = zip.getEntry(idx)
      if (!entry) {
        savedMedia.set(name, null)
        return null
      }
      const buf = entry.getData()
      if (/\.(png|jpe?g|gif|webp|bmp)$/i.test(name)) {
        const row = saveImageBuffer(buf, 'apkg')
        savedMedia.set(name, row.id)
        return row.id
      }
      savedMedia.set(name, null)
      return null
    } catch {
      savedMedia.set(name, null)
      return null
    }
  }

  const src = new Database(dbFile, { readonly: true })
  try {
    const col = src.prepare('SELECT models, decks FROM col LIMIT 1').get() as any
    const decksJson = JSON.parse(col?.decks || '{}')
    const modelsJson = JSON.parse(col?.models || '{}')
    const rows = src
      .prepare(
        `SELECT c.id AS cid, c.did AS did, n.flds AS flds, n.tags AS tags, n.mid AS mid
         FROM cards c JOIN notes n ON n.id = c.nid ORDER BY c.id`
      )
      .all() as any[]

    const ensureDeck = db.prepare('SELECT id FROM decks WHERE name = ?')
    const insDeck = db.prepare('INSERT INTO decks (name, created_at) VALUES (?, ?)')
    const insCard = db.prepare(
      `INSERT INTO cards (deck_id, front, back, example, source_pdf_id, source_page, source_title, tags,
         due_at, interval_days, ease, reps, lapses, state, created_at, updated_at,
         card_type, payload, media_id, algorithm_version)
       VALUES (?,?,?,?,NULL,NULL,'',?,?,0,2.5,0,0,'new',?,?,?,?,?,?)`
    )
    const now = Date.now()
    // 同一个包重复导入时，内容一致的卡直接跳过并计数（以前完全不判重）
    const existingKeys = buildKeySet(db)

    const tx = db.transaction(() => {
      for (const r of rows) {
        const deckMeta = decksJson[String(r.did)]
        let deckName: string = deckMeta?.name || '导入牌组'
        deckName = deckName.replace(/::/g, ' / ')
        let deckRow = ensureDeck.get(deckName) as any
        if (!deckRow) {
          const ins = insDeck.run(deckName, now)
          deckRow = { id: Number(ins.lastInsertRowid) }
          result.decks.push(deckName)
        }
        const model = modelsJson[String(r.mid)]
        const names: string[] = Array.isArray(model?.flds) ? model.flds.map((f: any) => String(f.name || '')) : []
        const parts = String(r.flds || '').split('\x1f')
        const plan = planFields(names, parts.length)
        const rawFront = parts[plan.frontIdx] || ''
        const rawBack = plan.backIdx >= 0 ? parts[plan.backIdx] || '' : ''
        // 其余字段（出处 / 引用 / 例子 / 联系 / 编码 …）全部保留为「出处/备注」，不再丢弃
        const rawExtra = plan.extraIdx
          .map((i) => parts[i] || '')
          .filter((x) => x.trim())
          .join('<br>')

        // 图片：抽出来存本地，字段里只留文字
        const imgNames = [...collectImages(rawFront), ...collectImages(rawBack)]
        let mediaId: number | null = null
        let missing = 0
        for (const n of imgNames) {
          const id = saveMedia(n)
          if (id) mediaId = mediaId ?? id
          else missing += 1
        }

        let front = stripHtml(rawFront.replace(IMG_RE, ' ').replace(SOUND_RE, ' '))
        let back = stripHtml(rawBack.replace(IMG_RE, ' ').replace(SOUND_RE, ' '))

        // cloze → 文本卡（问句挖空 + 答案串联）
        const cz = clozeToBasic(front)
        let cardType = 'basic'
        let payload: Record<string, unknown> = {}
        if (cz.isCloze) {
          cardType = 'basic'
          front = cz.front
          back = cz.back || back
          payload.cloze = true
        }
        if (mediaId) {
          cardType = 'image'
          payload.mediaId = mediaId
        }
        if (missing) payload.missingMedia = missing

        const example = stripHtml(rawExtra.replace(IMG_RE, ' ').replace(SOUND_RE, ' ')).trim()
        if (plan.names.length) payload.ankiFieldNames = plan.names
        if (!front) {
          result.skipped += 1
          continue
        }
        // 内容完全一致（忽略空白/标点/全半角）→ 视为重复
        const key = cardKey(front, back)
        if (existingKeys.has(key)) {
          result.skipped += 1
          continue
        }
        existingKeys.add(key)
        insCard.run(
          deckRow.id,
          front,
          back,
          example,
          String(r.tags || '').trim(),
          now,
          now,
          now,
          cardType,
          JSON.stringify(payload),
          mediaId,
          'fsrs-4.5'
        )
        result.added += 1
      }
    })
    tx()
    result.deckName = result.decks[0] || (decksJson[Object.keys(decksJson)[0]]?.name ?? '导入牌组')
  } finally {
    src.close()
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
  return result
}

/* ---------------- 修复：用原 apkg 回填被误映射的答案 ---------------- */

export interface RepairPlan {
  /** 该 apkg 里能识别的笔记数 */
  notes: number
  /** front 能在本地匹配到的卡数 */
  matched: number
  /** 其中「答案字段为空 / 疑似被写成了出处」、需要回填的卡数 */
  needsFix: number
  /** 字段映射预览（前 3 条） */
  sample: { front: string; back: string; example: string }[]
  fieldNames: string[]
}

export interface RepairResult {
  fixed: number
  skipped: number
  details: string[]
}

/** 从 apkg 读出一份「问题 → 正确答案 + 出处」的映射（复用与导入一致的字段语义与清洗） */
function readApkgAnswers(filePath: string): {
  map: Map<string, { back: string; example: string }>
  fieldNames: string[]
  sample: { front: string; back: string; example: string }[]
} {
  if (!fs.existsSync(filePath)) throw new ApkgError('NO_FILE', '找不到这个 apkg 文件')
  const zip = new AdmZip(filePath)
  const entry = zip.getEntry('collection.anki2') || zip.getEntry('collection.anki21')
  if (!entry) throw new ApkgError('NO_DB', '这个 apkg 里没有 collection 数据库，可能不是标准 Anki 导出包')

  let src: string | null = null
  for (const e of zip.getEntries()) {
    if (/^collection\.anki2\d*$/.test(e.entryName)) {
      src = e.entryName
      break
    }
  }
  if (!src) throw new ApkgError('NO_DB', '这个 apkg 里没有 collection 数据库')

  const tmp = path.join(os.tmpdir(), `zhima-repair-${Date.now()}.db`)
  fs.writeFileSync(tmp, zip.getEntry(src)!.getData())
  const db = new Database(tmp, { readonly: true })
  try {
    const colRow = db.prepare('SELECT models FROM col LIMIT 1').get() as any
    const models = JSON.parse(colRow?.models || '{}')
    let fieldNames: string[] = []
    for (const m of Object.values(models) as any[]) {
      if (Array.isArray(m?.flds) && m.flds.length > fieldNames.length) {
        fieldNames = m.flds.map((f: any) => String(f.name || ''))
      }
    }
    const notes = db.prepare('SELECT mid, flds FROM notes').all() as any[]
    const map = new Map<string, { back: string; example: string }>()
    const sample: { front: string; back: string; example: string }[] = []
    for (const n of notes) {
      const model = models[String(n.mid)]
      const names: string[] = Array.isArray(model?.flds) ? model.flds.map((f: any) => String(f.name || '')) : []
      const parts = String(n.flds || '').split('\x1f')
      const plan = planFields(names, parts.length)
      const clean = (x: string) => stripHtml(String(x || '').replace(IMG_RE, ' ').replace(SOUND_RE, ' ')).trim()
      const front = clean(parts[plan.frontIdx] || '')
      const back = plan.backIdx >= 0 ? clean(parts[plan.backIdx] || '') : ''
      const example = clean(plan.extraIdx.map((i) => parts[i] || '').filter((x) => x.trim()).join('\n'))
      if (!front) continue
      map.set(front, { back, example })
      if (sample.length < 3) sample.push({ front, back, example })
    }
    return { map, fieldNames, sample }
  } finally {
    db.close()
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* ignore */
    }
  }
}

/** 先算一遍要改什么（给用户看，不落库） */
export function planRepairFromApkg(filePath: string, deckId?: number): RepairPlan {
  const { map, fieldNames, sample } = readApkgAnswers(filePath)
  const db = getDb()
  const rows = db
    .prepare(
      `SELECT id, front, back, example FROM cards
       WHERE deleted_at IS NULL ${deckId ? 'AND deck_id = ?' : ''}`
    )
    .all(...(deckId ? [deckId] : [])) as any[]
  let matched = 0
  let needsFix = 0
  for (const r of rows) {
    const hit = map.get(String(r.front || '').trim())
    if (!hit) continue
    matched += 1
    if (needsRepairBack(String(r.back || ''), hit.back, hit.example)) needsFix += 1
  }
  return { notes: map.size, matched, needsFix, sample, fieldNames }
}

/** 什么时候判定「这张卡的答案是错的、需要回填」 */
function needsRepairBack(localBack: string, apkgBack: string, apkgExample: string): boolean {
  const b = (localBack || '').trim()
  if (!apkgBack) return false // apkg 里就没有答案，没什么可回填的
  if (!b) return true // 本地答案为空
  if (b === apkgBack) return false // 已经对了
  // 本地答案看起来是「出处」：形如《…》的标记，或与 apkg 的出处字段一致
  if (/^《.*》$/.test(b)) return true
  const exHead = (apkgExample || '').split('\n')[0]?.trim()
  if (exHead && b === exHead) return true
  return false
}

/** 真正执行回填。只动「空答案 / 疑似出处」的卡，不覆盖你手改过的内容。 */
export function repairFromApkg(filePath: string, deckId?: number): RepairResult {
  const { map } = readApkgAnswers(filePath)
  const db = getDb()
  const rows = db
    .prepare(
      `SELECT id, front, back, example FROM cards
       WHERE deleted_at IS NULL ${deckId ? 'AND deck_id = ?' : ''}`
    )
    .all(...(deckId ? [deckId] : [])) as any[]
  const upd = db.prepare('UPDATE cards SET back = ?, example = ?, updated_at = ? WHERE id = ?')
  const now = Date.now()
  let fixed = 0
  let skipped = 0
  const details: string[] = []
  const tx = db.transaction(() => {
    for (const r of rows) {
      const hit = map.get(String(r.front || '').trim())
      if (!hit) {
        skipped += 1
        continue
      }
      if (!needsRepairBack(String(r.back || ''), hit.back, hit.example)) {
        skipped += 1
        continue
      }
      // 出处：优先用 apkg 的出处字段；没有就把原来的本地 back 挪到 example（它本来就是出处）
      const nextExample = (hit.example || '').trim() || String(r.back || '').trim()
      const merged = (r.example || '').trim()
      upd.run(hit.back, merged && merged !== nextExample ? `${nextExample}\n${merged}` : nextExample, now, r.id)
      fixed += 1
      if (details.length < 5) {
        details.push(`#${r.id} ${String(r.front).slice(0, 16)}：答案由「${String(r.back).slice(0, 14)}」修正为「${hit.back.slice(0, 20)}」`)
      }
    }
  })
  tx()
  return { fixed, skipped, details }
}
