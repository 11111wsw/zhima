import { app, shell } from 'electron'
import { join } from 'path'
import fs from 'fs'
import { DATA_DIR } from './config'

/**
 * 运行日志：%DATA_DIR%\logs\zhimai-YYYY-MM-DD.log
 *
 * 打包后没有控制台，用户遇到「点了没反应 / 白屏 / 导入失败」时，
 * 唯一能拿到的证据就是这份日志。所以主进程的所有关键路径都要写一行，
 * 并且保留最近 14 天，避免长期使用后日志把盘塞满。
 */
export const LOG_DIR = join(DATA_DIR, 'logs')
const KEEP_DAYS = 14

function today(): string {
  const d = new Date()
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function logFile(): string {
  return join(LOG_DIR, `zhimai-${today()}.log`)
}

/** 只留最近 KEEP_DAYS 天，删掉更早的 */
function prune(): void {
  try {
    const files = fs.readdirSync(LOG_DIR).filter((f) => f.startsWith('zhimai-') && f.endsWith('.log'))
    if (files.length <= KEEP_DAYS) return
    files.sort()
    for (const f of files.slice(0, files.length - KEEP_DAYS)) {
      try {
        fs.unlinkSync(join(LOG_DIR, f))
      } catch {
        /* 被占用就下次再删 */
      }
    }
  } catch {
    /* 目录还不存在 */
  }
}

let ready = false
function ensure(): void {
  if (ready) return
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true })
    prune()
    ready = true
  } catch {
    /* 盘满 / 无权限：日志写不进去不能影响主流程 */
  }
}

function fmt(v: unknown): string {
  if (typeof v === 'string') return v
  if (v instanceof Error) return `${v.message}\n${v.stack || ''}`
  try {
    return JSON.stringify(v)
  } catch {
    return String(v)
  }
}

export function logLine(level: 'info' | 'warn' | 'error' | 'debug', message: string): void {
  const line = `[${new Date().toISOString()}] [${level}] ${message}\n`
  try {
    ensure()
    fs.appendFileSync(logFile(), line, 'utf8')
  } catch {
    /* ignore */
  }
  if (level === 'error') console.error('[zhimai]', message)
  else console.log('[zhimai]', message)
}

/** 把 console 的四个通道同时落到日志文件，第三方库的报错也能留住 */
export function installConsoleLog(): void {
  const orig = {
    log: console.log.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console)
  }
  console.log = (...a: unknown[]) => {
    orig.log(...a)
    logLine('info', a.map(fmt).join(' '))
  }
  console.info = (...a: unknown[]) => {
    orig.info(...a)
    logLine('info', a.map(fmt).join(' '))
  }
  console.warn = (...a: unknown[]) => {
    orig.warn(...a)
    logLine('warn', a.map(fmt).join(' '))
  }
  console.error = (...a: unknown[]) => {
    orig.error(...a)
    logLine('error', a.map(fmt).join(' '))
  }
}

export function logFilePath(): string {
  ensure()
  return logFile()
}

export function logDir(): string {
  ensure()
  return LOG_DIR
}

/** 最近 400 行，给设置页的「查看日志」用 */
export function tailLog(lines = 400): string {
  try {
    ensure()
    const text = fs.readFileSync(logFile(), 'utf8')
    return text.split(/\r?\n/).slice(-lines).join('\n')
  } catch (e) {
    return `读取日志失败：${String(e)}`
  }
}

export function openLogFile(): void {
  ensure()
  try {
    shell.openPath(LOG_DIR)
  } catch {
    /* ignore */
  }
}

export function appVersion(): string {
  try {
    return app.getVersion()
  } catch {
    return '0.0.0'
  }
}
