import lemmatizer from 'wink-lemmatizer'
import { feedToJieba, mergeMedTokens } from './meddict'

export interface TokenHit {
  token: string
  lemma: string
  proper: boolean
}

const EN_STOPWORDS = new Set(
  `a about above across after afterwards again against all almost alone along already also although always am among amongst an and another any anyhow anyone anything anyway anywhere are around as at back be became because become becomes becoming been before beforehand behind being below beside besides between beyond both but by can cannot could did do does doing done down due during each either else elsewhere enough even ever every everyone everything everywhere except few first for former formerly from front full further get got had has have he hence her here hereafter hereby herein hereupon hers herself him himself his how however i if in indeed into is it its itself just keep last latter latterly least less let like likely may me meanwhile might mine more moreover most mostly much must my myself namely neither never nevertheless next no nobody none noone nor not nothing now nowhere of off often on once one only onto or other others otherwise our ours ourselves out over own per perhaps please put quite rather re really regarding same say see seem seemed seeming seems serious several she should since so some somehow someone something sometime sometimes somewhere still such take than that the their theirs them themselves then thence there thereafter thereby therefore therein thereupon these they this those though through throughout thru thus to together too toward towards under until up upon us very via was we well were what whatever when whence whenever where whereafter whereas whereby wherein whereupon wherever whether which while whither who whoever whole whom whose why will with within without would yet you your yours yourself yourselves`
    .split(/\s+/)
    .filter(Boolean)
)

/**
 * 中文虚词与泛化词。
 * 分词之后按整词过滤；单字另有 FUNCTION_CHARS 兜底。
 */
const ZH_STOPWORDS = new Set(
  `的 了 是 在 和 与 也 就 都 而 及 或 被 把 让 给 从 到 对 于 为 以 之 其 则 且 若 并 但 却 因 由 使 得 地 着 过
   吗 呢 吧 啊 呀 哦 嗯 哈 么 某 各 每 些 个 只 条 张 次 种 样 上 下 内 外 前 后 中 间 里 旁 边 处 时 候
   我们 你们 他们 她们 它们 咱们 大家 自己 这 那 这个 那个 这些 那些 这样 那样 这里 那里 这么 那么
   什么 怎么 为什么 因为 所以 但是 然后 如果 虽然 可以 可能 应该 需要 已经 还是 没有 不是 就是 一个
   一些 一直 一样 以及 以上 以下 之后 之前 之中 之间 通过 根据 关于 由于 对于 当然 而且 并且 或者
   不过 只是 还有 进行 能够 主要 一般 通常 常见 多见 往往 大多 部分 情况 方面 问题 时候 表示 出现
   引起 导致 造成 发生 存在 具有 包括 属于 分为 以及 此外 同时 因此 从而 于是 例如 比如 即 亦 均
   以上 以下 左右 大约 明显 显著 严重 轻微 大量 少量 多数 少数 全部 各种 各个 相关 有关 相应
   患者 病人 病例 检查 治疗 诊断 疾病 症状 临床表现 结果 水平 程度 范围 时间 年龄 性别`
    .split(/\s+/)
    .filter(Boolean)
)

const ZH_FUNCTION_CHARS = new Set(
  '的了是在和与也就都而及或被把让给从到对于为之其则且若并但因由使得着过吗呢吧啊呀哦嗯么某各每些个只条张次种样很更最太又再才便却还未不没无非有这那哪谁何此该本它他她我你您上下内外前后中间里旁处时候一二三四五六七八九十零第每'.split(
    ''
  )
)

/** 中文里常见但不该单独成词的动词/形容词后缀碎片 */
const ZH_FRAGMENTS = new Set(
  `性 化 型 期 度 量 力 率 素 质 体 部位 结构 功能 作用 效果 反应 变化 增加 减少 升高 降低 正常 异常 阳性 阴性
   上述 如下 见表 如图 所致 有关 所致 之处 之一 之类 等等 以上 以下 前者 后者 其他 其它 其中 之一`
    .split(/\s+/)
    .filter(Boolean)
)

