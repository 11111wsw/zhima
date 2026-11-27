/**
 * 考点句抽取：从教材正文里捞「可以直接做成一张卡」的句子。
 *
 * 词卡（正面 = 一个词）本身复习价值很低 —— 「蛋白尿」这个正面你想不出要答什么。
 * 真正可复习的最小单位是句子里的一处硬信息：
 *
 *   原文：海拔 3500～4000m 时，动脉血氧饱和度降低到 90% 以下
 *   正面：海拔 3500～4000m 时，动脉血氧饱和度降低到 ____
 *   背面：原句（含来源页码）
 *
 * 只认三类铁证，认不出就不生成（宁可不判）：
 *   1. 数值 + 单位     剂量、阈值、时限
 *   2. 分级/分期       Ⅰ~Ⅳ 级、轻中重度
 *   3. 定义句式        X 是指 …
 *
 * 全部规则实现，不联网、不调模型。
 */
import { getDb } from './db'
import { splitSentences } from './sentences'

type PointKind = 'dose' | 'grade' | 'definition'

const BLANK = '____'

/** 只在「明确是等级」的地方挖空，避免把「分级」两个字本身挖掉 */
const GRADE_TOKEN = /(Ⅰ级|Ⅱ级|Ⅲ级|Ⅳ级|Ⅰ|Ⅱ|Ⅲ|Ⅳ|[1-4]级|轻度|中度|重度)/
/**
 * 数值 + 单位。两个边界必须卡死：
 *   前面不能是数字/逗号（否则 20,000 里的 000 会被当成独立数值）
 *   后面不能紧跟字母（否则 "000 genes" 会被当成 "000 g"）
 */
const DOSE_TOKEN =
  /(?<![\d,.])\d+(?:[.,]\d+)?\s*(?:mg|μg|ug|kg|g|ml|mL|L|U|IU|mmol|μmol|mmHg|kPa|%|次\/(?:分|min)|小时|分钟|天|周|Da|kDa)(?![A-Za-z])/gi
const DEF_SEP = /(是指|系指|称为|又称|定义为|是一种|其主要表现为|主要表现为)/

const KIND_WEIGHT: Record<PointKind, number> = {
  dose: 1.35,
  grade: 1.15,
  definition: 1.0
}

interface Candidate {
  front: string
  back: string
  quote: string
  page: number
  kind: PointKind
  weight: number
}

/** 临床实体锚点：句子里得先有个「在说某个病/某个指标」，挖空才有意义 */
const ANCHOR_ZH =
  /(血症|综合征|功能|剂量|浓度|分级|分期|细胞|细菌|病毒|抗体|蛋白|血压|心率|血糖|血钾|血钠|尿量|心电图|超声|用药|感染|炎症|肿瘤|阻塞|狭窄|衰竭|硬化|梗死|出血|水肿|休克|黄疸|结石|溃疡|反流|麻痹|癫痫|哮喘|贫血|糖尿)/
const ANCHOR_EN =
  /(dose|dosage|mg|ml|therapy|treatment|patients?|syndrome|disease|deficiency|infection|concentration|level|tumou?r|cancer|cell|gene|mutation|protein|receptor)/i

/** 挖空点紧贴这些符号（范围、比值、加减）时答案会有歧义，直接放弃这一句 */
const EDGE_CHARS = '～~-/±—至或和及'

const ADDRESS_NOISE =
  /(Department|Institute|University|Hospital|Center|Centre|Bank|Correspondence|E-?mail|Ontario|Toronto|Canada|U\.S\.A|USA|New York|London|Carolina|California)/

/** 挖空位置合不合法：两侧要有足够上下文，且不贴着范围/比值符号 */
function canBlank(s: string, start: number, len: number): boolean {
  if (start < 4) return false
  if (start + len > s.length - 2) return false
  const before = s[start - 1] || ''
  const after = s[start + len] || ''
  if (EDGE_CHARS.includes(before) || EDGE_CHARS.includes(after)) return false
  return true
}

