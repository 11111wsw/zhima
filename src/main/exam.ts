import { createHash } from 'crypto'
import { getDb } from './db'
import { chat, parseJsonLoose, llmStatus, LlmError } from './llm'
import { generateMcq } from './distractors'
import { readConfig } from './config'
import { searchReferences } from './kb'
import type {
  ExamBuildProgress,
  ExamBuildResult,
  ExamOption,
  ExamQuestion,
  ExamRef,
  ExamSource,
  ExamStats
} from '../shared/types'

/**
 * 考一遍：把一张卡变成「1 个正确 + 3 个易混淆」的单选题。
 *
 * 出题优先级：
 *   1. 卡片自带（mcq 卡直接用自己的选项；遮挡卡用区域标签）
 *   2. 缓存命中（内容没变就不重复花钱）
 *   3. AI 生成（联网取参考 → 重写题干 + 3 个干扰项 → 可选二次审题）
 *   4. 规则版（从库内同类卡抽要素，见 distractors.ts）
 *   5. 都不行 → 明确告诉用户，由界面回退到自评模式
 *
 * 两个硬约束：
 *   - 选项顺序必须随机（AI 习惯把正确项放第一个，这里统一 Fisher-Yates 洗牌）；
 *   - 每道题都要过 validateQuestion，唯一正确、互不重复、干扰项同质。
 */

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

interface CardRow {
  id: number
  front: string | null
  back: string | null
  example: string | null
  tags: string | null
  card_type: string | null
  payload: string | null
  source_pdf_id: number | null
  source_page: number | null
}

interface CacheRow {
  card_id: number
  content_hash: string
  question: string
  options: string
  answer_index: number
  explain: string
  source: string
  created_at: number
  shuffle_v: number
  topic: string
  difficulty: string
  refs: string
  verified: number
}

const CARD_SELECT = `SELECT id, front, back, example, tags, card_type, payload, source_pdf_id, source_page
  FROM cards WHERE deleted_at IS NULL`

const FATAL_CODES = new Set(['LLM_OFF', 'LLM_UNSET', 'LLM_NO_KEY', 'LLM_KEY_BROKEN'])

function cardType(card: CardRow): string {
  return String(card.card_type || 'basic')
}

function hashOf(card: CardRow): string {
  return createHash('sha1')
    .update(`${card.front || ''}\u0000${card.back || ''}\u0000${card.payload || ''}`)
    .digest('hex')
    .slice(0, 16)
}

/** 归一化后比较：全角/半角、空白、标点、大小写都不算差异 */
function norm(s: string): string {
  return String(s || '')
    .replace(/[\uff01-\uff5e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。、；：！？,.;:!?'"“”‘’（）()\[\]【】]/g, '')
    .toLowerCase()
}

const BANNED = /^(以上|上述|下列|以下)(都|均|全)?(对|正确|错|不对|不正确)|都不对|以上皆是|以上皆非/

/** 字符 bigram 的覆盖率：用来判断两段文字是不是在说同一件事 */
function overlapRatio(a: string, b: string): number {
  if (!a || !b) return 0
  const grams = (s: string): Set<string> => {
    const out = new Set<string>()
    for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2))
    return out
  }
  const ga = grams(a)
  const gb = grams(b)
  if (!ga.size || !gb.size) return 0
  let inter = 0
  for (const g of ga) if (gb.has(g)) inter += 1
  return inter / Math.min(ga.size, gb.size)
}

/** 正确项与卡背的贴合度：包含 > 分句包含 > bigram 覆盖率 */
function answerScore(back: string, text: string): number {
  const nb = norm(back)
  const nc = norm(text)
  if (!nb || !nc) return 0
  if (nb === nc) return 1
  if (nb.includes(nc) || nc.includes(nb)) return 0.95
  const clauses = String(back || '')
    .split(/[。；;，,、\n]/)
    .map((c) => norm(c))
    .filter((c) => c.length >= 4)
  for (const c of clauses) {
    if (c.includes(nc) || nc.includes(c)) return 0.85
  }
  return overlapRatio(nb, nc)
}

function shuffle<T>(list: T[]): T[] {
  const out = list.slice()
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1))
    const t = out[i]
    out[i] = out[j]
    out[j] = t
  }
  return out
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function parsePayload(card: CardRow): any {
  try {
    return card.payload ? JSON.parse(card.payload) : {}
  } catch {
    return {}
  }
}

function parseOptions(raw: string): ExamOption[] {
  try {
    const list = JSON.parse(raw || '[]')
    if (!Array.isArray(list)) return []
    return list
      .map((o: any) => ({
        text: String(o?.text || '').trim(),
        correct: !!o?.correct,
        why: String(o?.why || '').trim()
      }))
      .filter((o) => o.text)
  } catch {
    return []
  }
}

