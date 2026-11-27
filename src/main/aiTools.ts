import { translateOffline, detectLang } from './offlineTranslate'
import { chatFull, llmStatus } from './llm'
import { logLine } from './logger'

/**
 * 划词翻译 / 名词解释。
 *
 * 默认走「软件内置 AI」（设置 → 模型接口里配的 OpenAI 兼容接口）：
 *   - 选中英文 → 当作文段翻译成中文；
 *   - 选中中文 → 当作术语，让模型解释这个概念（不硬翻成英文）。
 * 没配接口或调用失败时，英文退回离线词表直译（并注明），
 * 中文解释没有离线替代，直接提示去配置接口。
 */

export interface TranslationResult {
  text: string
  translation: string
  /** 实际使用的通道：模型名，或「离线词表」 */
  model?: string
  error?: string
  /** 离线词表的命中率 0~1（仅离线兜底时有意义） */
  coverage?: number
  /** 检测到的源语言 */
  lang?: 'en' | 'zh'
  /** translate=翻译文段；explain=解释中文名词 */
  mode?: 'translate' | 'explain'
  /** 结果下方的一行说明（走的是哪个通道、为什么退回离线） */
  note?: string
}

/** 一次划词最多送这么多字，防止误选整章把额度打光 */
const MAX_CHARS = 6000

const SYSTEM_EN2ZH =
  '你是医学文献的翻译员。用户给的是英文（医学教材、论文或临床资料）里的一段话。' +
  '把它译成准确、通顺的简体中文：保留数字、单位、缩写、分级、统计符号（P、HR、95%CI 等）以及否定和限定语气，不省略条件；' +
  '专业术语用中文通用译名，必要时在括号里保留英文原词；不添加原文没有的内容，不总结、不评价。只输出译文。'

const SYSTEM_ZH2EN =
  '你是医学文献的翻译员。用户给的是一段中文医学内容，请译成准确、通顺的英文：保留数字、单位、缩写与限定语气；' +
  '术语用国际通用英文名；不添加原文没有的内容。只输出译文。'

const SYSTEM_EXPLAIN =
  '你是医学概念的讲解员。用户给的是一个中文医学术语或一小段中文（多摘自医学教材）。' +
  '请用简体中文解释这个概念：先用一句话说清它是什么（定义/所属范畴），再补充关键机制、分类或判据，最后视情况点一句临床意义或典型例子。' +
  '要求：术语准确、句子短，总长控制在 150 字以内；原文没有的机制不要编；不要客套、不要反问、不要 Markdown 标题，只输出解释正文。'

function clampText(s: string): string {
  const t = String(s || '')
    .replace(/\r\n/g, '\n')
    .trim()
  return t.length > MAX_CHARS ? t.slice(0, MAX_CHARS) : t
}

/**
 * 划词翻译：英文→中文译文；中文→名词解释。都走内置模型接口。
 */
export async function translateText(text: string, opts: { target?: 'zh' | 'en' } = {}): Promise<TranslationResult> {
  const src = clampText(text)
  if (!src) {
    return { text: '', translation: '', error: '没有选中文字', lang: 'en', mode: 'translate' }
  }
  const lang = detectLang(src)
  // 中文默认「解释概念」；显式要英文译文时（旧调用）才翻成英文
  const mode: 'translate' | 'explain' = lang === 'zh' && opts.target !== 'en' ? 'explain' : 'translate'
  const truncated = String(text || '').trim().length > MAX_CHARS

  const offline = (note: string): TranslationResult => {
    if (mode === 'explain') {
      return {
        text: src,
        translation: '',
        lang,
        mode,
        model: '离线词表',
        note,
        error: '解释中文名词需要模型接口：到「设置 → 模型接口」填好 Base URL、API Key 与模型名'
      }
    }
    const r = translateOffline(src, opts.target)
    return {
      text: r.text,
      translation: r.translation,
      lang,
      mode,
      model: '离线词表',
      coverage: r.coverage,
      note: r.error ? `${note}；${r.error}` : note,
      error: r.translation ? undefined : r.error || '这一段没能翻译出来'
    }
  }

  const st = llmStatus()
  if (!st.configured) {
    return offline(
      mode === 'explain'
        ? '中文概念解释需要模型接口，暂没有离线替代'
        : '还没配置模型接口，先用离线词表直译（准确度有限）'
    )
  }

  const system = mode === 'explain' ? SYSTEM_EXPLAIN : lang === 'zh' ? SYSTEM_ZH2EN : SYSTEM_EN2ZH
  const user =
    mode === 'explain'
      ? `要解释的术语/原文：\n${src}`
      : `要翻译的原文：\n${src}`

  try {
    const r = await chatFull({
      system,
      user,
      maxTokens: mode === 'explain' ? 700 : Math.min(4000, 600 + src.length * 2),
      temperature: 0.2
    })
    logLine('info', `translate ok mode=${mode} lang=${lang} chars=${src.length}`)
    return {
      text: src,
      translation: r.text,
      lang,
      mode,
      model: st.model || '模型',
      note: `${mode === 'explain' ? 'AI 解释概念' : 'AI 翻译'} · ${st.model || '模型'}${
        truncated ? `（原文较长，只译了前 ${MAX_CHARS} 字）` : ''
      }`
    }
  } catch (e: any) {
    const msg = String(e?.message || e)
    logLine('warn', `translate fail mode=${mode}：${msg}`)
    // 中文概念解释没有离线替代，直接报错；英文翻译退回离线词表
    if (mode === 'explain') {
      return { text: src, translation: '', lang, mode, model: '离线词表', error: `模型调用失败：${msg}` }
    }
    return offline(`模型调用失败，已退回离线词表：${msg}`)
  }
}
