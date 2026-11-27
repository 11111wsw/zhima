/**
 * 粘贴即结构化：把一段文本判定成模板，并预填字段。
 * 原则：宁可不判。多类命中或抽取失败一律回落 plain，绝不硬猜。
 */

export type TemplateId = 'dose' | 'grade' | 'indication' | 'definition' | 'plain'

export interface Detection {
  template: TemplateId
  detectedType: string
  confidence: 'high' | 'low'
  fields: Record<string, string>
  reason: string
}

const UNITS = [
  'μg/kg/min',
  'mg/kg',
  'mmol/L',
  'μmol/L',
  'umol/L',
  'mol/L',
  'mmHg',
  'cmH2O',
  '次/分',
  '次/min',
  'mg',
  'g',
  'μg',
  'ug',
  'mcg',
  'ml',
  'mL',
  'L',
  '%',
  'U',
  'IU',
  'kU/L',
  '小时',
  '天',
  'd',
  'kg',
  'cm',
  'mm'
]

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const UNIT_ALT = [...UNITS].sort((a, b) => b.length - a.length).map(esc).join('|')
const NUM_UNIT = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(${UNIT_ALT})`, 'i')

const ROUTE = /(静推|静注|静脉注射|静脉滴注|静滴|口服|肌注|肌内注射|皮下|雾化|含服|舌下|外敷|泵入|po|iv|im|ih|sc)/i
const FREQ = /(每日|每天|qd|bid|tid|qid|q\d+\s*h|qod|qn|睡前|必要时|临时|维持|负荷|首剂|顿服|分\s*\d\s*次)/i
const DOSE_WORD = /(剂量|用量|给药|用法)/

const GRADE =
  /(Ⅰ|Ⅱ|Ⅲ|Ⅳ|Ⅴ|Ⅵ|I{1,3}V?|IV|轻度|中度|重度|极重度|NYHA|Killip|Child-?Pugh|TNM|Mallampati|GCS|Bradley|Breslow)/i
const INDICATION =
  /(首选|一线|二线|三线|适应证|适应症|禁忌证|禁忌|禁用|慎用|不宜|慎用于|推荐用于|适用于)/
const DEFINITION = /^(.{2,24}?)\s*(?:是指|指的是|是|指|定义为|被定义为|即)\s*(.{4,})$/s

const DOSE_UNITS = new Set([
  'mg',
  'g',
  'μg',
  'ug',
  'mcg',
  'ml',
  'mL',
  'mmol/L',
  'μmol/L',
  'umol/L',
  'U',
  'IU',
  'mg/kg',
  'μg/kg/min',
  'kU/L'
])

export function normalizeSpace(text: string): string {
  return text.replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
}

function firstSentence(text: string, max = 60): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const cut = flat.search(/[。！？!?；;]/)
  const head = cut >= 0 ? flat.slice(0, cut + 1) : flat
  return head.length > max ? `${head.slice(0, max)}…` : head
}

function plain(text: string, reason: string): Detection {
  const flat = normalizeSpace(text)
  const front = firstSentence(flat)
  const back = flat.length > front.length ? flat : ''
  return {
    template: 'plain',
    detectedType: 'plain',
    confidence: 'low',
    fields: { front, back },
    reason
  }
}

function extractDrug(before: string): string {
  const cleaned = before
    .replace(/^[，,。：:\s]+/, '')
    .replace(/[，,。：:\s]+$/, '')
    .replace(/^(常规|常用|给予|予|用|使用|口服|静脉|静推|静注)/, '')
    .replace(/(的|之)?(剂量|用量|用法|给药)$/, '')
  const tail = cleaned.split(/[，,。；;：:\n]/).filter(Boolean).pop() || ''
  const drug = (tail || cleaned).trim()
  return drug.length >= 1 && drug.length <= 24 ? drug : ''
}

function detectDose(text: string): Detection | null {
  const m = NUM_UNIT.exec(text)
  if (!m) return null
  const unit = m[2]
  const value = m[1]
  const hasContext = ROUTE.test(text) || FREQ.test(text) || DOSE_WORD.test(text)
  if (!hasContext && !DOSE_UNITS.has(unit)) return null
  if (!DOSE_UNITS.has(unit) && !ROUTE.test(text)) return null

  const before = text.slice(0, m.index)
  const drug = extractDrug(before)
  const answer = `${value}${unit}`
  const front = drug ? `${drug} 的常用剂量？` : '这个剂量单位对应多少？'
  return {
    template: 'dose',
    detectedType: 'numeric',
    confidence: drug ? 'high' : 'low',
    fields: {
      front,
      back: answer,
      value,
      unit,
      raw_number: value,
      drug
    },
    reason: `检测到「${value} + ${unit}」${drug ? `，主体「${drug}」` : ''}`
  }
}

function detectDefinition(text: string): Detection | null {
  const flat = normalizeSpace(text).replace(/\n+/g, ' ')
  if (flat.length > 240) return null
  if (/[？?]/.test(flat)) return null
  const m = DEFINITION.exec(flat)
  if (!m) return null
  const x = m[1].trim().replace(/[，,。：:]$/, '')
  const y = m[2].trim().replace(/[。；;]+$/, '')
  if (x.length < 2 || y.length < 4) return null
  if (/^(这|那|它|其|该|此)/.test(x)) return null
  return {
    template: 'definition',
    detectedType: 'definition',
    confidence: 'high',
    fields: { front: `${x}？`, back: y },
    reason: `命中「X 是/指/定义为 Y」结构`
  }
}

function detectGrade(text: string): Detection | null {
  if (!GRADE.test(text)) return null
  const front = firstSentence(text, 48)
  const flat = normalizeSpace(text)
  return {
    template: 'grade',
    detectedType: 'grading',
    confidence: 'high',
    fields: { front, back: flat },
    reason: '命中分级/分期表述'
  }
}

function detectIndication(text: string): Detection | null {
  if (!INDICATION.test(text)) return null
  const front = firstSentence(text, 48)
  const flat = normalizeSpace(text)
  return {
    template: 'indication',
    detectedType: 'indication',
    confidence: 'high',
    fields: { front, back: flat },
    reason: '命中首选/一线/适应证/禁忌类表述'
  }
}

export function detect(text: string): Detection {
  const raw = normalizeSpace(text)
  if (!raw) return plain('', '空内容')

  const candidates: { id: TemplateId; hit: Detection }[] = []
  const d = detectDefinition(raw)
  if (d) candidates.push({ id: 'definition', hit: d })
  const dose = detectDose(raw)
  if (dose) candidates.push({ id: 'dose', hit: dose })
  const grade = detectGrade(raw)
  if (grade) candidates.push({ id: 'grade', hit: grade })
  const indication = detectIndication(raw)
  if (indication) candidates.push({ id: 'indication', hit: indication })

  if (candidates.length === 0) return plain(raw, '未命中任何模板，落普通文本')
  if (candidates.length > 1) {
    return plain(raw, `同时命中 ${candidates.map((c) => c.id).join(' / ')}，按「宁可不判」落普通文本`)
  }
  return candidates[0].hit
}

/** 供风险标记判断：文本里是否带未校验数值 */
export function hasNumericMatch(text: string): boolean {
  return NUM_UNIT.test(text)
}

/** 一卡多问：多个问号或分号连缀的多主体 */
export function looksMultiQuestion(text: string): boolean {
  const q = (text.match(/[？?]/g) || []).length
  if (q >= 2) return true
  const segments = text.split(/[；;]/).filter((s) => s.trim().length >= 6)
  return q >= 1 && segments.length >= 3
}