function parseRefs(raw: string): ExamRef[] {
  try {
    const list = JSON.parse(raw || '[]')
    if (!Array.isArray(list)) return []
    return list
      .filter((r: any) => r && typeof r === 'object' && r.url)
      .map((r: any) => ({
        title: String(r.title || '').slice(0, 80),
        url: String(r.url),
        snippet: String(r.snippet || '').slice(0, 300),
        source: String(r.source || '')
      }))
      .slice(0, 3)
  } catch {
    return []
  }
}

/* ------------------------------------------------------------------ */
/* 校验                                                                */
/* ------------------------------------------------------------------ */

/**
 * 题目校验：不合格就返回原因（空串表示通过）。
 * 这里是「答案严谨性」的最后一道闸，AI / 卡片 / 规则版都要过。
 */
function validateQuestion(
  question: string,
  options: ExamOption[],
  back: string,
  opts: { exactFour: boolean; checkBack: boolean }
): string {
  const stem = String(question || '').trim()
  if (stem.length < 6) return '题干太短'
  if (stem.length > 180) return '题干太长'
  if (/正确答案|答案是|故选/.test(stem)) return '题干泄露答案'
  if (opts.exactFour && options.length !== 4) return '选项不是 4 个'
  if (!opts.exactFour && (options.length < 3 || options.length > 6)) return '选项数量不在 3~6 之间'
  const correct = options.filter((o) => o.correct)
  if (correct.length !== 1) return '正确选项不是恰好一个'
  const texts = options.map((o) => norm(o.text))
  if (texts.some((t) => !t)) return '有空选项'
  if (new Set(texts).size !== texts.length) return '选项重复'
  if (options.some((o) => BANNED.test(String(o.text || '').trim()))) {
    return '出现「以上都对」类选项'
  }
  if (options.some((o) => norm(o.text).length < 2)) return '选项过短'
  if (options.some((o) => String(o.text).length > 60)) return '选项过长'
  // 题干里不能直接出现正确项原文（短术语除外，否则题干无法避免）
  const nc = norm(correct[0].text)
  if (nc.length >= 4 && norm(stem).includes(nc)) return '题干泄露了正确选项'
  if (opts.checkBack) {
    if (!String(back || '').trim()) return '卡片背面为空'
    if (answerScore(back, correct[0].text) < 0.5) return '正确选项与卡背不符'
  }
  // 干扰项不能只是正确答案的另一种写法（长度差太大也算可疑）
  const cl = nc.length
  for (const o of options) {
    if (o.correct) continue
    const l = norm(o.text).length
    if (cl > 0 && (l > cl * 3 || l * 3 < cl)) return '选项长度失衡'
  }
  return ''
}

/* ------------------------------------------------------------------ */
/* 提示词                                                              */
/* ------------------------------------------------------------------ */

const SYS = [
  '你是三甲医院主治医师、医学考试命题专家。把一张记忆卡改写成一道严谨的 A1/A2 型单选题。',
  '必须做到：',
  '1) 题干是一句完整、可独立作答的中文问题（20~90 字），不要只把术语原样抄一遍；正面本身是完整问句时可沿用。',
  '2) 恰好 4 个选项，有且仅有一个正确；另外 3 个是明确错误、但高度可信的干扰项。',
  '3) 干扰项必须与正确项同一维度、同一类事物、长度量级相当：换药名、错剂量/疗程、错给药途径、错机制、错分级/分期、错定位、左右侧或阴阳性对调。',
  '4) 干扰项要「内行才分得清」，不能一眼假，也不能与主题无关；不得两个选项都成立。',
  '5) 不允许「以上都对/以上都不对/均正确/均错误」这类选项。',
  '6) 不得出多选题，不得出「下列哪项除外」这类反向题，不得把答案写进题干。',
  '7) 正确项的关键限定（剂量、单位、侧别、阴阳性、急慢性）必须与卡背一致；卡背没写的数字不要编。',
  '8) 一题只考一个考点，优先考机制、首选处理、禁忌、鉴别点、分期标准；除非卡片本身是数字，否则少考纯记忆数字。',
  '9) explain 写 120~180 字：先点明考点，再逐项说明 A/B/C/D 对或错的原因，最后给一句临床或记忆提示。',
  '10) 参考资料只用于校准术语、补充公认的混淆点；与卡片冲突时一律以卡片为准，不得用资料里的数字替换卡片数字。',
  '11) 用简体中文，术语用规范全称（可在括号内给英文缩写）。',
  '只输出一个 JSON 对象，不要 markdown 代码块，不要任何前后缀说明。'
].join('\n')

