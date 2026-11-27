import { createHash } from 'crypto'
import fs from 'fs'
import path from 'path'
import Database from 'better-sqlite3'
import { getDb, closeDb, DB_FILE } from './db'
import { SNAPSHOT_DIR, ensureDirs } from './config'
import { invalidateTermCache } from './terms'

const RETENTION_DAYS = 30
const HOUR = 3_600_000

export interface SnapshotRow {
  id: number
  path: string
  bytes: number
  sha1: string
  kind: string
  note: string
  created_at: number
}

function sha1File(file: string): string {
  return createHash('sha1').update(fs.readFileSync(file)).digest('hex')
}

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/** 用 SQLite 官方 backup 接口做一致性快照，不会拷到写了一半的 WAL */
export async function createSnapshot(kind: 'auto' | 'manual' = 'auto', note = ''): Promise<SnapshotRow> {
  ensureDirs()
  const db = getDb()
  const file = path.join(SNAPSHOT_DIR, `snap-${stamp()}-${kind}.sqlite`)
  await db.backup(file)
  const bytes = fs.statSync(file).size
  const sha1 = sha1File(file)
  const r = db
    .prepare('INSERT INTO snapshots (path, bytes, sha1, kind, note, created_at) VALUES (?,?,?,?,?,?)')
    .run(file, bytes, sha1, kind, note, Date.now())
  pruneSnapshots()
  return {
    id: Number(r.lastInsertRowid),
    path: file,
    bytes,
    sha1,
    kind,
    note,
    created_at: Date.now()
  }
}

export function listSnapshots(limit = 100): SnapshotRow[] {
  const db = getDb()
  return db
    .prepare('SELECT * FROM snapshots ORDER BY created_at DESC LIMIT ?')
    .all(limit) as SnapshotRow[]
}

export function pruneSnapshots(days = RETENTION_DAYS): { removed: number } {
  const db = getDb()
  const cutoff = Date.now() - days * 24 * HOUR
  const old = db
    .prepare("SELECT * FROM snapshots WHERE created_at < ? AND kind = 'auto' ORDER BY created_at ASC")
    .all(cutoff) as SnapshotRow[]
  for (const s of old) {
    try {
      if (fs.existsSync(s.path)) fs.unlinkSync(s.path)
    } catch {
      /* 文件可能已被手动删除 */
    }
    db.prepare('DELETE FROM snapshots WHERE id = ?').run(s.id)
  }
  return { removed: old.length }
}

export function verifySnapshot(id: number): { ok: boolean; expected: string; actual: string } {
  const row = getDb().prepare('SELECT * FROM snapshots WHERE id = ?').get(id) as SnapshotRow
  if (!row) throw new Error('快照不存在')
  if (!fs.existsSync(row.path)) return { ok: false, expected: row.sha1, actual: '文件缺失' }
  const actual = sha1File(row.path)
  return { ok: actual === row.sha1, expected: row.sha1, actual }
}

export async function restoreFromSnapshot(id: number): Promise<{ ok: boolean; safety?: string }> {
  const row = getDb().prepare('SELECT * FROM snapshots WHERE id = ?').get(id) as SnapshotRow
  if (!row) throw new Error('快照不存在')
  if (!fs.existsSync(row.path)) throw new Error('快照文件已丢失')
  const check = verifySnapshot(id)
  if (!check.ok) throw new Error('快照校验失败，文件可能损坏')

  // 恢复前先给现状留一份，避免二次误操作
  const safety = await createSnapshot('manual', `恢复快照 #${id} 之前`)

  closeDb()
  for (const suffix of ['-wal', '-shm']) {
    const f = `${DB_FILE}${suffix}`
    if (fs.existsSync(f)) {
      try {
        fs.unlinkSync(f)
      } catch {
        /* ignore */
      }
    }
  }
  fs.copyFileSync(row.path, DB_FILE)
  getDb()
  invalidateTermCache()
  return { ok: true, safety: safety.path }
}

let timer: NodeJS.Timeout | null = null

export function startAutoSnapshots(onDone?: (s: SnapshotRow) => void): void {
  if (timer) return
  const tick = async () => {
    try {
      const last = getDb()
        .prepare("SELECT created_at FROM snapshots WHERE kind='auto' ORDER BY created_at DESC LIMIT 1")
        .get() as any
      if (last && Date.now() - last.created_at < HOUR) return
      const snap = await createSnapshot('auto')
      onDone?.(snap)
    } catch {
      /* 快照失败不能影响主流程 */
    }
  }
  setTimeout(tick, 20_000)
  timer = setInterval(tick, HOUR)
}

export function stopAutoSnapshots(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}

/**
 * 启动自愈：数据库文件被写坏时，应用本该"进不去设置页也就无法恢复"。
 * 这里直接在启动阶段挑最新的、通过 integrity_check 的快照盖回去，坏文件改名留档。
 */
export function recoverFromLatestSnapshot(): {
  ok: boolean
  from?: string
  broken?: string
  message?: string
} {
  ensureDirs()
  let files: string[] = []
  try {
    files = fs
      .readdirSync(SNAPSHOT_DIR)
      .filter((f) => /^snap-.*\.sqlite$/.test(f))
      .map((f) => path.join(SNAPSHOT_DIR, f))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
  } catch {
    return { ok: false, message: '没有可用的快照目录' }
  }
  if (!files.length) return { ok: false, message: '没有任何快照可恢复' }

  for (const file of files) {
    let usable = false
    try {
      const probe = new Database(file, { readonly: true })
      const check = probe.pragma('integrity_check', { simple: true }) as string
      probe.close()
      usable = check === 'ok'
    } catch {
      usable = false
    }
    if (!usable) continue

    closeDb()
    const broken = `${DB_FILE}.corrupt-${Date.now()}`
    try {
      if (fs.existsSync(DB_FILE)) fs.renameSync(DB_FILE, broken)
      for (const suffix of ['-wal', '-shm']) {
        const f = `${DB_FILE}${suffix}`
        if (fs.existsSync(f)) fs.unlinkSync(f)
      }
      fs.copyFileSync(file, DB_FILE)
      getDb()
      invalidateTermCache()
      return { ok: true, from: file, broken }
    } catch (e: any) {
      return { ok: false, message: `恢复失败：${e?.message || e}` }
    }
  }
  return { ok: false, message: '所有快照都校验失败' }
}
