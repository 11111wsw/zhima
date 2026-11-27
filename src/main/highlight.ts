import { llmJson } from './llm'
import { getDb } from './db'

/**
 * 让模型在指定页正文里挑出与卡片最相关的一句（逐字返回），
 * 用于「跳回原文」时精准标亮；模型没配或返回不合法时由渲染层退回本地匹配。
 */
export async function locateQuote(
  pdfId: number,
  page: number,
  query: string
): Promise<{ ok: boolean; quote?: string; error?: string }> {
  const q = (query || '').trim()
  if (!q) return { ok: false, error: '没有可定位的文字' }
  const row = getDb()
    .prepare('SELECT text FROM pdf_pages WHERE pdf_id = ? AND page_no = ?')
    .get(pdfId, page) as any
  const text = String(row?.text || '').replace(/\s+/g, ' ').trim()
  if (!text) return { ok: false, error: '这一页没有文字' }
  try {
    const res = await llmJson<{ quote?: string }>(
      '你是定位助手。用户给你一段卡片正面和原文。请从原文里找出最能支撑这张卡的那一小段（一个词、短语或半句，20 字以内），必须逐字摘自原文，不要改写、不要加标点。只输出 {"quote":"..."}。',
      `【卡片】${q.slice(0, 120)}\n【原文】${text.slice(0, 4000)}`,
      { maxTokens: 120, temperature: 0 }
    )
    const quote = String(res?.quote || '').replace(/\s+/g, ' ').trim()
    if (!quote) return { ok: false, error: '模型没有给出位置' }
    if (!text.includes(quote)) return { ok: false, error: '模型给的位置在原文里找不到' }
    return { ok: true, quote }
  } catch (e: any) {
    return { ok: false, error: e?.message || '定位失败' }
  }
}