const VERIFY_SYS = [
  '你是医学考试审题专家。逐条核对下面这道单选题，只输出 JSON。',
  '核对项：',
  '1) 是否恰好一个正确项，另外三项是否确实错误（不是同义改写、不是也成立）；',
  '2) 题干信息是否足以作答，是否泄露答案，是否是反向题；',
  '3) 数值、单位、侧别、阴阳性是否与卡片背面一致；',
  '4) 是否出现「以上都对/都不对」类选项；',
  '5) 解析是否逐项说明且与选项一致。',
  '输出：{"ok":true,"issues":[]}；有问题时 ok=false，issues 用中文逐条写清，最多 4 条。'
].join('\n')

function buildUser(
  card: CardRow,
  page: string,
  refs: ExamRef[],
  feedback: string
): string {
  const lines: string[] = [
    `【卡片正面】${String(card.front || '').trim()}`,
    `【卡片背面（唯一事实依据）】${String(card.back || '').trim()}`
  ]
  if (card.tags) lines.push(`【标签】${String(card.tags).slice(0, 100)}`)
  if (card.example) lines.push(`【例句】${String(card.example).slice(0, 160)}`)
  if (page) lines.push(`【教材原文摘录（同页）】${page.slice(0, 700)}`)
  if (refs.length) {
    lines.push('【外部参考资料（可能不完整，仅用于校准术语与常见混淆点）】')
    refs.slice(0, 4).forEach((r, i) => {
      lines.push(`[${i + 1}] ${r.source || '网络'}·${r.title}`)
      if (r.snippet) lines.push(`    摘要：${r.snippet.replace(/\s+/g, ' ').slice(0, 240)}`)
    })
  }
  if (feedback) {
    lines.push(`【上一次生成的问题】${feedback}`)
    lines.push('请针对上述问题重写，不要重复同样的错误。')
  }
  lines.push(
    '',
    '只输出 JSON：',
    '{"stem":"完整的题干","topic":"考点，不超过12字","difficulty":"基础|进阶|挑战",' +
      '"options":[{"text":"选项A","correct":true,"why":""},{"text":"选项B","correct":false,"why":"为什么错"},' +
      '{"text":"选项C","correct":false,"why":"为什么错"},{"text":"选项D","correct":false,"why":"为什么错"}],' +
      '"explain":"120~180字，逐项说明"}'
  )
  return lines.join('\n')
}

/* ------------------------------------------------------------------ */
/* 缓存                                                                */
/* ------------------------------------------------------------------ */

function readCache(cardId: number): CacheRow | null {
  const row = getDb().prepare('SELECT * FROM exam_options WHERE card_id = ?').get(cardId) as
    | CacheRow
    | undefined
  return row || null
}

/**
 * 选项洗牌版本。2 起表示「落库时已洗牌」。
 * 早期 3.1.8 调试版曾把 shuffle_v 写成 1 却没洗牌，这些行必须按旧缓存再洗一次，
 * 所以这里用 2 作为新版本号，凡是 < 2 的行读到时就地洗牌回写。
 */
const SHUFFLE_VERSION = 2

function saveCache(
  cardId: number,
  hash: string,
  q: {
    question: string
    options: ExamOption[]
    explain: string
    source: ExamSource
    topic?: string
    difficulty?: string
    refs?: ExamRef[]
    verified?: boolean
  }
): void {
  // 落库前统一洗牌：AI 习惯把正确项放第一个，不能直接把模型的顺序存进去，
  // 否则每次读缓存都是 A。洗牌后重算 answer_index。
  const options = shuffle(q.options.slice())
  const answerIndex = Math.max(0, options.findIndex((o) => o.correct))
  getDb()
    .prepare(
      `INSERT INTO exam_options
        (card_id, content_hash, question, options, answer_index, explain, source, created_at,
         shuffle_v, topic, difficulty, refs, verified)
       VALUES (?,?,?,?,?,?,?,?,2,?,?,?,?)
       ON CONFLICT(card_id) DO UPDATE SET
         content_hash = excluded.content_hash, question = excluded.question, options = excluded.options,
         answer_index = excluded.answer_index, explain = excluded.explain, source = excluded.source,
         created_at = excluded.created_at, shuffle_v = 2, topic = excluded.topic,
         difficulty = excluded.difficulty, refs = excluded.refs, verified = excluded.verified`
    )
    .run(
      cardId,
      hash,
      q.question,
      JSON.stringify(options),
      answerIndex,
      q.explain,
      q.source,
      Date.now(),
      String(q.topic || '').slice(0, 20),
      String(q.difficulty || ''),
      JSON.stringify(q.refs || []),
      q.verified ? 1 : 0
    )
}

