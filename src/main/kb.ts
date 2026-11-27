import { createHash } from 'crypto'
import { getDb } from './db'
import type { ExamRef } from '../shared/types'

/**
 * 出题用的「轻联网」：只做一件事 —— 拿卡片关键词去公开页面抓几段可核对的摘要，
 * 塞进提示词，让模型按真实术语和临床背景出题，而不是只对着几十个字的卡背硬编。
 *
 * 为什么不用搜索 API：
 *   - 用户可能只填了模型接口，没有 Bing / Google 的 key；
 *   - 出题对时效性要求不高，百科/维基的稳定摘要足够校准术语；
 *   - 任何一路失败都必须静默降级，绝不能因为联网把出题卡死。
 *
 * 结果按关键词缓存 30 天（空结果缓存 3 天），全库补题时不会把同一个词抓很多遍。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'

const FETCH_TIMEOUT = 6000
const CACHE_DAYS = 30
const EMPTY_CACHE_DAYS = 3

function sha1(s: string): string {
  return createHash('sha1').update(s).digest('hex').slice(0, 20)
}

/** 把「慢性心力衰竭的治疗原则是什么？」压成适合搜索的词 */
export function cleanQuery(raw: string): string {
  return String(raw || '')
    .replace(/[（(][^）)]*[）)]/g, ' ')
    .replace(/^(什么是|什么叫|简述|试述|叙述|说明|请|试|关于)/, ' ')
    .replace(/(是什么|什么是|什么叫|哪些|如何|为何|为什么|下列|以下|主要|有何|指的是|包括)/g, ' ')
    .replace(/[？?！!。，,、；;：:"“”'‘’]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40)
}

function decodeEntities(s: string): string {
  return String(s || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, d) => {
      const n = Number(d)
      return Number.isFinite(n) && n > 0 && n < 0x10ffff ? String.fromCodePoint(n) : ''
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => {
      const n = parseInt(h, 16)
      return Number.isFinite(n) && n > 0 && n < 0x10ffff ? String.fromCodePoint(n) : ''
    })
}

function stripTags(s: string): string {
  return String(s || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
}

function plain(s: string): string {
  return decodeEntities(stripTags(s)).replace(/\s+/g, ' ').trim()
}

function decodeBody(buf: ArrayBuffer, contentType: string): string {
  const head = new TextDecoder('latin1').decode(buf.slice(0, 2048))
  const m = /charset=["']?([\w-]+)/i.exec(contentType) || /charset=["']?([\w-]+)/i.exec(head)
  const enc = (m?.[1] || 'utf-8').toLowerCase()
  const name = enc === 'gb2312' || enc === 'gbk' ? 'gbk' : enc
  try {
    return new TextDecoder(name).decode(buf)
  } catch {
    return new TextDecoder('utf-8').decode(buf)
  }
}

async function getText(url: string, timeout = FETCH_TIMEOUT): Promise<string> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeout)
  try {
    const res = await fetch(url, {
      signal: ac.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6'
      }
    })
    if (!res.ok) return ''
    const buf = await res.arrayBuffer()
    if (buf.byteLength > 3_000_000) return ''
    return decodeBody(buf, res.headers.get('content-type') || '')
  } catch {
    return ''
  } finally {
    clearTimeout(timer)
  }
}

