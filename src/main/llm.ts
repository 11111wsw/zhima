import { readConfig } from './config'
import { decSecret } from './secret'
import { logLine } from './logger'

/**
 * 模型接口：OpenAI 兼容的 /chat/completions。
 *
 * 翻译、出题、AI 制卡、导图关系判断都走这里。调用方负责「失败就落回本地规则」，
 * 这里只把错误说清楚（密钥错了 / 地址错了 / 额度没了 / 超时），不吞异常。
 */

export class LlmError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export interface LlmPreset {
  id: string
  label: string
  baseUrl: string
  model: string
}

export const LLM_PRESETS: Record<string, Omit<LlmPreset, 'id'>> = {
  deepseek: { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  openai: { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  dashscope: {
    label: '通义千问',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus'
  },
  moonshot: { label: 'Kimi', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
  zhipu: { label: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' },
  custom: { label: '自定义', baseUrl: '', model: '' }
}

export function llmPresets(): LlmPreset[] {
  return Object.entries(LLM_PRESETS).map(([id, v]) => ({ id, ...v }))
}

export interface LlmRuntime {
  provider: string
  baseUrl: string
  model: string
  apiKey: string
  enabled: boolean
  temperature: number
  timeoutMs: number
  keyBroken: boolean
  configured: boolean
}

export function llmConfig(): LlmRuntime {
  const raw: any = readConfig().llm || {}
  const preset = LLM_PRESETS[raw.provider] || LLM_PRESETS.custom
  const baseUrl = String(raw.baseUrl || preset.baseUrl || '')
    .trim()
    .replace(/\/+$/, '')
  const model = String(raw.model || preset.model || '').trim()
  const apiKey = String(raw.apiKey || decSecret(String(raw._enc || '')) || '').trim()
  const enabled = raw.enabled !== false
  return {
    provider: raw.provider || 'custom',
    baseUrl,
    model,
    apiKey,
    enabled,
    temperature: typeof raw.temperature === 'number' ? raw.temperature : 0.3,
    timeoutMs: Number(raw.timeoutMs) > 0 ? Number(raw.timeoutMs) : 60_000,
    keyBroken: !!raw.keyBroken,
    configured: enabled && !!baseUrl && !!model && !!apiKey
  }
}

export interface LlmStatus {
  configured: boolean
  enabled: boolean
  provider: string
  baseUrl: string
  model: string
  hasKey: boolean
  keyBroken: boolean
  /** 已存 Key 的明文，只给设置页的「眼睛」用 */
  apiKey?: string
}

export function llmStatus(): LlmStatus {
  const c = llmConfig()
  return {
    configured: c.configured,
    enabled: c.enabled,
    provider: c.provider,
    baseUrl: c.baseUrl,
    model: c.model,
    hasKey: !!c.apiKey,
    // 设置页的「眼睛」要能看见已存的 key；只在这台机器上返回，不随包发出去
    apiKey: c.apiKey || '',
    keyBroken: c.keyBroken
  }
}

function chatEndpoint(baseUrl: string): string {
  const u = String(baseUrl || '')
    .trim()
    .replace(/\/+$/, '')
  if (!u) return ''
  if (/\/chat\/completions$/.test(u)) return u
  if (/\/v\d+[a-z]*$/i.test(u)) return `${u}/chat/completions`
  return `${u}/v1/chat/completions`
}

function httpError(status: number, body: string): string {
  const head = String(body || '')
    .slice(0, 200)
    .replace(/\s+/g, ' ')
  if (status === 401 || status === 403)
    return `密钥被拒绝（${status}）：检查 API Key 是否抄错、是否已过期。`
  if (status === 404)
    return `接口地址或模型名不对（404）：Base URL 一般以 /v1 结尾，模型名要写接口文档里的完整名字。`
  if (status === 429) return '调用太频繁或额度用完了（429），稍等一下再试。'
  if (status === 400 && /model/i.test(head)) return `模型名不被接受（400）：${head}`
  if (status >= 500) return `模型服务端出错（${status}），过一会儿再试。`
  return `接口返回 ${status}：${head || '没有更多信息'}`
}

export interface ChatResult {
  text: string
  tokensIn: number
  tokensOut: number
}

/** 底层调用：返回正文 + token 用量 */
export async function chatFull(input: {
  system?: string
  user: string
  maxTokens?: number
  temperature?: number
  timeoutMs?: number
  json?: boolean
}): Promise<ChatResult> {
  const c = llmConfig()
  if (!c.enabled) {
    throw new LlmError('LLM_OFF', '模型接口已关闭：到「设置 → 模型接口」打开开关')
  }
  if (!c.baseUrl || !c.model) {
    throw new LlmError('LLM_UNSET', '还没配置模型接口：到「设置 → 模型接口」选一家、填 API Key')
  }
  if (!c.apiKey) {
    throw new LlmError(
      c.keyBroken ? 'LLM_KEY_BROKEN' : 'LLM_NO_KEY',
      c.keyBroken
        ? '保存的 API Key 解不开了（换过电脑或系统用户），到设置里重新填一次'
        : '还没填 API Key：到「设置 → 模型接口」填一个'
    )
  }
  const messages: any[] = []
  if (input.system) messages.push({ role: 'system', content: String(input.system) })
  messages.push({ role: 'user', content: String(input.user || '') })
  const body: any = {
    model: c.model,
    messages,
    temperature: typeof input.temperature === 'number' ? input.temperature : c.temperature,
    max_tokens: Number(input.maxTokens) > 0 ? Number(input.maxTokens) : 900,
    stream: false
  }
  if (input.json) body.response_format = { type: 'json_object' }
  const timeoutMs = Number(input.timeoutMs) > 0 ? Number(input.timeoutMs) : c.timeoutMs
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  const t0 = Date.now()
  try {
    const res = await fetch(chatEndpoint(c.baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.apiKey}` },
      body: JSON.stringify(body),
      signal: ac.signal
    })
    const text = await res.text()
    if (!res.ok) throw new LlmError('LLM_HTTP', httpError(res.status, text))
    let data: any
    try {
      data = JSON.parse(text)
    } catch {
      throw new LlmError(
        'LLM_BAD_RESPONSE',
        '接口返回的不是 JSON，检查 Base URL 是否指到了兼容 /chat/completions 的地址'
      )
    }
    const content = data?.choices?.[0]?.message?.content
    if (typeof content !== 'string' || !content.trim()) {
      throw new LlmError('LLM_EMPTY', '接口没有返回正文内容，换个模型名再试')
    }
    logLine(
      'info',
      `llm ok model=${c.model} ${Date.now() - t0}ms in=${data?.usage?.prompt_tokens ?? '?'} out=${
        data?.usage?.completion_tokens ?? '?'
      }`
    )
    return {
      text: content.trim(),
      tokensIn: Number(data?.usage?.prompt_tokens) || 0,
      tokensOut: Number(data?.usage?.completion_tokens) || 0
    }
  } catch (e: any) {
    if (e?.name === 'AbortError') {
      throw new LlmError(
        'LLM_TIMEOUT',
        `请求超时（${Math.round(timeoutMs / 1000)} 秒）：网络慢或模型太慢，可在设置里调大超时`
      )
    }
    if (e instanceof LlmError) throw e
    if (/fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|network|Failed to fetch/i.test(String(e?.message))) {
      throw new LlmError('LLM_NETWORK', '连不上接口地址：检查网络、Base URL 是否写全（含 https://）')
    }
    throw new LlmError('LLM_ERROR', String(e?.message || e))
  } finally {
    clearTimeout(timer)
  }
}

/** 兼容旧调用点（exam / mindmap / provenance）：只要正文 */
export async function chat(opts: {
  kind: string
  system: string
  user: string
  scope?: string
  maxTokens?: number
  temperature?: number
}): Promise<ChatResult> {
  const r = await chatFull({
    system: opts.system,
    user: opts.user,
    maxTokens: opts.maxTokens,
    temperature: opts.temperature
  })
  logLine('debug', `llm kind=${opts.kind} scope=${opts.scope || ''}`)
  return r
}

/** 宽松 JSON 解析：```json 包裹、前后有说明文字、数组被对象包一层都能认 */
/** 把被截断的 JSON 补全：只认结构字符，不碰字符串内容 */
function closeJson(prefix: string): string | null {
  const stack: string[] = []
  let inStr = false
  let esc = false
  for (const ch of prefix) {
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === '{' || ch === '[') stack.push(ch)
    else if (ch === '}' || ch === ']') {
      if (!stack.length) return null
      stack.pop()
    }
  }
  let out = prefix
  if (inStr) out += '"'
  out += stack
    .reverse()
    .map((c) => (c === '{' ? '}' : ']'))
    .join('')
  return out
}

export function parseJsonLoose<T>(text: string): T {
  let t = (text || '').trim()
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (fence) t = fence[1].trim()
  try {
    return JSON.parse(t) as T
  } catch {
    const obj = t.match(/[{\[][\s\S]*[}\]]/)
    if (obj) {
      try {
        return JSON.parse(obj[0]) as T
      } catch {
        /* fallthrough */
      }
    }
    // 输出被 max_tokens 截断是常事：从后往前找「最后一个完整的 }/]」，补全外层括号再试
    const cuts: number[] = []
    for (let i = t.length - 1; i >= 0 && cuts.length < 120; i--) {
      const ch = t[i]
      if (ch === '}' || ch === ']') cuts.push(i + 1)
    }
    for (const cut of cuts) {
      const fixed = closeJson(t.slice(0, cut))
      if (!fixed) continue
      try {
        const v = JSON.parse(fixed) as any
        // 截断的 {"cards":[…]} 里通常只剩几条，够用
        if (v && typeof v === 'object') return v as T
      } catch {
        /* 继续往前缩 */
      }
    }
    // 最后兜底：把能单独解析的对象捞出来（模型忘了包 cards 时也能救）
    const objs: any[] = []
    const re = /\{[^{}]*\}/g
    let m: RegExpExecArray | null
    while ((m = re.exec(t))) {
      try {
        const v = JSON.parse(m[0])
        if (v && typeof v === 'object') objs.push(v)
      } catch {
        /* 单个对象也不合法就跳过 */
      }
    }
    if (objs.length) {
      if (t.includes('"cards"')) return { cards: objs } as T
      return objs as unknown as T
    }
    throw new LlmError('LLM_BAD_JSON', `没有可解析的 JSON：${t.slice(0, 200)}`)
  }
}

/** 要 JSON 的调用：先带 response_format，接口不认就退回普通模式再解析 */
export async function llmJson<T>(
  system: string,
  user: string,
  opts: { maxTokens?: number; temperature?: number } = {}
): Promise<T> {
  let raw: string
  try {
    raw = (await chatFull({ system, user, json: true, ...opts })).text
  } catch (e: any) {
    if (e?.code && e.code !== 'LLM_HTTP') throw e
    if (/response_format|json_object|400/i.test(String(e?.message || ''))) {
      raw = (await chatFull({ system, user, json: false, ...opts })).text
    } else {
      throw e
    }
  }
  const parsed = parseJsonLoose<T>(raw)
  if (!parsed || typeof parsed !== 'object') {
    throw new LlmError('LLM_BAD_JSON', '模型没有按 JSON 返回，再试一次或换一个更强的模型')
  }
  return parsed
}

export async function llmTest(): Promise<{
  ok: boolean
  model?: string
  baseUrl?: string
  latencyMs: number
  sample?: string
  error?: string
}> {
  const t0 = Date.now()
  try {
    const c = llmConfig()
    const r = await chatFull({
      system: '你是连通性测试助手，只回一句话。',
      user: '只回复两个字：可用',
      maxTokens: 16,
      temperature: 0,
      timeoutMs: 30_000
    })
    return {
      ok: true,
      model: c.model,
      baseUrl: c.baseUrl,
      latencyMs: Date.now() - t0,
      sample: String(r.text).slice(0, 40)
    }
  } catch (e: any) {
    return { ok: false, error: String(e?.message || e), latencyMs: Date.now() - t0 }
  }
}