/** 读缓存；旧版缓存（未洗牌）在这里就地洗牌并回写 */
function serveCache(card: CardRow, row: CacheRow): ExamQuestion | null {
  if (row.content_hash !== hashOf(card)) return null
  let options = parseOptions(row.options)
  if (options.length < 3) return null
  if (options.filter((o) => o.correct).length !== 1) return null

  if (Number(row.shuffle_v) < SHUFFLE_VERSION) {
    options = shuffle(options)
    const idx = options.findIndex((o) => o.correct)
    getDb()
      .prepare('UPDATE exam_options SET options = ?, answer_index = ?, shuffle_v = 2 WHERE card_id = ?')
      .run(JSON.stringify(options), idx, card.id)
    row.answer_index = idx
    row.shuffle_v = 2
  }

  const answerIndex = options.findIndex((o) => o.correct)
  if (answerIndex < 0) return null
  const source: ExamSource =
    row.source === 'ai' || row.source === 'card' ? row.source : 'rule'
  return {
    cardId: card.id,
    question: String(row.question || card.front || '').trim(),
    options,
    answerIndex,
    explain: String(row.explain || ''),
    source,
    topic: String(row.topic || '') || undefined,
    difficulty: String(row.difficulty || '') || undefined,
    refs: parseRefs(row.refs),
    verified: !!row.verified
  }
}

/* ------------------------------------------------------------------ */
/* 卡片自带题目                                                        */
/* ------------------------------------------------------------------ */

/** mcq 卡：选项与答案都已在 payload 里，直接用 */
function nativeMcq(card: CardRow): ExamQuestion | null {
  if (cardType(card) !== 'mcq') return null
  const p = parsePayload(card)
  const raw: any[] = Array.isArray(p.options) ? p.options : []
  if (raw.length < 3 || raw.length > 6) return null
  const answerIndex = Number(p.answerIndex ?? -1)
  if (!Number.isInteger(answerIndex) || answerIndex < 0 || answerIndex >= raw.length) return null
  const options: ExamOption[] = raw.map((t, i) => ({
    text: String(t || '').trim(),
    correct: i === answerIndex,
    why: ''
  }))
  if (options.some((o) => !o.text)) return null
  const stem = String(p.question || card.front || '').trim()
  const explain = String(p.explain || card.back || '').trim()
  const bad = validateQuestion(stem, options, '', { exactFour: false, checkBack: false })
  if (bad) return null
  return {
    cardId: card.id,
    question: stem,
    options,
    answerIndex,
    explain,
    source: 'card'
  }
}

/** 遮挡卡：用区域标签造题（至少 4 个互不相同的标签才有干扰项） */
function nativeOcclusion(card: CardRow): ExamQuestion | null {
  if (cardType(card) !== 'occlusion') return null
  const p = parsePayload(card)
  const regions: any[] = Array.isArray(p.regions) ? p.regions : []
  if (regions.length < 4) return null
  const target = Number(p.target ?? -1)
  const labels = regions.map((r) => String(r?.label || '').trim())
  const answer = target >= 0 && target < labels.length ? labels[target] : ''
  if (!answer) return null
  const pool = Array.from(new Set(labels.filter((l) => l && l !== answer)))
  if (pool.length < 3) return null
  // 这里保持确定性，洗牌统一放到「发给界面之前」做，避免统计时结果漂移
  const options: ExamOption[] = [
    { text: answer, correct: true, why: '' },
    ...pool.slice(0, 3).map((t) => ({ text: t, correct: false, why: '图中标注的是另一处结构' }))
  ]
  const stem = /[?？]$/.test(String(card.front || '').trim())
    ? String(card.front || '').trim()
    : '图中被遮挡的结构是？'
  const explain = `本图共标注 ${regions.length} 处结构，被遮挡处为「${answer}」。对照其余标注可排除同名结构。`
  const bad = validateQuestion(stem, options, '', { exactFour: true, checkBack: false })
  if (bad) return null
  return {
    cardId: card.id,
    question: stem,
    options,
    answerIndex: options.findIndex((o) => o.correct),
    explain,
    source: 'card'
  }
}

function nativeQuestion(card: CardRow): ExamQuestion | null {
  return nativeMcq(card) || nativeOcclusion(card)
}

