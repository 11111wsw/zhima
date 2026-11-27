import { app } from 'electron'
import { join, dirname } from 'path'
import fs from 'fs'
import type { AppConfig, SchedulerParams } from '../shared/types'
import { decSecret } from './secret'

/**
 * 数据目录解析顺序：
 *   1. 环境变量 ZHIMA_DATA_DIR（测试用，指向临时目录就能模拟全新安装）
 *   2. %APPDATA%\ZhiMai\location.json 里记录的目录（设置里「更改数据目录」写的）
 *   3. %APPDATA%\ZhiMai
 *
 * 改名迁移：老版本用过 %APPDATA%\Zhima（3.0 之前）和 %APPDATA%\YiKa（忆卡）。
 * 新目录不存在、老目录存在时整目录改名过来；改名失败（占用 / 跨盘）就继续用老目录，
 * 绝不因为改名失败让用户的牌组和 PDF「消失」。
 */
const APP_DATA = app.getPath('appData')
const HOME_DIR = join(APP_DATA, 'ZhiMai')
const LEGACY_DIRS = [join(APP_DATA, 'Zhima'), join(APP_DATA, 'YiKa')]
const POINTER_FILE = join(HOME_DIR, 'location.json')

function pointerDir(): string {
  try {
    if (!fs.existsSync(POINTER_FILE)) return ''
    const raw = JSON.parse(fs.readFileSync(POINTER_FILE, 'utf-8'))
    const dir = String(raw?.dir || '').trim()
    if (!dir) return ''
    fs.mkdirSync(dir, { recursive: true })
    return dir
  } catch {
    return ''
  }
}

function migrateLegacy(): void {
  if (fs.existsSync(HOME_DIR)) return
  for (const old of LEGACY_DIRS) {
    if (!fs.existsSync(old)) continue
    try {
      // 只复制不搬走：用户可能同时留着旧版安装（%APPDATA%\Zhima），
      // 一旦 rename 走了，旧版打开会看到一本空库，以为数据丢了。
      copyDir(old, HOME_DIR)
      return
    } catch {
      // 被占用 / 跨盘符：宁可留着老名字，也不能让用户以为数据没了
      fs.rmSync(HOME_DIR, { recursive: true, force: true })
      return
    }
  }
}

function resolveDataDir(): string {
  const override = process.env.ZHIMA_DATA_DIR
  if (override && override.trim()) {
    const dir = override.trim()
    fs.mkdirSync(dir, { recursive: true })
    return dir
  }
  migrateLegacy()
  const fromPointer = pointerDir()
  if (fromPointer) return fromPointer
  // 老目录没迁成功时继续用它，保证数据可见
  for (const old of LEGACY_DIRS) if (fs.existsSync(old) && !fs.existsSync(HOME_DIR)) return old
  return HOME_DIR
}

export const DATA_DIR = resolveDataDir()
export const PDFS_DIR = join(DATA_DIR, 'pdfs')
export const CACHE_DIR = join(DATA_DIR, 'cache')
export const MEDIA_DIR = join(DATA_DIR, 'media')
export const SNAPSHOT_DIR = join(DATA_DIR, 'snapshots')
export const CONFIG_FILE = join(DATA_DIR, 'config.json')

export const DEFAULT_SCHEDULER: SchedulerParams = {
  initialEase: 2.5,
  startInterval: 1,
  hardFactor: 1.2,
  easyBonus: 1.3,
  lapseInterval: 0.0069,
  maxInterval: 3650,
  minEase: 1.3,
  maxEase: 3.2
}

const DEFAULT_CONFIG: AppConfig = {
  theme: 'system',
  wallpaper: '',
  batchBack: 'empty',
  scheduler: { ...DEFAULT_SCHEDULER },
  hotkeys: { quickCapture: 'Control+Alt+M' },
  llm: {
    enabled: false,
    provider: 'deepseek',
    baseUrl: '',
    apiKey: '',
    model: '',
    temperature: 0.3,
    timeoutMs: 60000
  },
  exam: {
    webSearch: true,
    verify: true
  },
  shortcuts: {}
}

export function ensureDirs(): void {
  for (const d of [DATA_DIR, PDFS_DIR, CACHE_DIR, MEDIA_DIR, SNAPSHOT_DIR, join(DATA_DIR, 'logs')]) {
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true })
  }
}

let cache: AppConfig | null = null