const CJK = /[\u4e00-\u9fff]/
const EN_WORD = /[A-Za-z][A-Za-z'’-]*/g

type CutFn = (text: string, hmm?: boolean) => string[] | Promise<string[]>
type AddWordFn = (word: string, freq?: number, tag?: string) => number

let cutFn: CutFn | null = null
let cutLoadTried = false
let medFed = false

function loadJieba(): CutFn | null {
  if (cutLoadTried) return cutFn
  cutLoadTried = true
  const candidates: (() => any)[] = [
    () => require('jieba-wasm'),
    () => require('jieba-wasm/pkg/nodejs/jieba_rs_wasm.js'),
    () => require('jieba-wasm/pkg/web/jieba_rs_wasm.js')
  ]
  for (const get of candidates) {
    try {
      const mod = get()
      const fn = (mod && (mod.cut || (mod.default && mod.default.cut))) as CutFn | undefined
      if (typeof fn === 'function') {
        // 灌医学词典：只做一次，失败不影响分词
        if (!medFed) {
          medFed = true
          const add = (mod.add_word || (mod.default && mod.default.add_word)) as AddWordFn | undefined
          if (typeof add === 'function') {
            feedToJieba((w, freq) => {
              add(w, freq, 'n')
            })
          }
        }
        const probe = fn('中文分词测试', true)
        if (Array.isArray(probe) && probe.length > 0) {
          cutFn = fn
          break
        }
      }
    } catch {
      /* 尝试下一个入口 */
    }
  }
  return cutFn
}

export async function cutChinese(text: string): Promise<string[]> {
  const fn = loadJieba()
  if (!fn) return fallbackCut(text)
  try {
    const out = await Promise.resolve(fn(text, true))
    return Array.isArray(out) ? out : fallbackCut(text)
  } catch {
    return fallbackCut(text)
  }
}

/** jieba 不可用时的退化分词：按标点/空白切块，仅保留长度>=2 的纯中文块 */
function fallbackCut(text: string): string[] {
  return text
    .split(/[^\u4e00-\u9fff]+/)
    .flatMap((seg) => {
      const t = seg.trim()
      if (t.length < 2) return []
      const out: string[] = []
      for (let i = 0; i + 2 <= t.length; i += 2) out.push(t.slice(i, i + 2))
      return out
    })
}

function lemmaOf(word: string): string {
  const w = word.toLowerCase()
  if (w.length < 3) return w
  let best = w
  for (const fn of [lemmatizer.verb, lemmatizer.noun, lemmatizer.adjective]) {
    try {
      const r = fn(w)
      if (typeof r === 'string' && r && r.length < best.length) best = r
    } catch {
      /* 忽略单次失败 */
    }
  }
  return best
}

/** 单个中文词是否值得进词表 */
function worthChinese(t: string): boolean {
  if (t.length < 2) return false
  if (!/^[\u4e00-\u9fff]+$/.test(t)) return false
  if (ZH_STOPWORDS.has(t)) return false
  if (ZH_FRAGMENTS.has(t)) return false
  if (t.split('').every((ch) => ZH_FUNCTION_CHARS.has(ch))) return false
  // 「章尿」「页细」这种跨行粘连：章节标记后面的单字碎片，前面补一个字就成词，多半是切坏了
  if (/^[章节页条款项个]+[\u4e00-\u9fff]{1,2}$/.test(t)) return false
  return true
}

export async function tokenizePage(text: string): Promise<TokenHit[]> {
  const hits: TokenHit[] = []
  /** 同一页里同一片段只算一次：ATP 被「英文词」和「缩写」两条路径各捞一遍的概率很高 */
  const seen = new Set<string>()
  const push = (hit: TokenHit) => {
    if (seen.has(hit.token)) return
    seen.add(hit.token)
    hits.push(hit)
  }

  // 英文：空白/标点切词 → 小写归一 → 词形还原 → 过滤停用词与纯数字
  const enMatches = text.match(EN_WORD) || []
  for (const raw of enMatches) {
    const cleaned = raw.replace(/['’-]+$/, '')
    if (cleaned.length < 2) continue
    if (/\d/.test(cleaned)) continue
    const lower = cleaned.toLowerCase()
    if (EN_STOPWORDS.has(lower)) continue
    const lemma = lemmaOf(lower)
    if (!lemma || EN_STOPWORDS.has(lemma)) continue
    // 全大写的缩写（ATP / DNA / COPD）不算专名：它们本来就是大写，标专名等于没标
    const isAcronym = /^[A-Z]{2,6}$/.test(cleaned)
    push({ token: lemma, lemma, proper: !isAcronym && /^[A-Z]/.test(cleaned) })
  }

  // 中文：jieba 分词 → 合并被切散的医学术语 → 过滤虚词/碎片 → 保留 2 字以上
  if (CJK.test(text)) {
    const raw = await cutChinese(text)
    const parts = mergeMedTokens(raw.map((s) => String(s).trim()).filter(Boolean))
    for (const t of parts) {
      if (!worthChinese(t)) continue
      push({ token: t, lemma: t, proper: false })
    }

    // 英文缩写（COPD / AKI / DIC）：正文里常与中文混排，单独捞一遍
    const acronyms = text.match(/\b[A-Z]{2,6}\b/g) || []
    for (const a of acronyms) {
      if (EN_STOPWORDS.has(a.toLowerCase())) continue
      // 大小写不敏感去重，避免把 ATP / Atp / atp 当成三个词
      if (seen.has(a) || seen.has(a.toLowerCase()) || seen.has(a.toUpperCase())) continue
      // 缩写不当「专名」：缩写本来就全大写，标成专名只会让词表里到处是「专名」标签
      push({ token: a, lemma: a, proper: false })
    }
  }

  return hits
}

export const _internal = { EN_STOPWORDS, ZH_STOPWORDS, ZH_FRAGMENTS, lemmaOf, worthChinese }