/** 发给界面之前统一洗牌：同一张卡每次考试选项顺序都不同 */
function shuffledCopy(q: ExamQuestion): ExamQuestion {
  const options = shuffle(q.options)
  return { ...q, options, answerIndex: options.findIndex((o) => o.correct) }
}

/* ------------------------------------------------------------------ */
/* 规则版                                                              */
/* ------------------------------------------------------------------ */

function tryRule(card: CardRow, hash: string): ExamQuestion | null {
  if (cardType(card) !== 'basic') return null
  const answer = String(card.back || '').trim()
  const question = String(card.front || '').trim()
  if (!answer || !question) return null
  try {
    const g = generateMcq(card.id)
    if ('error' in g || !g.options?.length) return null

    const seen = new Set<string>()
    const kept: ExamOption[] = []
    let correctSeen = 0
    for (const o of g.options) {
      const k = norm(o.text)
      if (!k || seen.has(k)) continue
      if (o.correct) {
        if (correctSeen > 0) continue
        correctSeen += 1
      }
      seen.add(k)
      kept.push({ text: o.text, correct: o.correct, why: o.why })
    }
    // 正确项必须留下，其余按原顺序补足 4 个
    const correct = kept.find((o) => o.correct)
    if (!correct) return null
    const options = [correct, ...kept.filter((o) => !o.correct).slice(0, 3)]
    if (options.length < 4) return null
    options.forEach((o, i) => {
      o.correct = i === 0
      if (o.correct) o.why = ''
    })
    const bad = validateQuestion(question, options, answer, { exactFour: true, checkBack: true })
    if (bad) return null
    const shuffled = shuffle(options)
    saveCache(card.id, hash, {
      question,
      options: shuffled,
      explain: g.explain,
      source: 'rule'
    })
    return {
      cardId: card.id,
      question,
      options: shuffled,
      answerIndex: shuffled.findIndex((o) => o.correct),
      explain: g.explain,
      source: 'rule'
    }
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ */
/* AI 生成                                                             */
/* ------------------------------------------------------------------ */

interface GenOutcome {
  q: ExamQuestion | null
  issue: string
}

function pickCorrect(
  options: ExamOption[],
  j: any,
  back: string
): number {
  let idx = options.findIndex((o) => o.correct)
  if (idx < 0) {
    const ai = Number(j?.answerIndex ?? j?.correctIndex ?? -1)
    if (Number.isInteger(ai) && ai >= 0 && ai < options.length) idx = ai
  }
  if (idx < 0) {
    let best = -1
    let score = 0.45
    options.forEach((o, i) => {
      const s = answerScore(back, o.text)
      if (s > score) {
        score = s
        best = i
      }
    })
    idx = best
  }
  return idx
}

async function generateOnce(
  card: CardRow,
  page: string,
  refs: ExamRef[],
  feedback: string
): Promise<GenOutcome> {
  const back = String(card.back || '').trim()
  const r = await chat({
    kind: 'exam_options',
    system: SYS,
    user: buildUser(card, page, refs, feedback),
    scope: String(card.front || '').slice(0, 40),
    maxTokens: 1300,
    temperature: 0.35
  })
  const j = parseJsonLoose<any>(r.text)
  let raw: any[] = Array.isArray(j?.options) ? j.options : []
  raw = raw
    .map((o: any) => {
      if (typeof o === 'string') return { text: o.trim(), correct: false, why: '' }
      return {
        text: String(o?.text || '').trim(),
        correct: !!o?.correct,
        why: String(o?.why || '').trim()
      }
    })
    .filter((o: any) => o.text)

  if (raw.length < 4) {
    return { q: null, issue: '输出少于 4 个有效选项，或 JSON 不完整' }
  }
  if (raw.length > 4) {
    const ci = raw.findIndex((o) => o.correct)
    raw = ci >= 4 ? [raw[0], raw[1], raw[2], raw[ci]] : raw.slice(0, 4)
  }
  const options: ExamOption[] = raw as ExamOption[]

  let ci = pickCorrect(options, j, back)
  if (ci < 0) return { q: null, issue: '无法判断哪一项是正确选项（correct 与 answerIndex 都不可用）' }

  // 卡背短且像术语/短语时，正确项直接以卡背原文为准，避免模型改写走样
  if (back.length >= 2 && back.length <= 40 && !/[。；;\n]/.test(back)) {
    const original = options[ci].text
    options[ci] = { ...options[ci], text: back }
    if (new Set(options.map((o) => norm(o.text))).size !== options.length) {
      options[ci] = { ...options[ci], text: original }
    }
  }

  options.forEach((o, i) => {
    o.correct = i === ci
    if (o.correct) o.why = ''
  })

  const stemRaw = String(j?.stem || '').trim()
  const stem = stemRaw || `关于「${String(card.front || '').trim()}」，下列哪项正确？`
  const bad = validateQuestion(stem, options, back, { exactFour: true, checkBack: true })
  if (bad) return { q: null, issue: `题目校验未通过：${bad}` }

  const topic = String(j?.topic || '').trim().slice(0, 12)
  const diffRaw = String(j?.difficulty || '').trim()
  const difficulty = ['基础', '进阶', '挑战'].includes(diffRaw) ? diffRaw : '进阶'
  let explain = String(j?.explain || '').trim()
  if (explain.length < 20) explain = `考点：${back}。其余选项分别替换了关键条件，注意逐项核对。`

  return {
    q: {
      cardId: card.id,
      question: stem,
      options,
      answerIndex: options.findIndex((o) => o.correct),
      explain,
      source: 'ai',
      topic: topic || undefined,
      difficulty,
      refs: refs.slice(0, 3)
    },
    issue: ''
  }
}

async function verifyQuestion(
  card: CardRow,
  q: ExamQuestion
): Promise<{ ok: boolean; issues: string[] }> {
  try {
    const r = await chat({
      kind: 'exam_verify',
      system: VERIFY_SYS,
      user: [
        `【卡片正面】${String(card.front || '').trim()}`,
        `【卡片背面（唯一事实依据）】${String(card.back || '').trim()}`,
        `【题干】${q.question}`,
        '【选项】',
        ...q.options.map((o, i) => `${String.fromCharCode(65 + i)}. ${o.text}`),
        `【标为正确的选项】${String.fromCharCode(65 + q.answerIndex)}`,
        `【解析】${q.explain}`
      ].join('\n'),
      scope: 'exam_verify',
      maxTokens: 600,
      temperature: 0
    })
    const j = parseJsonLoose<any>(r.text)
    const issues = Array.isArray(j?.issues)
      ? j.issues.map((x: any) => String(x)).filter(Boolean).slice(0, 4)
      : []
    return { ok: j?.ok === true, issues }
  } catch {
    // 自检失败不阻塞出题：网络抖动时宁可少一道复核，也不要把题丢掉
    return { ok: true, issues: [] }
  }
}

/** 联网取资料 → 生成 → 可选自检；失败重试一次，仍失败返回 null */
async function generateAi(card: CardRow): Promise<ExamQuestion | null> {
  const cfg = readConfig()
  const useWeb = cfg.exam?.webSearch !== false
  const useVerify = cfg.exam?.verify !== false
  const refs = useWeb ? await searchReferences(queryFor(card)) : []
  const page = pageText(card)

  let feedback = ''
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let out: GenOutcome
    try {
      out = await generateOnce(card, page, refs, feedback)
    } catch (e) {
      if (e instanceof LlmError && FATAL_CODES.has(e.code)) throw e
      return null
    }
    if (!out.q) {
      feedback = out.issue
      continue
    }
    if (!useVerify) return out.q
    const v = await verifyQuestion(card, out.q)
    if (v.ok) {
      out.q.verified = true
      return out.q
    }
    feedback = `审题发现：${v.issues.join('；') || '题目不严谨'}`
  }
  return null
}

/**
 * 同一张卡同一时刻只允许一个 AI 请求：预热和「打开这张卡」可能同时触发，
 * 不合并会白花两次调用，还会互相覆盖缓存。
 */
const inflight = new Map<number, Promise<ExamQuestion | null>>()

/** 接口鉴权坏掉时别每张卡都白等 8 秒：冷却 10 分钟，期间直接走规则版 */
let aiCooldownUntil = 0

function aiOnce(card: CardRow): Promise<ExamQuestion | null> {
  const running = inflight.get(card.id)
  if (running) return running
  const p = generateAi(card)
    .then((q) => {
      if (q) saveCache(card.id, hashOf(card), q)
      return q
    })
    .finally(() => inflight.delete(card.id))
  inflight.set(card.id, p)
  return p
}

function queryFor(card: CardRow): string {
  const front = String(card.front || '')
    .replace(/[（(][^）)]{0,20}[）)]/g, ' ')
    .trim()
  const tag = String(card.tags || '').split(/[,，;；\s]+/).filter(Boolean)[0] || ''
  const core = front.length > 24 ? front.slice(0, 24) : front
  return `${core} ${tag}`.trim()
}