export function readConfig(): AppConfig {
  if (cache) return cache
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'))
      const loaded: AppConfig = {
        ...DEFAULT_CONFIG,
        ...raw,
        scheduler: { ...DEFAULT_SCHEDULER, ...(raw.scheduler || {}) },
        llm: { ...DEFAULT_CONFIG.llm!, ...(raw.llm || {}) },
        exam: { ...DEFAULT_CONFIG.exam!, ...(raw.exam || {}) }
      }
      // 新版就是本地明文保存（用户明确要求别过度加密）；老数据里的 aes:/dpapi: 密文
      // 仍能解开，所以升级上来不用重填 Key。
      const stored = String((loaded.llm as any)?.apiKey || '')
      const plain = decSecret(stored)
      loaded.llm = {
        ...loaded.llm!,
        apiKey: plain,
        keyBroken: false
      } as any
      cache = loaded
      return loaded
    }
  } catch {
    /* 配置损坏时回落到默认值 */
  }
  const fallback: AppConfig = {
    ...DEFAULT_CONFIG,
    scheduler: { ...DEFAULT_SCHEDULER },
    exam: { ...DEFAULT_CONFIG.exam! }
  }
  cache = fallback
  return fallback
}

export function writeConfig(patch: Partial<AppConfig>): AppConfig {
  const cur = readConfig()
  const next: AppConfig = {
    ...cur,
    ...patch,
    scheduler: { ...cur.scheduler, ...(patch.scheduler || {}) },
    llm: patch.llm ? { ...(cur.llm || DEFAULT_CONFIG.llm!), ...patch.llm } : cur.llm,
    exam: patch.exam ? { ...(cur.exam || DEFAULT_CONFIG.exam!), ...patch.exam } : cur.exam
  }
  cache = next
  ensureDirs()
  // 本地明文落盘：用户要求「只要本地保存，不用过度加密」；不随安装包发出去。
  // 没显式改 apiKey 时内存里已经是明文，直接沿用，避免改个主题把 Key 弄丢。
  const llm: any = { ...(next.llm || {}) }
  const explicit = !!(patch.llm && Object.prototype.hasOwnProperty.call(patch.llm, 'apiKey'))
  const plain = explicit ? String(llm.apiKey || '') : String(llm.apiKey || '') || decSecret(String(llm._enc || ''))
  llm.apiKey = plain
  delete llm._enc
  delete llm.keyBroken
  const disk: any = { ...next, llm: { ...llm } }
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(disk, null, 2), 'utf-8')
  return next
}

export function resetSchedulerParams(): AppConfig {
  return writeConfig({ scheduler: { ...DEFAULT_SCHEDULER } })
}

function copyDir(from: string, to: string): void {
  fs.mkdirSync(to, { recursive: true })
  for (const ent of fs.readdirSync(from, { withFileTypes: true })) {
    const s = join(from, ent.name)
    const d = join(to, ent.name)
    if (ent.isDirectory()) copyDir(s, d)
    else {
      try {
        fs.copyFileSync(s, d)
      } catch {
        /* 单个文件失败不阻断整体搬迁 */
      }
    }
  }
}

export interface MoveResult {
  ok: boolean
  dir: string
  copied: boolean
  message?: string
}

/**
 * 更改数据目录。默认把现有数据整份复制过去（不删原目录，用户反悔还能找回来），
 * 然后写 location.json，重启后生效。
 */
export function changeDataDir(next: string, moveData = true): MoveResult {
  const dir = String(next || '').trim()
  if (!dir) return { ok: false, dir: DATA_DIR, copied: false, message: '目录为空' }
  try {
    fs.mkdirSync(dir, { recursive: true })
    const probe = join(dir, '.write-test')
    fs.writeFileSync(probe, 'ok')
    fs.unlinkSync(probe)
  } catch (e) {
    return { ok: false, dir: DATA_DIR, copied: false, message: `目录不可写：${String(e)}` }
  }
  let copied = false
  if (moveData && dir !== DATA_DIR) {
    try {
      copyDir(DATA_DIR, dir)
      copied = true
    } catch (e) {
      return { ok: false, dir: DATA_DIR, copied: false, message: `复制数据失败：${String(e)}` }
    }
  }
  try {
    fs.mkdirSync(dirname(POINTER_FILE), { recursive: true })
    fs.writeFileSync(POINTER_FILE, JSON.stringify({ dir }, null, 2), 'utf-8')
  } catch (e) {
    return { ok: false, dir: DATA_DIR, copied: false, message: `写入位置记录失败：${String(e)}` }
  }
  return { ok: true, dir, copied }
}