/** 一句话里能不能找到一个明确的挖空点；找不到返回 null */
function buildPoint(sentence: string, page: number): Candidate | null {
  const s = sentence.trim()
  const isZh = /[\u4e00-\u9fff]/.test(s)
  // 长度下限：太短的几乎都是 PDF 列表被切碎的碎片（「推荐用量 ____/d。」），
  // 挖空后脱离上下文就没法答，宁可不生成。
  if (s.length < (isZh ? 26 : 40) || s.length > 190) return null
  // 以序号/圈码开头的碎片（①②③、（1）、1.）一律跳过
  if (/^[①②③④⑤⑥⑦⑧⑨⑩⑪⑫]/.test(s)) return null
  if (/^[（(]?\d{1,2}[)）.、]/.test(s)) return null
  // 英文小写开头的多半是上一句的续写片段（"expression of high levels of …"）
  if (!isZh && !/^[A-Z]/.test(s)) return null
  // 指向图表、目录、参考文献的句子做不出好卡
  if (/(见表|如图|图\s?\d|表\s?\d|参考文献|上页|下页)/.test(s)) return null
  if (/[？?]$/.test(s)) return null
  // 作者单位 / 通讯地址 / 基金号：论文首页满地都是，挖出来的空是邮编和城市名
  if (ADDRESS_NOISE.test(s)) return null
  // 锚点必须出现在句首附近 —— 主语在句子前半段，卡才答得出来
  if (!(isZh ? ANCHOR_ZH : ANCHOR_EN).test(isZh ? s.slice(0, 20) : s.slice(0, 60))) return null

  // 1. 数值 + 单位：全句只能有一处，多了就说明是多主体并列，宁可不判
  const doses = [...s.matchAll(DOSE_TOKEN)]
  if (doses.length === 1) {
    const m = doses[0]
    const start = m.index ?? -1
    if (start >= 0 && canBlank(s, start, m[0].length)) {
      const front = `${s.slice(0, start)}${BLANK}${s.slice(start + m[0].length)}`
      return { front, back: s, quote: s, page, kind: 'dose', weight: KIND_WEIGHT.dose }
    }
  }

  // 2. 分级 / 分期
  const grades = [...s.matchAll(new RegExp(GRADE_TOKEN.source, 'g'))]
  if (grades.length === 1) {
    const m = grades[0]
    const start = m.index ?? -1
    if (start >= 0 && canBlank(s, start, m[0].length)) {
      const front = `${s.slice(0, start)}${BLANK}${s.slice(start + m[0].length)}`
      return { front, back: s, quote: s, page, kind: 'grade', weight: KIND_WEIGHT.grade }
    }
  }

  // 3. 定义句式：X 是指 ____，背面给整句
  const d = DEF_SEP.exec(s)
  if (d) {
    const idx = (d.index ?? 0) + d[0].length
    const subject = s.slice(0, d.index ?? 0)
    if (subject.length >= 2 && subject.length <= 20 && s.length - idx >= 4) {
      return {
        front: `${subject}${d[0]}${BLANK}`,
        back: s,
        quote: s,
        page,
        kind: 'definition',
        weight: KIND_WEIGHT.definition
      }
    }
  }

  return null
}

/** 归一化后用来判重：去掉空白与标点，避免只差一个空格的两句都生成 */
function normKey(text: string): string {
  return text.replace(/[\s，。、；：""''（）()【】\[\]·—…]/g, '').slice(0, 80)
}

/**
 * 从一本已导入的 PDF 里抽考点句，写进收件箱（校验箱）等人工过审。
 * 每页最多 2 张，避免整章挤在同一页；总数受 maxN 限制。
 * range 用于「手动分节」：只在这个页区间里抽，并记下 sectionId。
 */
export function autoCardsFromSentences(
  pdfId: number,
  maxN = 30,
  range?: { startPage: number; endPage: number; sectionId?: number | null }
): number {
  const db = getDb()
  const rows = (
    range
      ? db
          .prepare(
            `SELECT page_no, text FROM pdf_pages
             WHERE pdf_id = ? AND page_no BETWEEN ? AND ? AND text IS NOT NULL ORDER BY page_no`
          )
          .all(pdfId, range.startPage, range.endPage)
      : db
          .prepare(
            'SELECT page_no, text FROM pdf_pages WHERE pdf_id = ? AND text IS NOT NULL ORDER BY page_no'
          )
          .all(pdfId)
  ) as { page_no: number; text: string }[]
  if (rows.length === 0) return 0

  // 越靠前的章节越基础，权重略高；同时按句子长度给一点惩罚（长句往往一卡多问）
  const candidates: Candidate[] = []
  for (const row of rows) {
    let got = 0
    for (const sentence of splitSentences(row.text || '')) {
      const c = buildPoint(sentence, row.page_no)
      if (!c) continue
      const lenPenalty = 1 / (1 + c.front.length / 130)
      candidates.push({ ...c, weight: c.weight * lenPenalty })
      if (++got >= 6) break // 每页最多先收 6 个候选，后面统一再挑
    }
  }
  if (candidates.length === 0) return 0

  // 同一句只留一条；正面过于相似（前 80 字归一后相同）也去重
  const seen = new Set<string>()
  const unique: Candidate[] = []
  for (const c of candidates.sort((a, b) => b.weight - a.weight)) {
    const k = normKey(c.front)
    if (!k || seen.has(k)) continue
    seen.add(k)
    unique.push(c)
  }

  const dupCard = db.prepare('SELECT 1 FROM cards WHERE front = ? AND deleted_at IS NULL LIMIT 1')
  const dupInbox = db.prepare(
    `SELECT 1 FROM inbox_items WHERE status = 'pending' AND raw_text = ? LIMIT 1`
  )
  const ins = db.prepare(
    `INSERT INTO inbox_items
      (raw_text, kind, detected_type, template, fields, media_id, status, risk_flags, entity_id,
       source_pdf_id, source_page, source_quote, section_id, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  )

  const now = Date.now()
  const perPage = new Map<number, number>()
  let made = 0
  for (const c of unique) {
    if (made >= maxN) break
    const used = perPage.get(c.page) ?? 0
    if (used >= 2) continue
    if (dupCard.get(c.front)) continue
    const raw = `${c.front}\n${c.quote}`
    if (dupInbox.get(raw)) continue

    ins.run(
      raw,
      'text',
      'plain',
      'plain',
      JSON.stringify({ front: c.front, back: c.back }),
      null,
      'pending',
      '[]',
      null,
      pdfId,
      c.page,
      c.quote,
      range?.sectionId ?? null,
      now,
      now
    )
    perPage.set(c.page, used + 1)
    made += 1
  }
  return made
}