function meta(html: string, name: string): string {
  const patterns = [
    new RegExp(`<meta[^>]+name=["']${name}["'][^>]+content=["']([^"']*)["']`, 'i'),
    new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+name=["']${name}["']`, 'i'),
    new RegExp(`<meta[^>]+property=["']${name}["'][^>]+content=["']([^"']*)["']`, 'i')
  ]
  for (const re of patterns) {
    const m = html.match(re)
    if (m?.[1]) return decodeEntities(m[1]).trim()
  }
  return ''
}

/** 百度百科：医学词条大多有稳定摘要，直接按词条名取 */
async function fromBaike(q: string): Promise<ExamRef | null> {
  const url = `https://baike.baidu.com/item/${encodeURIComponent(q)}`
  const html = await getText(url)
  if (!html || html.length < 800) return null
  if (/百度百科错误页|抱歉，没有找到/.test(html)) return null
  const title =
    plain(html.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || '')
      .replace(/[_\-—|].*百度百科.*$/, '')
      .replace(/_百度百科$/, '')
      .trim() || q
  const desc =
    meta(html, 'description') ||
    plain(html.match(/<div[^>]+class=["'][^"']*lemma-summary[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1] || '')
  const snippet = desc.replace(/\s+/g, ' ').slice(0, 240)
  if (snippet.length < 12) return null
  return { title, url, snippet, source: '百度百科' }
}

async function fromWiki(q: string): Promise<ExamRef | null> {
  const searchUrl =
    `https://zh.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}` +
    '&srlimit=1&format=json&utf8=1'
  const raw = await getText(searchUrl)
  if (!raw) return null
  let title = ''
  try {
    const j = JSON.parse(raw)
    title = String(j?.query?.search?.[0]?.title || '')
  } catch {
    return null
  }
  if (!title) return null
  const summaryUrl = `https://zh.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`
  const sraw = await getText(summaryUrl)
  if (!sraw) return null
  try {
    const j = JSON.parse(sraw)
    const extract = String(j?.extract || '').trim()
    if (extract.length < 20) return null
    return {
      title: String(j?.title || title),
      url: String(j?.content_urls?.desktop?.page || summaryUrl),
      snippet: extract.slice(0, 240),
      source: '维基百科'
    }
  } catch {
    return null
  }
}

async function fromBing(q: string): Promise<ExamRef[]> {
  const html = await getText(
    `https://cn.bing.com/search?q=${encodeURIComponent(q)}&setlang=zh-CN&ensearch=0`
  )
  if (!html) return []
  const out: ExamRef[] = []
  const blocks = html.match(/<li class="b_algo"[\s\S]*?<\/li>/gi) || []
  for (const block of blocks) {
    const a = block.match(/<h2[^>]*>[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i)
    if (!a) continue
    let url = decodeEntities(a[1])
    if (!/^https?:/i.test(url)) continue
    if (/bing\.com\/ck\//i.test(url)) continue
    const title = plain(a[2])
    const p = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i)
    const snippet = plain(p?.[1] || '').slice(0, 220)
    if (!title || snippet.length < 15) continue
    out.push({ title, url, snippet, source: 'Bing' })
    if (out.length >= 3) break
  }
  return out
}

async function fromDuckDuckGo(q: string): Promise<ExamRef[]> {
  const html = await getText(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}&kl=cn-zh`)
  if (!html) return []
  const out: ExamRef[] = []
  const re = /<a[^>]+class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(html)) && out.length < 3) {
    let url = decodeEntities(m[1])
    const uddg = /[?&]uddg=([^&]+)/.exec(url)
    if (uddg) {
      try {
        url = decodeURIComponent(uddg[1])
      } catch {
        /* 保留原样 */
      }
    }
    if (url.startsWith('//')) url = `https:${url}`
    if (!/^https?:/i.test(url)) continue
    const title = plain(m[2])
    const tail = html.slice(m.index, m.index + 2200)
    const sn = tail.match(/class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|div)>/i)
    const snippet = plain(sn?.[1] || '').slice(0, 220)
    if (!title || snippet.length < 15) continue
    out.push({ title, url, snippet, source: 'DuckDuckGo' })
  }
  return out
}

function readCache(key: string): ExamRef[] | null {
  try {
    const row = getDb().prepare('SELECT refs, fetched_at FROM kb_cache WHERE key = ?').get(key) as any
    if (!row) return null
    const age = Date.now() - Number(row.fetched_at || 0)
    const refs: ExamRef[] = JSON.parse(row.refs || '[]')
    const ttl = refs.length ? CACHE_DAYS : EMPTY_CACHE_DAYS
    if (age > ttl * 86_400_000) return null
    return Array.isArray(refs) ? refs : null
  } catch {
    return null
  }
}

function writeCache(key: string, q: string, refs: ExamRef[]): void {
  try {
    getDb()
      .prepare(
        `INSERT INTO kb_cache (key, query, refs, fetched_at) VALUES (?,?,?,?)
         ON CONFLICT(key) DO UPDATE SET query = excluded.query, refs = excluded.refs, fetched_at = excluded.fetched_at`
      )
      .run(key, q, JSON.stringify(refs), Date.now())
  } catch {
    /* 缓存失败不影响出题 */
  }
}

function dedupe(refs: ExamRef[]): ExamRef[] {
  const seen = new Set<string>()
  const out: ExamRef[] = []
  for (const r of refs) {
    if (!r?.snippet) continue
    const k = sha1(`${r.title}|${r.snippet.slice(0, 60)}`)
    if (seen.has(k)) continue
    seen.add(k)
    out.push(r)
  }
  return out
}

/**
 * 按关键词取参考片段。永不抛异常；拿不到就返回空数组。
 * 顺序：百科 → 维基 → Bing → DuckDuckGo，最多 limit 条。
 */
export async function searchReferences(rawQuery: string, limit = 4): Promise<ExamRef[]> {
  const q = cleanQuery(rawQuery)
  if (q.length < 2) return []
  const key = sha1(q)
  const cached = readCache(key)
  if (cached) return cached.slice(0, limit)

  const tasks = [fromBaike(q), fromWiki(q), fromBing(q), fromDuckDuckGo(q)]
  const settled = await Promise.allSettled(tasks)
  const refs: ExamRef[] = []
  for (const r of settled) {
    if (r.status !== 'fulfilled' || !r.value) continue
    if (Array.isArray(r.value)) refs.push(...r.value)
    else refs.push(r.value)
  }
  const out = dedupe(refs).slice(0, Math.max(limit, 4))
  writeCache(key, q, out)
  return out.slice(0, limit)
}

/** 只给「测试联网」用：不读缓存，直接看能不能拿到东西 */
export async function searchNow(rawQuery: string): Promise<ExamRef[]> {
  const q = cleanQuery(rawQuery)
  if (q.length < 2) return []
  const settled = await Promise.allSettled([fromBaike(q), fromWiki(q), fromBing(q)])
  const refs: ExamRef[] = []
  for (const r of settled) {
    if (r.status !== 'fulfilled' || !r.value) continue
    if (Array.isArray(r.value)) refs.push(...r.value)
    else refs.push(r.value)
  }
  return dedupe(refs).slice(0, 4)
}