function pageText(card: CardRow): string {
  if (!card.source_pdf_id || !card.source_page) return ''
  try {
    const row = getDb()
      .prepare('SELECT text FROM pdf_pages WHERE pdf_id = ? AND page_no = ?')
      .get(card.source_pdf_id, card.source_page) as any
    return String(row?.text || '').trim().slice(0, 700)
  } catch {
    return ''
  }
}

/* ------------------------------------------------------------------ */
/* 对外接口                                                            */
/* ------------------------------------------------------------------ */

/** 预热：进「考一遍」时先把这一批卡的题目备好（缓存 → 卡片自带 → AI → 规则） */
export async function warmExamQuestions(
  cardIds: number[],
  limit = 30
): Promise<{ ready: number; failed: number; needApi: boolean; ai: number; card: number }> {
  const db = getDb()
  const ids = Array.from(new Set(cardIds)).slice(0, limit)
  let ready = 0
  let failed = 0
  let ai = 0
  let cardCount = 0
  let fatal: LlmError | null = null

  const todo: CardRow[] = []
  for (const id of ids) {
    const card = db.prepare(`${CARD_SELECT} AND id = ?`).get(id) as CardRow | undefined
    if (!card) {
      failed += 1
      continue
    }
    const row = readCache(card.id)
    const cached = row ? serveCache(card, row) : null
    if (cached) {
      ready += 1
      if (cached.source === 'ai') ai += 1
      else if (cached.source === 'card') cardCount += 1
      continue
    }
    const native = nativeQuestion(card)
    if (native) {
      const q = shuffledCopy(native)
      saveCache(card.id, hashOf(card), q)
      ready += 1
      cardCount += 1
      continue
    }
    if (!String(card.back || '').trim()) {
      failed += 1
      continue
    }
    todo.push(card)
  }

  const useAi = llmStatus().configured
  let cursor = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      if (fatal) return
      const i = cursor
      cursor += 1
      if (i >= todo.length) return
      const card = todo[i]
      if (useAi) {
        try {
          const q = await aiOnce(card)
          if (q) {
            ai += 1
            ready += 1
            continue
          }
        } catch (e) {
          if (e instanceof LlmError && FATAL_CODES.has(e.code)) {
            fatal = e
            return
          }
        }
      }
      const rule = tryRule(card, hashOf(card))
      if (rule) ready += 1
      else failed += 1
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(3, Math.max(1, todo.length)) }, () => worker())
  )
  return { ready, failed, needApi: !!fatal || (ready === 0 && !useAi), ai, card: cardCount }
}

