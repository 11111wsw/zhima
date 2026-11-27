import Database from 'better-sqlite3'
import { join } from 'path'
import fs from 'fs'
import { DATA_DIR, ensureDirs } from './config'

let instance: Database.Database | null = null

export const DB_FILE = join(DATA_DIR, 'db.sqlite')

/** v1：基础表（PDF 词频制卡 + 复习） */
const BASE_SCHEMA = `
CREATE TABLE IF NOT EXISTS decks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS cards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  deck_id INTEGER NOT NULL,
  front TEXT NOT NULL,
  back TEXT NOT NULL DEFAULT '',
  example TEXT NOT NULL DEFAULT '',
  source_pdf_id INTEGER,
  source_page INTEGER,
  source_title TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '',
  due_at INTEGER NOT NULL,
  interval_days REAL NOT NULL DEFAULT 0,
  ease REAL NOT NULL DEFAULT 2.5,
  reps INTEGER NOT NULL DEFAULT 0,
  lapses INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'new',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cards_deck_due ON cards(deck_id, due_at);
CREATE INDEX IF NOT EXISTS idx_cards_due ON cards(due_at);

CREATE TABLE IF NOT EXISTS pdfs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  stored_path TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  page_count INTEGER NOT NULL DEFAULT 0,
  file_hash TEXT NOT NULL DEFAULT '',
  file_size INTEGER NOT NULL DEFAULT 0,
  mtime INTEGER NOT NULL DEFAULT 0,
  imported_at INTEGER NOT NULL,
  token_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS pdf_pages (
  pdf_id INTEGER NOT NULL,
  page_no INTEGER NOT NULL,
  text TEXT NOT NULL,
  PRIMARY KEY (pdf_id, page_no)
);
CREATE INDEX IF NOT EXISTS idx_pdf_pages ON pdf_pages(pdf_id, page_no);

CREATE TABLE IF NOT EXISTS word_stats (
  pdf_id INTEGER NOT NULL,
  token TEXT NOT NULL,
  lemma TEXT NOT NULL DEFAULT '',
  count INTEGER NOT NULL DEFAULT 0,
  first_page INTEGER NOT NULL DEFAULT 1,
  is_proper INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (pdf_id, token)
);
CREATE INDEX IF NOT EXISTS idx_word_stats ON word_stats(pdf_id, count DESC);

CREATE TABLE IF NOT EXISTS word_examples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pdf_id INTEGER NOT NULL,
  token TEXT NOT NULL,
  page_no INTEGER NOT NULL,
  sentence TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_word_examples ON word_examples(pdf_id, token);

CREATE TABLE IF NOT EXISTS review_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  card_id INTEGER NOT NULL,
  rating TEXT NOT NULL,
  reviewed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_review_log_at ON review_log(reviewed_at);

CREATE TABLE IF NOT EXISTS kv (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);
`

/**
 * v2：D1 收件箱 / T1 triage / D3 目录树与智能牌组 / D7 版本与快照 / D6 复习会话
 * 只新增表与列，不重命名、不删除旧结构，保证旧数据可继续用。
 */
