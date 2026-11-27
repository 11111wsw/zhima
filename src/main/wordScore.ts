/**
 * 词表打分：把「哪个词更值得做成卡」从纯词频换成多信号相乘。
 *
 * 为什么不能只看词频：《内科学》第 10 版（982 页）里出现最多的是
 * 药物 1396 / 表现 1329 / 细胞 1159 / 急性 978，纯按次数排出来的 Top40
 * 有 38 个是泛词，连 mg（607 次）都排到第 19 —— 而真正的考点
 * 例如「急性肾损伤」（36 次）会沉到几百名之后。
 *
 * 五个信号：
 *   1. 有效词频   log(1+count)，压缩超高频词，别让 1396 次的泛词碾压 36 次的病名
 *   2. 分布广度   出现在少数页但跨页复现 = 章节级考点；出现在大半本书 = 泛词
 *   3. 专业性     命中内置医学词典 / 医学构词后缀 / 英文缩写
 *   4. 结构信号   例句里有没有数值单位、分级、定义句式、首选禁忌 —— 可考的硬信息
 *   5. 形态分     中文 2 字词信息量低；英文全大写缩写信息量高
 *
 * 打分为 0 的词（泛词 / 单位 / 版面噪声）不会被删掉，只是沉到词表最后，
 * 搜索仍然能搜到；自动制卡会跳过它们。
 */
import { MED_TERMS } from './meddict'

export type WordKind = 'term' | 'plain' | 'generic' | 'unit' | 'number' | 'noise'

const MED_SET = new Set(MED_TERMS)

/** 教材里高频但没有记忆价值的泛词：做出来的卡复习时学不到东西 */
const ZH_GENERIC = new Set(
  `药物 表现 细胞 临床 急性 慢性 感染 血管 病变 发病 因素 使用 形成 病因 组织 应用 改变
   手术 病理 重要 分泌 合并 免疫 早期 晚期 呼吸 预后 鉴别 损伤 受体 剂量 静脉 激素 中毒
   机制 综合征 心脏 肿瘤 小时 分钟 治疗 检查 诊断 患者 病人 症状 疾病 情况 方面 问题
   水平 程度 范围 时间 年龄 性别 结果 正常 异常 明显 显著 严重 常见 多发 特征 特点 过程
   作用 效果 反应 变化 增加 减少 升高 降低 部位 结构 功能 全身 局部 反复 持续 不同
   以上 以下 可能 一般 主要 导致 引起 出现 发生 存在 分为 包括 相关 有关 相应 部分
   多数 少量 大量 男性 女性 内科 外科 全书 本章 本节 如下 见表 如图 表格 附图 小结
   概述 前言 目录 索引 参考文献 并发症 合并症 进行性 程度 进一步 同时 此外 因此 所以
   一些 一定 相应 各自 各种 类似 相似 相反 明显 异常 未明 原因不明 数日 数月 多年`
    .split(/\s+/)
    .filter(Boolean)
)

/** 英文教材里的期刊噪声：作者单位、图表标注、投稿信息 */
const EN_NOISE = new Set(
  `usa uk university department institute institution center centre hospital school college
   fig figure table supplementary data dataset analysis research target number study group
   author authors correspondence email abstract introduction discussion method methods
   conclusion conclusions reference references nature article published online received
   accepted doi volume issue page pages supplement
   january february march april may june july august september october november december
   human mouse mice cell cells line lines sample samples value values level levels case cases
   increase decrease high low higher lower significant significantly total mean median
   identified associated compared observed showed found using based including respectively
   medicine biology science clinical trial cohort patient patients result results
   include includes included report reports reported new novel identify identifies show shows
   showed shown find finds found suggest suggests indicate indicates describe describes
   reveal reveals observe observes present presents provide provides remain remains require
   requires occur occurs appear appears form forms structure structures region regions
   site sites type types subtype subtypes pattern patterns feature features role roles
   effect effects assay assays screen screening platform platforms large small first second
   third well also however therefore thus nevertheless moreover furthermore additional`
    .split(/\s+/)
    .filter(Boolean)
)

/** 计量单位：做成卡毫无意义 */
const UNIT_SET = new Set(
  `mg ml g kg mm cm mmhg kpa mmol mol ug ng mcg iu u ku mol/l mmol/l mg/kg mg/d g/d miu
   da kda mol/l umol/l μmol/l μg mg/dl g/dl mm/h mmol/l
   小时 分钟 秒钟 天 周 月 年 次日 每日 每次 每日三次 个 次 度 例 岁`.split(/\s+/).filter(Boolean)
)

/** 医学构词后缀：命中说明是个具体的临床概念，不是泛词 */
const MED_SUFFIX = /(症|病|炎|瘤|癌|梗|栓|疸|肿|衰|痹|疮|疹|菌|酶|素|苷|肽|酮|酸|盐|碱|血症|中毒|休克|分级|分期|禁忌|适应证|综合征)$/