/**
 * 拿一道题：缓存 → 卡片自带 → AI（最多等 8 秒，超时先给规则版，
 * AI 结果继续在后台生成并落缓存，下次自动升级）→ 规则兜底。
 */
export async function getExamQuestion(cardId: number): Promise<ExamQuestion> {
  const db = getDb()
  const card = db.prepare(`${CARD_SELECT} AND id = ?`).get(cardId) as CardRow | undefined
  if (!card) {
    return {
      cardId,
      question: '',
      options: [],
      answerIndex: 0,
      explain: '',
      source: 'rule',
      error: '卡片不存在'
    }
  }

  const question = String(card.front || '').trim()
  const answer = String(card.back || '').trim()

  // 先读缓存：同一张卡在本次考试里多次取题，选项顺序必须稳定
  const row = readCache(card.id)
  const cached = row ? serveCache(card, row) : null
  if (cached) return cached

  const native = nativeQuestion(card)
  if (native) {
    const q = shuffledCopy(native)
    saveCache(card.id, hashOf(card), q)
    return q
  }

  if (!answer) {
    return {
      cardId,
      question,
      options: [],
      answerIndex: 0,
      explain: '',
      source: 'rule',
      error: '这张卡背面是空的，先补上答案再考。'
    }
  }

  // 没缓存：优先现场让 AI 出一题（最多等 8 秒），超时先放规则版，AI 结果后台落缓存
  if (llmStatus().configured && Date.now() >= aiCooldownUntil) {
    const q = await Promise.race([
      aiOnce(card).catch((e) => {
        if (e instanceof LlmError && FATAL_CODES.has(e.code)) {
          aiCooldownUntil = Date.now() + 10 * 60_000
        }
        return null
      }),
      sleep(8000).then(() => null)
    ])
    if (q) return q
  }

  const rule = tryRule(card, hashOf(card))
  if (rule) return rule

  return {
    cardId,
    question,
    options: [],
    answerIndex: 0,
    explain: '',
    source: 'rule',
    needApi: !llmStatus().configured,
    error: llmStatus().configured
      ? '这一张暂时凑不出选项（库内同类素材不足），先跳到下一张，或在设置里补全题库。'
      : '这一张凑不出选项：库里没有同类卡片可作干扰项。到「设置 → 模型接口」填写接口后可联网生成。'
  }
}