const V2_SCHEMA = `
CREATE TABLE IF NOT EXISTS media (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sha1 TEXT NOT NULL UNIQUE,
  path TEXT NOT NULL,
  mime TEXT NOT NULL DEFAULT 'image/jpeg',
  width INTEGER NOT NULL DEFAULT 0,
  height INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  origin TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS inbox_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  raw_text TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'text',
  detected_type TEXT NOT NULL DEFAULT 'plain',
  template TEXT NOT NULL DEFAULT 'plain',
  fields TEXT NOT NULL DEFAULT '{}',
  media_id INTEGER,
  status TEXT NOT NULL DEFAULT 'pending',
  risk_flags TEXT NOT NULL DEFAULT '[]',
  entity_id TEXT,
  source_pdf_id INTEGER,
  source_page INTEGER,
  source_quote TEXT NOT NULL DEFAULT '',
  card_id INTEGER,
  rejected_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inbox_status ON inbox_items(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_inbox_card ON inbox_items(card_id);

CREATE TABLE IF NOT EXISTS nodes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  parent_id INTEGER,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'point',
  path TEXT NOT NULL,
  depth INTEGER NOT NULL DEFAULT 0,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(parent_id, sort);
CREATE INDEX IF NOT EXISTS idx_nodes_path ON nodes(path);

CREATE TABLE IF NOT EXISTS card_nodes (
  card_id INTEGER NOT NULL,
  node_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (card_id, node_id)
);
CREATE INDEX IF NOT EXISTS idx_card_nodes_node ON card_nodes(node_id, card_id);

CREATE TABLE IF NOT EXISTS smart_decks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  filter TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS card_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  card_id INTEGER NOT NULL,
  version_no INTEGER NOT NULL,
  change_kind TEXT NOT NULL DEFAULT 'update',
  batch_id TEXT NOT NULL DEFAULT '',
  snapshot TEXT NOT NULL,
  prev_snapshot TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_card_versions ON card_versions(card_id, version_no DESC);
CREATE INDEX IF NOT EXISTS idx_card_versions_batch ON card_versions(batch_id);

CREATE TABLE IF NOT EXISTS snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0,
  sha1 TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'auto',
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_snapshots_at ON snapshots(created_at DESC);

CREATE TABLE IF NOT EXISTS review_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT '{}',
  queue TEXT NOT NULL DEFAULT '[]',
  cursor INTEGER NOT NULL DEFAULT 0,
  answered INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sessions_open ON review_sessions(finished_at, updated_at DESC);

CREATE TABLE IF NOT EXISTS terms (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  canonical TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS term_aliases (
  term_id INTEGER NOT NULL,
  alias TEXT NOT NULL,
  PRIMARY KEY (term_id, alias)
);
CREATE INDEX IF NOT EXISTS idx_term_aliases ON term_aliases(alias);
`

/** cards 需要的 v2 新增列（含卡型版本化、FSRS 状态、软删除） */
const CARD_COLUMNS: [string, string][] = [
  ['card_type', "TEXT NOT NULL DEFAULT 'basic'"],
  ['type_version', 'INTEGER NOT NULL DEFAULT 1'],
  ['payload', "TEXT NOT NULL DEFAULT '{}'"],
  ['media_id', 'INTEGER'],
  ['entity_id', 'TEXT'],
  ['stability', 'REAL NOT NULL DEFAULT 0'],
  ['difficulty', 'REAL NOT NULL DEFAULT 0'],
  ['algorithm_version', "TEXT NOT NULL DEFAULT 'sm2-1'"],
  ['last_review_at', 'INTEGER'],
  ['deleted_at', 'INTEGER'],
  ['suspend', 'INTEGER NOT NULL DEFAULT 0']
]

function columnExists(db: Database.Database, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
  return rows.some((r) => r.name === column)
}

