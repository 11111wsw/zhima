/**
 * 切句：PDF 文字层 → 一句一句的正文。
 *
 * 单独成一个模块，是因为它同时被「导入时统计词频」和「抽取考点句」用到。
 * 放在 pdfImport 里会造成 pdfImport ↔ examPoints 循环引用。
 */

export const MAX_EXAMPLES = 3
export const SENTENCE_MAX = 320

export function splitSentences(text: string): string[] {
  // PDF 文字层每行都带换行，这里先把「视觉换行」还原成空格，
  // 否则例句会被截断在半句话上。英文行末连字符断词也一并拼回。
  let flat = text
    .replace(/\r/g, '')
    .replace(/-\n(?=[a-z])/g, '')
    .replace(/\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/(?<=[\u4e00-\u9fff]) (?=[\u4e00-\u9fff])/g, '')
    .trim()

  const pieces = flat.split(/(?<=[。！？!?；;]|\.\s)/g)
  const out: string[] = []
  let buf = ''
  for (const piece of pieces) {
    const t = piece.trim().replace(/^(第\s*\d+\s*[章节]|Chapter\s+\d+)\s*/i, '')
    if (!t) continue
    buf = buf ? `${buf} ${t}` : t
    const ended = /[。！？!?；;]$/.test(t) || /\.$/.test(t)
    if (ended || buf.length >= 160) {
      const sentence = buf.trim().slice(0, SENTENCE_MAX)
      if (sentence.length >= 8) out.push(sentence)
      buf = ''
    }
  }
  if (buf.trim().length >= 8) out.push(buf.trim().slice(0, SENTENCE_MAX))
  return out
}
