import type Database from 'better-sqlite3'

/**
 * 卡片查重（本地，不花 token）。
 *
 * 用户的实际抱怨是「同一张卡能无限次导进来」「自动制卡老收集重复知识点」。
 * 完全一致的字符串比对不够用：
 *   「心肌梗死」「心肌梗塞」「心肌梗死（MI）」是同一个知识点；
 *   「什么是心力衰竭？」和「心力衰竭」也是同一张卡。
 * 所以这里分两层：
 *   1) 归一化后的精确匹配（去掉标点、空白、全半角差异、问句尾巴）
 *   2) 字符二元组 Jaccard 相似度 ≥ 0.82 视为重复
 */

const PUNCT = /[\s\u3000，。；：、！？…—·「」『』“”‘’"'()（）\[\]【】《》<>\/\\|~`@#$%^&*+=_\-]+/g

/** 归一化：小写、去标点空白、去问句尾巴、全角转半角 */
export function normKey(s: string): string {
  let t = String(s || '')
  // 全角字母数字 → 半角
  t = t.replace(/[\uff01-\uff5e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
  t = t.replace(PUNCT, '')
  t = t.replace(/(是什么|的定义|是什么意思|什么意思|指的是什么|指什么|的定义是什么)$/g, '')
  return t.toLowerCase()
}

function bigrams(s: string): Set<string> {
  const out = new Set<string>()
  const t = normKey(s)
  if (t.length <= 2) {
    if (t) out.add(t)
    return out
  }
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2))
  return out
}

/** 0..1，1 = 完全一样 */
export function similarity(a: string, b: string): number {
  const A = bigrams(a)
  const B = bigrams(b)
  if (!A.size || !B.size) return 0
  let inter = 0
  for (const x of A) if (B.has(x)) inter += 1
  return inter / (A.size + B.size - inter)
}

export interface DupHit {
  kind: 'card' | 'inbox'
  id: number
  front: string
  score: number
}

export interface DupIndex {
  /** 有没有一模一样的知识点（含近义改写） */
  find(front: string, back?: string): DupHit | null
  size: number
}

/** 导入判重用的键：正反面都归一化，空白/标点/全半角差异不算新卡 */
export function cardKey(front: string, back: string): string {
  return `${normKey(front)}\u0000${normKey(back)}`
}

/**
 * 一次性把库里现有卡片读成键集合，导入时 O(1) 判重。
 *
 * 之前 apkg 导入完全没有判重：同一个包点两次「导入」就整包复制一遍，
 * 用户看到的就是「相同卡片可以无限重复导入」。
 * medpack 那边只比了原始字符串，大小写/空格/全角差一点就漏过去。
 */
export function buildKeySet(db: Database.Database): Set<string> {
  const rows = db
    .prepare("SELECT front, back FROM cards WHERE deleted_at IS NULL")
    .all() as { front: string; back: string }[]
  const set = new Set<string>()
  for (const r of rows) set.add(cardKey(r.front || '', r.back || ''))
  return set
}

const SIM_THRESHOLD = 0.82

/**
 * 把现有卡片和待审卡装进内存做索引。
 * 一次导入几千张卡也就几毫秒，比在 SQL 里写 UDF 简单可靠。
 */
export function buildDupIndex(db: Database.Database, opts: { includeCards?: boolean } = {}): DupIndex {
  const rows: { kind: 'card' | 'inbox'; id: number; front: string; back: string }[] = []

  if (opts.includeCards !== false) {
    try {
      const cards = db
        .prepare(
          `SELECT id, front, COALESCE(back, '') AS back FROM cards
           WHERE COALESCE(deleted_at, 0) = 0`
        )
        .all() as any[]
      for (const c of cards) rows.push({ kind: 'card', id: c.id, front: String(c.front || ''), back: String(c.back || '') })
    } catch {
      /* 老库没有 deleted_at 之类的列时不阻断导入 */
      const cards = db.prepare(`SELECT id, front, COALESCE(back, '') AS back FROM cards`).all() as any[]
      for (const c of cards) rows.push({ kind: 'card', id: c.id, front: String(c.front || ''), back: String(c.back || '') })
    }
  }

  try {
    const inbox = db
      .prepare(`SELECT id, fields, raw_text FROM inbox_items WHERE status = 'pending'`)
      .all() as any[]
    for (const it of inbox) {
      let front = ''
      try {
        const f = JSON.parse(it.fields || '{}')
        front = String(f.front || f.question || f.name || '')
      } catch {
        /* fields 坏了就用 raw_text 的第一行 */
      }
      if (!front) front = String(it.raw_text || '').split('\n')[0]
      rows.push({ kind: 'inbox', id: it.id, front, back: '' })
    }
  } catch {
    /* 收件箱表不存在时只管卡片 */
  }

  const exact = new Map<string, (typeof rows)[number]>()
  const byKey = new Map<string, (typeof rows)[number]>()
  for (const r of rows) {
    const k = normKey(r.front)
    if (!k) continue
    byKey.set(k, r)
    exact.set(`${k}\u0000${normKey(r.back)}`, r)
  }

  // 预计算 bigram 并按首字分桶：一次导入几百张卡、库里有几千张时也不会卡住
  const prepared = rows
    .map((r) => ({ row: r, key: normKey(r.front), bg: bigrams(r.front) }))
    .filter((x) => x.key)
  const buckets = new Map<string, typeof prepared>()
  for (const p of prepared) {
    const c = p.key[0]
    const arr = buckets.get(c)
    if (arr) arr.push(p)
    else buckets.set(c, [p])
  }

  return {
    size: rows.length,
    find(front: string, back?: string): DupHit | null {
      const k = normKey(front)
      if (!k) return null
      const hit0 = back ? exact.get(`${k}\u0000${normKey(back)}`) || byKey.get(k) : byKey.get(k)
      if (hit0) return { kind: hit0.kind, id: hit0.id, front: hit0.front, score: 1 }

      const bg = bigrams(front)
      const best: { row: (typeof rows)[number] | null; score: number } = { row: null, score: 0 }
      const scan = (list: typeof prepared) => {
        for (const p of list) {
          let inter = 0
          for (const x of bg) if (p.bg.has(x)) inter += 1
          const s = inter / Math.max(1, bg.size + p.bg.size - inter)
          if (s > best.score) {
            best.score = s
            best.row = p.row
            if (s > 0.98) return
          }
        }
      }
      // 先看同首字的（绝大多数近义改写首字相同），不够再全表兜底
      scan(buckets.get(k[0]) || [])
      if (best.score < SIM_THRESHOLD) scan(prepared)

      const hit = best.row
      if (hit && best.score >= SIM_THRESHOLD) {
        return { kind: hit.kind, id: hit.id, front: hit.front, score: best.score }
      }
      return null
    }
  }
}