/** 数值 + 单位：剂量、时限、指标阈值 */
export const RE_DOSE =
  /\d+(\.\d+)?\s*(mg|g|ml|L|μg|ug|U|IU|mmol|mmHg|kPa|%|次\/分|小时|分钟|天|周|Da|kDa)/

/** 分级分期：Ⅰ~Ⅳ 级、轻中重度、分型 */
export const RE_GRADE = /(Ⅰ|Ⅱ|Ⅲ|Ⅳ|1级|2级|3级|4级|轻度|中度|重度|分级|分期|分为.{1,8}型)/

/** 定义句式：是指 / 称为 / 主要表现为 */
export const RE_DEF = /(是指|系指|称为|又称|定义为|是一种|主要表现为|典型表现|其特征是)/

/** 首选 / 禁忌 / 一线用药 */
export const RE_FIRST = /(首选|禁用|忌用|慎用|必要时|禁忌|适应证|一线|不宜|避免使用)/

const CJK_ONLY = /^[\u4e00-\u9fff]+$/
const ASCII_WORD = /^[A-Za-z][A-Za-z0-9'’-]*$/

export interface WordScoreInput {
  token: string
  count: number
  /** 这个词出现在多少页上 */
  pageHits: number
  /** 文档总页数 */
  totalPages: number
  /** 最多 3 条原文例句，用来判断句子里的结构信号 */
  examples: string[]
}

export interface WordScoreResult {
  score: number
  kind: WordKind
}

/**
 * 判定词的类别。返回非 plain/term 的，score 一律为 0。
 * pageRatio 只在「英文短词几乎每页都出现」时才用来判页眉噪声。
 */
export function classifyWord(token: string, pageRatio: number): WordKind {
  const low = token.toLowerCase()
  if (UNIT_SET.has(token) || UNIT_SET.has(low)) return 'unit'
  if (/^[\d.,%-]+$/.test(token)) return 'number'
  if (ZH_GENERIC.has(token) || EN_NOISE.has(low)) return 'generic'
  // 全小写的 1~3 字母英文串：多半是基因符号被切碎（NFE2L2 → nfe）或缩写降格，当词表噪声
  if (/^[a-z]{1,3}$/.test(token)) return 'noise'
  // 英文短词出现在大半页面上：多半是 running header 或期刊名
  if (pageRatio > 0.6 && ASCII_WORD.test(token) && token.length <= 6 && token === token.toLowerCase()) {
    return 'noise'
  }
  if (MED_SET.has(token)) return 'term'
  if (MED_SUFFIX.test(token)) return 'term'
  if (/^[A-Z][A-Z0-9-]{2,9}$/.test(token)) return 'term'
  return 'plain'
}

export function scoreWord(input: WordScoreInput): WordScoreResult {
  const { token, count, pageHits, totalPages, examples } = input
  const ratio = totalPages > 0 ? pageHits / totalPages : 0
  const kind = classifyWord(token, ratio)
  if (kind === 'unit' || kind === 'number' || kind === 'generic' || kind === 'noise') {
    return { score: 0, kind }
  }

  // 1. 有效词频
  const tf = Math.log1p(Math.max(0, count))

  // 2. 分布广度：跨页复现才可能是章节考点，铺满全书的是泛词
  let spread = 1
  if (ratio >= 0.015 && ratio <= 0.3) spread = 1.15
  else if (ratio > 0.55) spread = 0.7

  // 3. 专业性
  let spec = 1
  if (MED_SET.has(token)) spec = 2.2
  else if (MED_SUFFIX.test(token)) spec = 1.35
  else if (/^[A-Z][A-Z0-9-]{2,9}$/.test(token)) spec = 1.45

  // 4. 结构信号：卡片背面会显示的那句话里有没有硬信息
  const joined = examples.join(' ')
  let sig = 1
  if (RE_DOSE.test(joined)) sig += 0.42
  if (RE_GRADE.test(joined)) sig += 0.3
  if (RE_DEF.test(joined)) sig += 0.26
  if (RE_FIRST.test(joined)) sig += 0.22
  if (sig > 1.9) sig = 1.9

  // 5. 形态分
  let shape = 0.95
  if (CJK_ONLY.test(token)) {
    const n = token.length
    shape = n >= 4 ? 1.25 : n === 3 ? 1.1 : 0.82
  } else if (/^[A-Z][A-Z0-9-]{2,9}$/.test(token)) {
    shape = 1.3
  } else if (ASCII_WORD.test(token)) {
    shape = token.length >= 8 ? 1.05 : 0.95
  }

  return { score: tf * spread * spec * sig * shape, kind }
}

export const _internal = { ZH_GENERIC, EN_NOISE, UNIT_SET, MED_SET }