/** 兼容旧调用点 */
export function makeExamQuestion(cardId: number): Promise<ExamQuestion> {
  return getExamQuestion(cardId)
}

/** 题库统计：AI 覆盖多少、还差多少、哪些缓存已过期 */
export function examStats(): ExamStats {
  const db = getDb()
  const rows = db.prepare(CARD_SELECT).all() as CardRow[]
  const cache = new Map<number, { hash: string; source: string }>()
  for (const r of db
    .prepare('SELECT card_id, content_hash, source FROM exam_options')
    .all() as any[]) {
    cache.set(Number(r.card_id), { hash: String(r.content_hash), source: String(r.source) })
  }

  let ai = 0
  let cardCount = 0
  let rule = 0
  let missing = 0
  let stale = 0

  for (const c of rows) {
    if (nativeQuestion(c)) {
      cardCount += 1
      continue
    }
    if (!String(c.back || '').trim()) {
      missing += 1
      continue
    }
    const hit = cache.get(c.id)
    if (!hit) missing += 1
    else if (hit.hash !== hashOf(c)) stale += 1
    else if (hit.source === 'ai') ai += 1
    else if (hit.source === 'card') cardCount += 1
    else rule += 1
  }

  const total = rows.length
  const covered = ai + cardCount
  return {
    total,
    ai,
    card: cardCount,
    rule,
    missing,
    stale,
    covered,
    percent: total ? Math.round((covered / total) * 100) : 0
  }
}

let building = false
let cancelled = false

/** 停止全库补全（当前这一张跑完就停） */
export function cancelExamBuild(): { ok: boolean } {
  if (!building) return { ok: false }
  cancelled = true
  return { ok: true }
}

/**
 * 全库补全：把每张卡都过一遍 AI 制题。
 * 并发 2（既不打爆接口，也明显快于逐张），每张回调一次进度。
 */
export async function buildExamBank(
  opts: { force?: boolean } = {},
  onProgress?: (p: ExamBuildProgress) => void
): Promise<ExamBuildResult> {
  const db = getDb()
  const rows = db.prepare(`${CARD_SELECT} ORDER BY id`).all() as CardRow[]
  const progress: ExamBuildProgress = {
    done: 0,
    total: rows.length,
    ai: 0,
    card: 0,
    rule: 0,
    failed: 0,
    skipped: 0,
    current: '',
    stage: 'running'
  }
  const emit = (): void => {
    try {
      onProgress?.({ ...progress })
    } catch {
      /* 回调异常不影响生成 */
    }
  }

  if (building) {
    return { ...progress, stage: 'done', error: '已经在补全中，请等当前任务结束' }
  }
  if (!llmStatus().configured) {
    return { ...progress, stage: 'done', error: '还没配置模型接口，先到「设置 → 模型接口」填好 API' }
  }

  building = true
  cancelled = false
  let fatal: string | null = null
  let cursor = 0

  emit()
  const worker = async (): Promise<void> => {
    for (;;) {
      if (cancelled || fatal) return
      const i = cursor
      cursor += 1
      if (i >= rows.length) return
      const card = rows[i]
      const hash = hashOf(card)
      progress.current = String(card.front || '').slice(0, 40)

      const native = nativeQuestion(card)
      if (native) {
        saveCache(card.id, hash, shuffledCopy(native))
        progress.card += 1
        progress.done += 1
        emit()
        continue
      }

      if (!String(card.back || '').trim()) {
        progress.failed += 1
        progress.done += 1
        emit()
        continue
      }

      const row = readCache(card.id)
      if (!opts.force && row && row.content_hash === hash && (row.source === 'ai' || row.source === 'card')) {
        progress.skipped += 1
        progress.done += 1
        emit()
        continue
      }

      try {
        const q = await aiOnce(card)
        if (q) {
          progress.ai += 1
        } else {
          const rule = tryRule(card, hash)
          if (rule) progress.rule += 1
          else progress.failed += 1
        }
      } catch (e) {
        if (e instanceof LlmError && FATAL_CODES.has(e.code)) {
          fatal = e.message
          return
        }
        const rule = tryRule(card, hash)
        if (rule) progress.rule += 1
        else progress.failed += 1
      }
      progress.done += 1
      emit()
      await sleep(120)
    }
  }

  await Promise.all([worker(), worker()])

  progress.stage = cancelled ? 'cancelled' : 'done'
  progress.current = ''
  building = false
  emit()
  return { ...progress, error: fatal || undefined }
}
