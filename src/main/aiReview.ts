import { getDb } from './db'
import { llmJson, llmStatus } from './llm'
import { logLine } from './logger'

/**
 * AI 校验（校验收件箱里的待审卡）。
 *
 * 一次取若干张 pending，按「保留 / 改写 / 弃掉」逐张判定：
 *   keep —— 题干清楚、答案正确，直接可入库；
 *   fix  —— 知识点有价值但题干含糊/一卡多问，给出改写后的 front/back；
 *   drop —— 碎片、页眉页码噪声、无法自洽，直接弃。
 * 返回的结果只做**建议**，真正写入要等用户在界面上确认（applyAiReview）。
 */

export interface AiReviewItem {
  id: number
  action: 'keep' | 'fix' | 'drop'
  front: string
  back: string
  reason: string
  origin: { front: string; back: string }
  changed: boolean
}

export interface AiReviewResult {
  ok: boolean
  items: AiReviewItem[]
  pendingLeft: number
  judged?: number
  needApi?: boolean
  error?: string
}

const SYSTEM =
  '你是医学复习卡的审校员，任务是判断待审卡片能不能进复习库，并把不合格的卡改写成能直接背的卡。只输出 JSON，不要多余文字。'

function prompt(list: { id: number; front: string; back: string; quote: string }[]): string {
  return `下面是 ${list.length} 张待审卡片（id / 正面 / 背面 / 原文出处）。逐张判断：

- 保留 keep：问题明确、答案正确且自洽，直接入库。
- 改写 fix：知识点有价值，但题干含糊、答案过长、一卡多问、缺语境或术语不规范 —— 请给出改写后的 front / back。
- 弃掉 drop：碎片、页码噪声、无法自洽、纯叙述没有可考的点、答案与题干不匹配。

改写要求：一卡只考一个点；front 要能被回答（问句或术语），不超过 60 字；back 用 1~3 句说清，保留原文的数值与分级；不要编造原文没有的内容。

只输出这种 JSON：{"items":[{"id":12,"action":"keep|fix|drop","front":"改写后的正面（keep 时可留空）","back":"改写后的背面（keep 时可留空）","reason":"20 字内说明理由"}]}

待审卡片：${JSON.stringify(list)}`
}

function safeJson(s: any): any {
  try {
    return typeof s === 'string' ? JSON.parse(s) : s || {}
  } catch {
    return {}
  }
}

/** 单批发给模型的张数：太多会漏判，太少又慢，12 张是实测比较稳的一档 */
const BATCH = 12
/** 一次最多校验多少张，防止误点「全选」把上千条一次塞给模型 */
const MAX_PER_RUN = 200

