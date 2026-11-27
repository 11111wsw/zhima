import { getDb } from './db'
import { llmJson, llmStatus, LlmError } from './llm'
import { buildDupIndex, cardKey } from './cardDedupe'
import { logLine } from './logger'

/**
 * AI 制卡（按页范围、按张数）。
 *
 * 用户反馈的两个问题是同一处代码造成的：
 *   1) 输入的页范围没被真正用上 —— 提示词里带的是「整本书前 N 页」；
 *   2) 提示「做出 20 张」，实际入库 80 张 —— 界面拿的是「计划数」，没拿真实插入数。
 *
 * 这里的做法：
 *   - 严格按 [from, to] 取页，分段送模型；
 *   - 每段要求 JSON 数组，逐条校验（页内、原文可溯源、长度合理）；
 *   - 入库前用本地查重（近义也算重复），返回的是**真实写进收件箱的条数**；
 *   - 不设「每段固定 10 条」这种硬上限，预算由用户填的张数决定。
 */

export interface AiCardsInput {
  pdfId: number
  from?: number
  to?: number
  count?: number
  /** 只做指定页（优先级高于 from/to） */
  pages?: number[]
}

export interface AiCardsProgress {
  stage: 'preparing' | 'drafting' | 'saving' | 'done'
  page: number
  total: number
  created: number
  message: string
}

export interface AiCardsResult {
  created: number
  skipped: number
  pages: number
  batches: number
  count: number
  /** 用户要求的张数（= count，单独给一份，界面直接显示「要 N 张 / 实际 M 张」） */
  requested: number
  /** 实际比要求少了几张（0 表示正好达标） */
  shortfall: number
  from: number
  to: number
  model: string
  errors: string[]
}

const SYSTEM = `你是医学教材的资深编辑，负责把教材正文改写成高质量的记忆卡。

硬性要求：
1. 一张卡只讲一个知识点；正面是一个明确、可回答的问题（不超过 30 字），不要「以下哪项正确」这类题面。
2. 背面是答案，不超过 120 字，必须包含关键数值、机制或鉴别点；不要空话、不要复述题干。
3. 每条卡必须能被原文直接支撑，不得推测、不得引入原文没有的内容。
4. 每条卡附 quote：从原文里原样摘 10~60 字作为依据（必须能在给出的正文里逐字找到）。
5. 跳过目录、页眉页脚、参考文献、习题编号、纯列表和重复表述。
6. 同一知识点只出一条；相近的合并成一条。
7. 只输出 JSON，不要解释文字，格式：
{"cards":[{"front":"问题","back":"答案","page":12,"quote":"原文片段","tags":"标签"}]}`

function normalizeText(s: string): string {
  return String(s || '')
    .replace(/[\s\u3000]+/g, '')
}

/** 把连续页按字符数打包，避免一次送太多把上下文挤爆 */
function packPages(pages: { page_no: number; text: string }[], maxChars = 3200): { page_no: number; text: string }[][] {
  const out: { page_no: number; text: string }[][] = []
  let cur: { page_no: number; text: string }[] = []
  let chars = 0
  for (const p of pages) {
    const t = String(p.text || '').trim()
    if (!t) continue
    if (cur.length && (chars + t.length > maxChars || cur.length >= 4)) {
      out.push(cur)
      cur = []
      chars = 0
    }
    cur.push({ page_no: p.page_no, text: t.slice(0, 6000) })
    chars += t.length
  }
  if (cur.length) out.push(cur)
  return out
}

