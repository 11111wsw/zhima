import crypto from 'crypto'
import os from 'os'

/**
 * API Key 的落盘加密。
 *
 * config.json 是明文 JSON，直接把 Key 写进去等于给任何能读文件的人看。
 * 这里用一个「本机 + 本用户」派生的密钥做 AES-256-GCM：换机器或换用户就解不开，
 * 但同一台机器上重启、重装都能继续用（不依赖 DPAPI，避免个别环境不可用）。
 *
 * 存进配置的格式：
 *   ''            没填
 *   'aes:xxxx'    本方案加密后的密文
 *   'plain:xxxx'  用户明确要求明文（保留兼容）
 *   其它          老版本的明文，读到后立即加密重写
 */

/**
 * 加密用的「盐」。3.0 版用的是 'zhima-llm-v1'，这里必须继续用同一个，
 * 否则用户从 3.0 升级上来，原来的 API Key 会全部解不开（会看到「密钥解不开了」）。
 * 新写入一律用第一个；后面的只用于解开历史版本写下的密文。
 */
const SEED_SALTS = ['zhima-llm-v1', 'zhimai-llm-v1']

function machineSeed(salt: string): string {
  let user = ''
  let home = ''
  try {
    user = os.userInfo().username || ''
    home = os.userInfo().homedir || ''
  } catch {
    /* 极端环境下取不到用户信息就退化成只用机器名 */
  }
  return [
    os.hostname() || '',
    user,
    home,
    process.env.COMPUTERNAME || '',
    os.platform(),
    os.arch(),
    salt
  ].join('|')
}

function secretKeys(): Buffer[] {
  return SEED_SALTS.map((salt) => crypto.createHash('sha256').update(machineSeed(salt)).digest())
}

function secretKey(): Buffer {
  return secretKeys()[0]
}

export function encSecret(plain: string): string {
  const p = String(plain || '')
  if (!p) return ''
  if (/^(aes|plain|dpapi):/.test(p)) return p
  try {
    const iv = crypto.randomBytes(12)
    const c = crypto.createCipheriv('aes-256-gcm', secretKey(), iv)
    const body = Buffer.concat([c.update(p, 'utf8'), c.final()])
    return 'aes:' + Buffer.concat([iv, c.getAuthTag(), body]).toString('base64')
  } catch {
    return p
  }
}

export function decSecret(stored: string): string {
  const v = String(stored || '')
  if (!v) return ''
  if (v.startsWith('aes:')) {
    const raw = Buffer.from(v.slice(4), 'base64')
    if (raw.length < 29) return ''
    const iv = raw.subarray(0, 12)
    const tag = raw.subarray(12, 28)
    const data = raw.subarray(28)
    // 老版本（zhima 盐）和新版本（zhimai 盐）都试一遍
    for (const key of secretKeys()) {
      try {
        const d = crypto.createDecipheriv('aes-256-gcm', key, iv)
        d.setAuthTag(tag)
        return Buffer.concat([d.update(data), d.final()]).toString('utf8')
      } catch {
        /* 换下一个盐继续试 */
      }
    }
    return ''
  }
  if (v.startsWith('dpapi:')) return ''
  if (v.startsWith('plain:')) return v.slice(6)
  return v
}