export async function aiReviewInbox(
  ids: number[],
  opts: { limit?: number; onProgress?: (done: number, total: number) => void } = {}
): Promise<AiReviewResult> {
  const st = llmStatus()
  const pendingLeft = () =>
    Number((getDb().prepare("SELECT COUNT(*) AS c FROM inbox_items WHERE status = 'pending'").get() as any)?.c || 0)
  if (!st.configured) {
    return {
      ok: false,
      items: [],
      pendingLeft: pendingLeft(),
      needApi: true,
      error: '还没配置模型接口：到「设置 → 模型接口」填好 Base URL、API Key 与模型名'
    }
  }
  const db = getDb()
  const wanted = Array.isArray(ids) ? ids.map((x) => Number(x)).filter((x) => Number.isFinite(x)) : []
  const cap = Math.min(Math.max(1, Number(opts.limit) || wanted.length || BATCH), MAX_PER_RUN)
  const picked = wanted.slice(0, cap)
  const rows: any[] = []
  for (const id of picked) {
    const r = db.prepare("SELECT * FROM inbox_items WHERE id = ? AND status = 'pending'").get(id) as any
    if (r) rows.push(r)
  }
  if (!rows.length) return { ok: true, items: [], pendingLeft: pendingLeft() }

  const toItem = (r: any, sug: any): AiReviewItem => {
    const f = safeJson(r.fields)
    let action = String(sug?.action || 'keep').toLowerCase()
    if (!['keep', 'fix', 'drop'].includes(action)) action = 'keep'
    const front = String(sug?.front || '').trim().slice(0, 300)
    const back = String(sug?.back || '').trim().slice(0, 1200)
    const originFront = String(f.front || '').trim()
    const originBack = String(f.back || '').trim()
    const fixed = action === 'fix' && !!(front || back)
    return {
      id: r.id,
      action: (fixed ? 'fix' : action) as AiReviewItem['action'],
      front: fixed ? front || originFront : originFront,
      back: fixed ? back || originBack : originBack,
      reason: String(sug?.reason || '').slice(0, 40),
      origin: { front: originFront, back: originBack },
      changed: fixed && ((!!front && front !== originFront) || (!!back && back !== originBack))
    }
  }

  const items: AiReviewItem[] = []
  let done = 0
  let failedBatches = 0
  let lastError = ''
  for (let i = 0; i < rows.length; i += BATCH) {
    const chunk = rows.slice(i, i + BATCH)
    const list = chunk.map((r) => {
      const f = safeJson(r.fields)
      return {
        id: r.id,
        front: String(f.front || '').slice(0, 120),
        back: String(f.back || '').slice(0, 220),
        quote: String(r.source_quote || '').slice(0, 160)
      }
    })
    try {
      const data: any = await llmJson(SYSTEM, prompt(list), { maxTokens: 2600, temperature: 0.2 })
      const arr = Array.isArray(data?.items) ? data.items : []
      const byId = new Map<number, any>()
      for (const it of arr) {
        const id = Number(it?.id)
        if (Number.isFinite(id)) byId.set(id, it)
      }
      for (const r of chunk) items.push(toItem(r, byId.get(r.id)))
    } catch (e: any) {
      failedBatches += 1
      lastError = String(e?.message || e)
      logLine('warn', `aiReview 第 ${Math.floor(i / BATCH) + 1} 批失败：${lastError}`)
    }
    done += chunk.length
    try {
      opts.onProgress?.(done, rows.length)
    } catch {
      /* 进度回调失败不影响主流程 */
    }
  }

  if (!items.length && failedBatches) {
    return { ok: false, items: [], pendingLeft: pendingLeft(), error: lastError }
  }
  return {
    ok: true,
    items,
    pendingLeft: pendingLeft(),
    judged: items.length,
    error: failedBatches ? `有 ${failedBatches} 批没拿到结果，可再点一次重试：${lastError}` : undefined
  }
}

/** 把用户确认过的建议写回收件箱：fix 改字段、drop 移入待删区，keep 原样。返回可入库的 id。 */
export function applyAiReview(items: AiReviewItem[]): { keepIds: number[]; dropped: number } {
  const db = getDb()
  const now = Date.now()
  const keepIds: number[] = []
  let dropped = 0
  const tx = db.transaction(() => {
    for (const it of Array.isArray(items) ? items : []) {
      const id = Number(it?.id)
      if (!id) continue
      const row = db.prepare('SELECT id, status, fields FROM inbox_items WHERE id = ?').get(id) as any
      if (!row || row.status !== 'pending') continue
      if (String(it.action) === 'drop') {
        db.prepare("UPDATE inbox_items SET status = 'trashed', rejected_at = ?, updated_at = ? WHERE id = ?").run(
          now,
          now,
          id
        )
        dropped += 1
        continue
      }
      const f = safeJson(row.fields)
      const front = String(it.front ?? f.front ?? '').trim().slice(0, 500)
      const back = String(it.back ?? f.back ?? '')
      if (front !== String(f.front || '').trim() || back !== String(f.back || '')) {
        db.prepare('UPDATE inbox_items SET fields = ?, updated_at = ? WHERE id = ?').run(
          JSON.stringify({ ...f, front, back }),
          now,
          id
        )
      }
      keepIds.push(id)
    }
  })
  tx()
  return { keepIds, dropped }
}