export async function aiCards(
  input: AiCardsInput,
  onProgress?: (p: AiCardsProgress) => void
): Promise<AiCardsResult> {
  const db = getDb()
  const pdf = db.prepare('SELECT id, title, page_count FROM pdfs WHERE id = ?').get(input.pdfId) as any
  if (!pdf) throw new Error('找不到这本书，可能已经被删除了')

  const total = Math.max(1, Number(pdf.page_count) || 1)
  const from = Math.min(Math.max(1, Number(input.from) || 1), total)
  const to = Math.min(Math.max(from, Number(input.to) || total), total)
  const want = Math.min(500, Math.max(1, Number(input.count) || 20))

  const st = llmStatus()
  if (!st.configured) {
    throw new LlmError(
      st.keyBroken ? 'LLM_KEY_BROKEN' : 'LLM_UNSET',
      st.keyBroken
        ? '保存的 API Key 解不开了，到「设置 → 模型接口」重新填一次'
        : 'AI 制卡需要先在「设置 → 模型接口」配置 Base URL、API Key 和模型名'
    )
  }

  onProgress?.({
    stage: 'preparing',
    page: from,
    total,
    created: 0,
    message: `正在读取第 ${from}–${to} 页…`
  })

  const rows = input.pages?.length
    ? (db
        .prepare(
          `SELECT page_no, text FROM pdf_pages WHERE pdf_id = ? AND page_no IN (${input.pages
            .map(() => '?')
            .join(',')}) ORDER BY page_no`
        )
        .all(input.pdfId, ...input.pages) as { page_no: number; text: string }[])
    : (db
        .prepare('SELECT page_no, text FROM pdf_pages WHERE pdf_id = ? AND page_no BETWEEN ? AND ? ORDER BY page_no')
        .all(input.pdfId, from, to) as { page_no: number; text: string }[])

  if (!rows.length) throw new Error('这个页范围里没有正文，换个范围试试')

  const batches = packPages(rows)
  const dup = buildDupIndex(db)
  const ins = db.prepare(
    `INSERT INTO inbox_items
      (raw_text, kind, detected_type, template, fields, media_id, status, risk_flags, entity_id,
       source_pdf_id, source_page, source_quote, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  )

  let created = 0
  let skipped = 0
  const errors: string[] = []
  const now = Date.now()
  // 同一轮里先出的卡也要参与判重，否则模型会在相邻几段里把同一个知识点反复吐出来
  const seenKeys = new Set<string>()
  /** 已经出过的正面，回填给模型避免重复（第 2、3 轮补足时尤其重要） */
  const takenFronts: string[] = []

  const totalPages = batches.reduce((s, b) => s + b.length, 0)
  /** 每一段累计出过几张，用来在补足轮里只挑「欠账」的段 */
  const given: number[] = batches.map(() => 0)

  // 最多跑 3 轮：第一轮按页比例分张数，后面几轮专门把没凑够的补上。
  // 这样用户填 40 张、页范围也够长时，最后一定尽量落在 40 张，而不是「宁缺毋滥」给十几张。
  for (let pass = 0; pass < 3 && created < want; pass++) {
    let progressed = false
    for (let i = 0; i < batches.length && created < want; i++) {
      const batch = batches[i]
      const remainPages = batches.slice(i).reduce((s, b) => s + b.length, 0) || 1
      // 缺口按剩余页占比分配；单段最多 6 张——一次要太多会把 JSON 撑爆（max_tokens 截断后整段不可解析）
      const share = Math.ceil(((want - created) * batch.length) / remainPages)
      const ask = Math.max(1, Math.min(6, pass === 0 ? share : Math.min(6, want - created)))
      if (pass > 0 && given[i] >= batch.length * 3) continue

      const body = batch
        .map((p) => `【第 ${p.page_no} 页】\n${p.text}`)
        .join('\n\n')
        .slice(0, 12000)

      onProgress?.({
        stage: 'drafting',
        page: batch[0].page_no,
        total,
        created,
        message: `正在让模型读第 ${batch[0].page_no}–${batch[batch.length - 1].page_no} 页（已出 ${created}/${want} 张）`
      })

      let parsed: any
      let list: any[] = []
      // 模型偶尔会回一段解释文字或者漏结构，同一段正文重试一次通常就好了；
      // 密钥/地址这类错误重试没用，直接抛给用户。
      for (let attempt = 0; attempt < 2 && !list.length; attempt++) {
        try {
          parsed = await llmJson<{ cards?: any[] }>(
            SYSTEM,
            `这本书叫《${pdf.title}》。这一段是第 ${batch[0].page_no}–${batch[batch.length - 1].page_no} 页。` +
              `请给出正好 ${ask} 张卡：逐页扫过去，把这段里值得考的定义、机制、诊断标准、分级、剂量、鉴别点都做成卡，` +
              `凑满 ${ask} 张为止，不要少给；同一知识点只出一条。` +
              (takenFronts.length
                ? `\n\n下面这些卡已经出过，不要重复：\n${takenFronts.slice(-40).map((f) => `- ${f}`).join('\n')}`
                : '') +
              (attempt
                ? '\n\n上一次的回复不是可解析的 JSON。这次只输出 JSON 对象本身，形如 {"cards":[{"front":"…","back":"…","quote":"…","page":12}]}，不要解释、不要 markdown 代码块。'
                : '') +
              `\n\n${body}`,
            { maxTokens: Math.min(4000, 700 + ask * 260), temperature: attempt ? 0.15 : 0.35 }
          )
        } catch (e: any) {
          const msg = String(e?.message || e)
          errors.push(msg)
          logLine('warn', `aiCards batch ${batch[0].page_no}-${batch[batch.length - 1].page_no} 失败（第 ${attempt + 1} 次）：${msg}`)
          if (e?.code && /LLM_(OFF|UNSET|NO_KEY|KEY_BROKEN|HTTP|NETWORK)/.test(e.code)) throw e
          continue
        }
        list = Array.isArray(parsed?.cards) ? parsed.cards : Array.isArray(parsed) ? parsed : []
      }
      if (!list.length) {
        logLine('warn', `aiCards batch ${batch[0].page_no}-${batch[batch.length - 1].page_no} 没拿到卡片（第 ${pass + 1} 轮）`)
        continue
      }

    const pageText = new Map<number, string>()
    for (const p of batch) pageText.set(p.page_no, normalizeText(p.text))

    for (const raw of list) {
      if (created >= want) break
      const front = String(raw?.front || raw?.question || '').trim()
      const back = String(raw?.back || raw?.answer || '').trim()
      if (!front || !back) continue
      if (front.length < 4 || front.length > 60) continue
      if (back.length < 4 || back.length > 400) continue
      if (/^(以下|下列).*(正确|错误|哪项|哪个|哪几项)/.test(front)) continue

      let page = Number(raw?.page)
      if (!pageText.has(page)) page = batch[0].page_no
      const quote = String(raw?.quote || '').trim()
      const hay = pageText.get(page) || ''
      const quoteOk = quote.length >= 6 && hay.includes(normalizeText(quote))
      // 没有可溯源的原句就退一步用答案开头，但绝不硬编一段原文
      const finalQuote = quoteOk ? quote : ''

      if (dup.find(front, back)) {
        skipped += 1
        continue
      }
      const key = cardKey(front, back)
      if (seenKeys.has(key)) {
        skipped += 1
        continue
      }
      seenKeys.add(key)

      const tags = String(raw?.tags || '').trim().slice(0, 60)
      const rawText = `${front}\n${back}`
      ins.run(
        rawText,
        'ai',
        'plain',
        'plain',
        JSON.stringify({ front, back, tags }),
        null,
        'pending',
        quoteOk ? '[]' : JSON.stringify([{ code: 'NO_SOURCE', label: '未在原文找到依据' }]),
        null,
        input.pdfId,
        page,
        finalQuote,
        now,
        now
      )
      created += 1
      given[i] += 1
      takenFronts.push(front.slice(0, 40))
      progressed = true
    }
    }
    if (!progressed) break // 这一轮一张都没出，再跑也是白花 token
  }

  onProgress?.({
    stage: 'done',
    page: to,
    total,
    created,
    message: created
      ? `已生成 ${created} 张待审卡${created < want ? `（要求 ${want} 张，差 ${want - created} 张）` : ''}`
      : '没有生成新卡（可能这些页已经有卡了）'
  })

  logLine(
    'info',
    `aiCards pdf=${input.pdfId} pages=${from}-${to} want=${want} created=${created} skipped=${skipped} batches=${batches.length}`
  )
  return {
    created,
    skipped,
    pages: rows.length,
    batches: batches.length,
    count: want,
    requested: want,
    shortfall: Math.max(0, want - created),
    from,
    to,
    model: st.model,
    errors
  }
}