function addColumn(db: Database.Database, table: string, column: string, ddl: string): void {
  if (!columnExists(db, table, column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`)
  }
}

const TERM_SEED: [string, string[]][] = [
  ['心肌梗死', ['心梗', 'AMI', '急性心肌梗死', 'myocardial infarction']],
  ['心力衰竭', ['心衰', 'HF', 'heart failure', '充血性心力衰竭', 'CHF']],
  ['高血压', ['HTN', 'hypertension', '高血压病']],
  ['心房颤动', ['房颤', 'AF', 'atrial fibrillation']],
  ['呋塞米', ['速尿', 'furosemide', '呋喃苯胺酸']],
  ['螺内酯', ['安体舒通', 'spironolactone']],
  ['美托洛尔', ['倍他乐克', 'metoprolol']],
  ['阿司匹林', ['aspirin', '乙酰水杨酸']],
  ['慢性阻塞性肺疾病', ['慢阻肺', 'COPD']],
  ['急性肾损伤', ['AKI', '急性肾功能衰竭']],
  ['糖尿病', ['DM', 'diabetes mellitus']],
  ['肝硬化', ['liver cirrhosis', 'LC']]
]

function seedTerms(db: Database.Database): void {
  const count = db.prepare('SELECT COUNT(*) AS c FROM terms').get() as { c: number }
  if (count.c > 0) return
  const insTerm = db.prepare('INSERT INTO terms (canonical, created_at) VALUES (?, ?)')
  const insAlias = db.prepare('INSERT OR IGNORE INTO term_aliases (term_id, alias) VALUES (?, ?)')
  const now = Date.now()
  const tx = db.transaction(() => {
    for (const [canonical, aliases] of TERM_SEED) {
      const id = Number(insTerm.run(canonical, now).lastInsertRowid)
      insAlias.run(id, canonical)
      for (const a of aliases) insAlias.run(id, a)
    }
  })
  tx()
}

function migrate(db: Database.Database): void {
  const v = db.pragma('user_version', { simple: true }) as number
  if (v < 2) {
    db.exec(V2_SCHEMA)
    for (const [col, ddl] of CARD_COLUMNS) addColumn(db, 'cards', col, ddl)
    addColumn(db, 'review_log', 'session_id', 'INTEGER')
    addColumn(db, 'review_log', 'prev_json', 'TEXT')
    addColumn(db, 'review_log', 'next_json', 'TEXT')
    addColumn(db, 'review_log', 'algorithm_version', "TEXT NOT NULL DEFAULT ''")
    seedTerms(db)
    db.pragma('user_version = 2')
  }
  if (v < 3) {
    // 三种强度（看一遍只加 view_count，不碰调度）
    addColumn(db, 'cards', 'view_count', 'INTEGER NOT NULL DEFAULT 0')
    addColumn(db, 'cards', 'last_viewed_at', 'INTEGER')
    addColumn(db, 'review_sessions', 'intensity', "TEXT NOT NULL DEFAULT 'recall'")
    addColumn(db, 'review_log', 'elapsed_ms', 'INTEGER NOT NULL DEFAULT 0')
    addColumn(db, 'review_log', 'timed_out', 'INTEGER NOT NULL DEFAULT 0')
    db.pragma('user_version = 3')
  }
  if (v < 4) {
    // leech（顽固卡）
    addColumn(db, 'cards', 'leech', 'INTEGER NOT NULL DEFAULT 0')
    addColumn(db, 'cards', 'leech_since', 'INTEGER')
    addColumn(db, 'cards', 'leech_reason', "TEXT NOT NULL DEFAULT ''")
    addColumn(db, 'cards', 'leech_history', "TEXT NOT NULL DEFAULT '[]'")
    db.exec(`
      CREATE TABLE IF NOT EXISTS courses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        term TEXT NOT NULL DEFAULT '',
        start_date INTEGER,
        end_date INTEGER,
        archived INTEGER NOT NULL DEFAULT 0,
        archived_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_courses_archived ON courses(archived, created_at DESC);

      CREATE TABLE IF NOT EXISTS card_courses (
        card_id INTEGER NOT NULL,
        course_id INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (card_id, course_id)
      );
      CREATE INDEX IF NOT EXISTS idx_card_courses_course ON card_courses(course_id, card_id);

      CREATE TABLE IF NOT EXISTS error_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        card_id INTEGER NOT NULL,
        ts INTEGER NOT NULL,
        mode TEXT NOT NULL DEFAULT 'recall',
        rating TEXT NOT NULL DEFAULT 'again',
        elapsed_ms INTEGER NOT NULL DEFAULT 0,
        answer_snapshot TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT '',
        recurrence INTEGER NOT NULL DEFAULT 0,
        card_deleted INTEGER NOT NULL DEFAULT 0,
        node_id INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_error_events_ts ON error_events(ts DESC);
      CREATE INDEX IF NOT EXISTS idx_error_events_card ON error_events(card_id, ts DESC);
      CREATE INDEX IF NOT EXISTS idx_error_events_node ON error_events(node_id);
    `)
    db.pragma('user_version = 4')
  }
  if (v < 5) {
    // AI 接入：任务记录（可审计、可回滚）+ 预算账本
    db.exec(`
      CREATE TABLE IF NOT EXISTS ai_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'ok',
        model TEXT NOT NULL DEFAULT '',
        tokens_in INTEGER NOT NULL DEFAULT 0,
        tokens_out INTEGER NOT NULL DEFAULT 0,
        scope TEXT NOT NULL DEFAULT '',
        result TEXT NOT NULL DEFAULT '',
        error TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ai_runs_kind ON ai_runs(kind, created_at DESC);

      CREATE TABLE IF NOT EXISTS budget_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER,
        month TEXT NOT NULL DEFAULT '',
        tokens INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_budget_month ON budget_ledger(month);

      CREATE TABLE IF NOT EXISTS ai_suggestions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL DEFAULT '',
        run_id INTEGER,
        target_card_id INTEGER,
        payload TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ai_sug_status ON ai_suggestions(status, created_at DESC);
    `)
    db.pragma('user_version = 5')
  }
  if (v < 6) {
    // 根因聚类的用户反馈（"这条根因不对" → 之后不再输出）
    db.exec(`
      CREATE TABLE IF NOT EXISTS rootcause_feedback (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sig TEXT NOT NULL UNIQUE,
        rejected INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
    `)
    db.pragma('user_version = 6')
  }
  if (v < 7) {
    // X1 出处反驳结果（只标记，不改卡片内容）
    db.exec(`
      CREATE TABLE IF NOT EXISTS card_verdicts (
        card_id INTEGER PRIMARY KEY,
        verdict TEXT NOT NULL DEFAULT 'unchecked',
        evidence TEXT NOT NULL DEFAULT '[]',
        reason TEXT NOT NULL DEFAULT '',
        method TEXT NOT NULL DEFAULT 'local',
        checked_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_verdicts_verdict ON card_verdicts(verdict);
    `)
    db.pragma('user_version = 7')
  }
  if (v < 8) {
    // X5 笔记转卡：记住哪段笔记已经用过（避免重复造卡）
    db.exec(`
      CREATE TABLE IF NOT EXISTS note_snippets (
        hash TEXT PRIMARY KEY,
        cards_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
    `)
    db.pragma('user_version = 8')
  }
  if (v < 9) {
    // 36 病例推理链：会话存档（中途退出能接上）
    db.exec(`
      CREATE TABLE IF NOT EXISTS case_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        topic TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'active',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_case_status ON case_sessions(status, updated_at DESC);
    `)
    db.pragma('user_version = 9')
  }
  if (v < 10) {
    // 28 共享牌组：署名与导入记录
    addColumn(db, 'cards', 'shared_author', "TEXT NOT NULL DEFAULT ''")
    db.exec(`
      CREATE TABLE IF NOT EXISTS medpack_imports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL DEFAULT '',
        author TEXT NOT NULL DEFAULT '',
        card_count INTEGER NOT NULL DEFAULT 0,
        skipped INTEGER NOT NULL DEFAULT 0,
        conflicts INTEGER NOT NULL DEFAULT 0,
        chapters TEXT NOT NULL DEFAULT '[]',
        deck_id INTEGER,
        created_at INTEGER NOT NULL
      );
    `)
    db.pragma('user_version = 10')
  }
  if (v < 11) {
    // 19 可视化卡型编辑器：模板 + 卡片绑定
    addColumn(db, 'cards', 'template_id', 'INTEGER')
    db.exec(`
      CREATE TABLE IF NOT EXISTS card_templates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL DEFAULT '',
        layout TEXT NOT NULL DEFAULT '{}',
        builtin INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_templates_builtin ON card_templates(builtin, updated_at DESC);
    `)
    db.pragma('user_version = 11')
  }
  if (v < 12) {
    // 考一遍：AI 生成的选项缓存 + 「不熟悉」标记（答错后提高出现频率）
    addColumn(db, 'cards', 'unfamiliar', 'INTEGER NOT NULL DEFAULT 0')
    db.exec(`
      CREATE TABLE IF NOT EXISTS exam_options (
        card_id INTEGER PRIMARY KEY,
        content_hash TEXT NOT NULL DEFAULT '',
        question TEXT NOT NULL DEFAULT '',
        options TEXT NOT NULL DEFAULT '[]',
        answer_index INTEGER NOT NULL DEFAULT 0,
        explain TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'ai',
        created_at INTEGER NOT NULL
      );
    `)
    db.pragma('user_version = 12')
  }
  if (v < 13) {
    // 图谱页：整页渲成图片存下来，直接当图片卡用
    addColumn(db, 'pdfs', 'ocr_pages', 'INTEGER NOT NULL DEFAULT 0')
    addColumn(db, 'pdf_pages', 'media_id', 'INTEGER')
    db.pragma('user_version = 13')
  }
  if (v < 14) {
    // 「考一考」答对才记账。surface 区分这一次是「学新卡」还是「复习旧卡」，
    // 首页的两套进度各自统计，互不串味。老日志一律按 review 算、不算完成。
    addColumn(db, 'review_log', 'surface', "TEXT NOT NULL DEFAULT 'review'")
    addColumn(db, 'review_log', 'counted', 'INTEGER NOT NULL DEFAULT 0')
    addColumn(db, 'review_sessions', 'surface', "TEXT NOT NULL DEFAULT 'review'")
    db.exec('CREATE INDEX IF NOT EXISTS idx_review_log_counted ON review_log(counted, reviewed_at)')
    db.pragma('user_version = 14')
  }
  if (v < 15) {
    // 收藏：一个收藏组就是一张列表，卡片可以被收进多个组。
    // 组名允许重名（用户自己的习惯），靠 id 区分；删除组只解散关系，不动卡片本身。
    db.exec(`
      CREATE TABLE IF NOT EXISTS fav_groups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        sort INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS fav_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id INTEGER NOT NULL REFERENCES fav_groups(id) ON DELETE CASCADE,
        card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        UNIQUE(group_id, card_id)
      );
      CREATE INDEX IF NOT EXISTS idx_fav_items_card ON fav_items(card_id);
      CREATE INDEX IF NOT EXISTS idx_fav_items_group ON fav_items(group_id, created_at);
    `)
    db.pragma('user_version = 15')
  }

  if (v < 16) {
    // 词表排序从「纯词频」换成多信号打分（见 wordScore.ts）：
    //   score     排序主键（泛词/单位/噪声为 0，只沉底不删除）
    //   page_hits 这个词出现在多少页上 —— 判断「泛词」还是「章节考点」的依据
    //   kind      term / plain / generic / unit / number / noise，自动制卡据此过滤
    db.exec(`
      ALTER TABLE word_stats ADD COLUMN score REAL NOT NULL DEFAULT 0;
      ALTER TABLE word_stats ADD COLUMN page_hits INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE word_stats ADD COLUMN kind TEXT NOT NULL DEFAULT '';
      CREATE INDEX IF NOT EXISTS idx_word_stats_score ON word_stats(pdf_id, score DESC);
    `)
    db.pragma('user_version = 16')
  }

  if (v < 17) {
    // 手动分节：用户按缩略图圈「第 X 页到第 Y 页」当一节，之后在这一节里自动选词制卡。
    // 节只记页码范围，不复制正文；卡片靠 inbox_items.section_id 回指，节删了卡片仍在。
    db.exec(`
      CREATE TABLE IF NOT EXISTS sections (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pdf_id INTEGER NOT NULL REFERENCES pdfs(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        start_page INTEGER NOT NULL,
        end_page INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sections_pdf ON sections(pdf_id, start_page);
      ALTER TABLE inbox_items ADD COLUMN section_id INTEGER;
    `)
    db.pragma('user_version = 17')
  }

  if (v < 18) {
    /*
     * 一次性清扫。
     *
     * 早期删卡是硬删除，但 review_log / error_events / card_courses 这些
     * 没有外键约束的附属行不会跟着走。实测库里 166 条复习记录有 109 条、
     * 34 条错题事件有 30 条指向已不存在的卡片 —— 周报和错题本的数字全被这些
     * 幽灵行吹大了。这里先清干净；之后删卡一律走 ipc.ts 的 purgeCardDependents()。
     */
    const now = Date.now()
    db.exec(`
      DELETE FROM review_log   WHERE card_id NOT IN (SELECT id FROM cards);
      DELETE FROM error_events WHERE card_id NOT IN (SELECT id FROM cards);
      DELETE FROM card_courses WHERE card_id NOT IN (SELECT id FROM cards);
      DELETE FROM card_nodes   WHERE card_id NOT IN (SELECT id FROM cards);
      DELETE FROM exam_options WHERE card_id NOT IN (SELECT id FROM cards);
      DELETE FROM fav_items    WHERE card_id NOT IN (SELECT id FROM cards);
    `)
    // 已删卡片的版本历史保留 30 天用于「找回」，更早的清掉（否则设置页里会堆上千条垃圾）
    db.prepare(
      'DELETE FROM card_versions WHERE card_id NOT IN (SELECT id FROM cards) AND created_at < ?'
    ).run(now - 30 * 86_400_000)
    // 挂了一周以上还没做完的复习会话直接收尾（现在续接只认 24 小时内的）
    db.prepare(
      'UPDATE review_sessions SET finished_at = updated_at WHERE finished_at IS NULL AND updated_at < ?'
    ).run(now - 7 * 86_400_000)
    // 功能整体下线、且没有任何代码读写的旧表
    db.exec(`
      DROP TABLE IF EXISTS ai_runs;
      DROP TABLE IF EXISTS ai_suggestions;
      DROP TABLE IF EXISTS budget_ledger;
      DROP TABLE IF EXISTS case_sessions;
      DROP TABLE IF EXISTS note_snippets;
    `)
    db.pragma('user_version = 18')
  }

  if (v < 19) {
    // 可视化卡型编辑器（模板）整体下线：TemplateEditor / TemplateRenderer 已删除，
    // 播种也不会再跑，这张表没有任何读写方了。
    db.exec('DROP TABLE IF EXISTS card_templates;')
    db.pragma('user_version = 19')
  }

  if (v < 20) {
    // 文档导入：pdf / docx / epub / txt …
    // 记住这本书来自哪种格式：PDF 有原版版面，其它格式是重排出来的页面。
    addColumn(db, 'pdfs', 'source_format', "TEXT NOT NULL DEFAULT 'pdf'")
    db.pragma('user_version = 20')
  }

  if (v < 21) {
    // 考一遍升级：
    //   shuffle_v  选项是否已随机化（老缓存第一次读到就地洗牌并回写，解决「答案总在 A」）
    //   topic/difficulty/refs/verified  AI 出题的知识点、难度、参考片段与自检结果
    //   kb_cache   卡片关键词的联网检索结果，30 天内不重复抓
    addColumn(db, 'exam_options', 'shuffle_v', 'INTEGER NOT NULL DEFAULT 0')
    addColumn(db, 'exam_options', 'topic', "TEXT NOT NULL DEFAULT ''")
    addColumn(db, 'exam_options', 'difficulty', "TEXT NOT NULL DEFAULT ''")
    addColumn(db, 'exam_options', 'refs', "TEXT NOT NULL DEFAULT '[]'")
    addColumn(db, 'exam_options', 'verified', 'INTEGER NOT NULL DEFAULT 0')
    db.exec(`
      CREATE TABLE IF NOT EXISTS kb_cache (
        key TEXT PRIMARY KEY,
        query TEXT NOT NULL DEFAULT '',
        refs TEXT NOT NULL DEFAULT '[]',
        fetched_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_kb_cache_time ON kb_cache(fetched_at);
    `)
    db.pragma('user_version = 21')
  }
}

export function getDb(): Database.Database {
  if (instance) return instance
  ensureDirs()
  instance = new Database(DB_FILE)
  instance.pragma('journal_mode = WAL')
  // 大文件导入、每小时快照都会持有写锁；默认 5 秒不够，
  // 撞上另一个窗口在写就会直接抛 SQLITE_BUSY（用户看到的是「导入失败」）
  instance.pragma('busy_timeout = 20000')
  instance.pragma('foreign_keys = ON')
  // 资料库能装多少，之前实际受限于 SQLite 的默认缓存/临时表策略：
  // 默认页缓存只有 2MB，而一本书的正文全部存在 pdf_pages 里，
  // 翻页、全书制卡、全文搜索都会反复落盘。这里放到 64MB 缓存 + 256MB mmap，
  // 并把临时表放内存，几十万页的库也不会明显变慢（磁盘占用不设上限）。
  instance.pragma('cache_size = -65536')
  instance.pragma('mmap_size = 268435456')
  instance.pragma('temp_store = MEMORY')
  instance.pragma('synchronous = NORMAL')
  instance.exec(BASE_SCHEMA)
  migrate(instance)
  const count = instance.prepare('SELECT COUNT(*) AS c FROM decks').get() as { c: number }
  if (count.c === 0) {
    instance.prepare('INSERT INTO decks (name, created_at) VALUES (?, ?)').run('默认牌组', Date.now())
  }
  return instance
}

export function closeDb(): void {
  if (instance) {
    instance.close()
    instance = null
  }
}

export function sqliteFileExists(): boolean {
  return fs.existsSync(DB_FILE)
}

/** 供备份/恢复使用：临时打开一个外部 db 文件 */
export function openExternal(file: string, readonly = true): Database.Database {
  return new Database(file, { readonly })
}
