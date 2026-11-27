// 主进程与渲染进程共享的类型定义

export type Rating = 'again' | 'hard' | 'good' | 'easy'

export type CardState = 'new' | 'learning' | 'review'

export interface Deck {
  id: number
  name: string
  created_at: number
  card_count?: number
  due_count?: number
}

export interface Card {
  id: number
  deck_id: number
  front: string
  back: string
  example: string
  source_pdf_id: number | null
  source_page: number | null
  source_title: string
  tags: string
  due_at: number
  interval_days: number
  ease: number
  reps: number
  lapses: number
  state: CardState
  created_at: number
  updated_at: number
  /* v2：卡型版本化、图片、术语归一、FSRS 状态、软删除 */
  card_type?: string
  type_version?: number
  payload?: string
  media_id?: number | null
  entity_id?: string | null
  stability?: number
  difficulty?: number
  algorithm_version?: string
  last_review_at?: number | null
  deleted_at?: number | null
  suspend?: number
}

export interface PdfDoc {
  id: number
  path: string
  stored_path: string
  title: string
  page_count: number
  file_hash: string
  file_size: number
  mtime: number
  imported_at: number
  token_count: number
  /** ok = 正常；moved = 原文件已移动（但副本可用）；missing = 副本与原文件都找不到 */
  status: 'ok' | 'moved' | 'missing'
}

export interface WordStat {
  token: string
  lemma: string
  count: number
  first_page: number
  is_proper: number
  /** 多信号打分（wordScore.ts）；泛词/单位/噪声为 0 */
  score?: number
  /** 出现在多少页上 */
  page_hits?: number
  /** term / plain / generic / unit / number / noise */
  kind?: string
  examples?: WordExample[]
  card_count?: number
}

/** 手动分出来的「一节」：只记页码范围，正文仍在 pdf_pages 里 */
export interface SectionRow {
  id: number
  pdf_id: number
  name: string
  start_page: number
  end_page: number
  created_at: number
  /** 这一节还在校验箱里等着过审的草稿数 */
  pending_count: number
}

/** 节内重新分词得到的候选词（口径只算这一节的正文） */
export interface SectionWord {
  token: string
  count: number
  first_page: number
  page_hits: number
  score: number
  kind: string
  example?: { page_no: number; sentence: string }
}

export interface ChapterRow {  idx: number
  title: string
  startPage: number
  endPage: number
  /** 首次出现在本章范围内的词条数 */
  tokenCount: number
  /** 本章高频词（前 6 个） */
  topWords: string[]
}

export interface WordExample {
  page_no: number
  sentence: string
}

export interface SchedulerParams {
  initialEase: number
  startInterval: number
  hardFactor: number
  easyBonus: number
  lapseInterval: number
  maxInterval: number
  minEase: number
  maxEase: number
}

export interface HotkeyConfig {
  quickCapture: string
}

export interface LlmConfig {
  enabled: boolean
  /** deepseek / openai / dashscope / moonshot / zhipu / custom */
  provider?: string
  baseUrl: string
  apiKey: string
  model: string
  temperature?: number
  timeoutMs?: number
  /** 内存态：盘上的密文（不落盘到 llm 对象里） */
  _enc?: string
  /** 密文解不开（换过机器/用户） */
  keyBroken?: boolean
}

/** 考一遍：AI 出题的运行参数（都可在设置页改） */
export interface ExamConfig {
  /** 出题前按卡片关键词联网检索参考片段（百度百科 / 维基 / Bing） */
  webSearch: boolean
  /** 生成后再让模型独立审一遍题（更稳，但每次多一次调用） */
  verify: boolean
}

export type ExamSource = 'ai' | 'rule' | 'card'

export interface ExamOption {
  text: string
  correct: boolean
  why?: string
}

export interface ExamRef {
  title: string
  url: string
  snippet: string
  source: string
}

export interface ExamQuestion {
  cardId: number
  question: string
  options: ExamOption[]
  answerIndex: number
  explain: string
  source: ExamSource
  /** 知识点，如「心力衰竭 · 利尿剂」 */
  topic?: string
  difficulty?: string
  /** 出题时实际参考过的网络片段（设置里关掉联网则为空） */
  refs?: ExamRef[]
  /** 是否通过「审题自检」 */
  verified?: boolean
  /** 需要接入 API 才能生成（界面据此提示） */
  needApi?: boolean
  error?: string
}

export interface ExamStats {
  total: number
  /** 由 AI 生成且内容仍是最新的 */
  ai: number
  /** 卡片自带的选择题 */
  card: number
  /** 本地规则兜底 */
  rule: number
  /** 还没有任何题目 */
  missing: number
  /** 卡片内容改过，缓存已过期 */
  stale: number
  /** 可考覆盖：ai + card */
  covered: number
  percent: number
}

export interface ExamBuildProgress {
  done: number
  total: number
  ai: number
  card: number
  rule: number
  failed: number
  skipped: number
  current: string
  stage: 'running' | 'done' | 'cancelled'
}

export interface ExamBuildResult extends ExamBuildProgress {
  error?: string
}

export interface AppConfig {
  /** wallpaper = 用自定义壁纸，此时深浅色由壁纸亮度自动决定，只能二选一 */
  theme: 'system' | 'dark' | 'light' | 'wallpaper'
  /** 壁纸文件名（存在数据目录的 media 下），theme='wallpaper' 时生效 */
  wallpaper?: string
  batchBack: 'empty' | 'example'
  scheduler: SchedulerParams
  hotkeys?: HotkeyConfig
  llm?: LlmConfig
  /** 考一遍 / AI 制题参数 */
  exam?: ExamConfig
  /** 可配置快捷键：动作 → accel（如 reveal: 'Space'） */
  shortcuts?: Record<string, string>
}

export interface LlmStatus {
  configured: boolean
  baseUrl: string
  model: string
  hasKey: boolean
  /** 已存的 Key 原文，只给设置页的「眼睛」用，仅在本机内存里转一圈 */
  apiKey?: string
  enabled: boolean
  provider: string
  keyBroken: boolean
}

export interface AiBudgetState {
  month: string
  monthUsed: number
  monthLimit: number
  perTaskLimit: number
}

export interface TodayStats {
  due: number
  reviewedToday: number
  newToday: number
  totalCards: number
  totalDecks: number
}

export interface ImportProgress {
  stage: 'reading' | 'extracting' | 'tokenizing' | 'saving' | 'images' | 'done'
  page: number
  total: number
  message: string
}

export interface ImportPdfResult {
  pdfId: number
  cached: boolean
  pageCount: number
  tokenCount: number
  autoCards: number
  title: string
  /** 有画面但没有文字的页（图谱页、空白页） — 建议直接制图片卡 */
  imagePages?: number
  /** 结构损坏、读不出文字被跳过的页数 */
  failedPages?: number
  /** pdf / docx / epub / txt …（重排过的文档也走 PDF 阅读器） */
  sourceFormat?: string
}

export interface ApkgImportResult {
  deckName: string
  added: number
  skipped: number
}

/* ---------------- D1 / T1 / D3 / D7 / D6 新增类型 ---------------- */

export interface RiskFlag {
  code: 'numeric_unverified' | 'multi_question' | 'no_source'
  label: string
  detail?: string
}

export interface InboxItem {
  id: number
  raw_text: string
  kind: string
  detected_type: string
  template: string
  fields: Record<string, string>
  media_id: number | null
  status: string
  risk_flags: RiskFlag[]
  risk_score: number
  source_pdf_id: number | null
  source_page: number | null
  source_quote: string
  card_id: number | null
  created_at: number
  updated_at: number
}

export interface Detection {
  template: 'dose' | 'grade' | 'indication' | 'definition' | 'plain'
  detectedType: string
  confidence: 'high' | 'low'
  fields: Record<string, string>
  reason: string
}

export interface SavedMedia {
  id: number
  sha1: string
  path: string
  width: number
  height: number
  bytes: number
}

export interface TreeNode {
  id: number
  parent_id: number | null
  name: string
  kind: string
  path: string
  depth: number
  sort: number
  created_at: number
  card_count?: number
}

export interface SmartFilter {
  tags?: string[]
  sourcePdfId?: number | null
  nodeId?: number | null
  minLapses?: number | null
  minDifficulty?: number | null
  maxDifficulty?: number | null
  createdAfter?: number | null
  state?: string | null
  hasImage?: boolean | null
  keyword?: string | null
  limit?: number
}

export interface SmartDeck {
  id: number
  name: string
  filter: SmartFilter
  created_at: number
  count?: number
}

export interface SnapshotRow {
  id: number
  path: string
  bytes: number
  sha1: string
  kind: string
  note: string
  created_at: number
}

export type ReviewMode = 'new' | 'review' | 'wrong' | 'random' | 'image'

export interface ReviewSessionRow {
  id: number
  mode: string
  scope: string
  queue: number[]
  cursor: number
  answered: number
  started_at: number
  updated_at: number
  finished_at: number | null
}

export interface ReviewStartResult {
  session: ReviewSessionRow
  cards: Card[]
  resumed: boolean
}

export interface CardExplanation {
  cardId: number
  algorithmVersion: string
  state: string
  reps: number
  lapses: number
  intervalDays: number
  dueAt: number
  stability: number
  difficulty: number
  retrievability: number | null
  lastRating: string | null
  lastReviewedAt: number | null
  lastAlgorithmVersion: string | null
  reason: string
}

/** 收藏组：纯用户概念，没有系统内置组 */
export interface FavGroup {
  id: number
  name: string
  note: string
  count: number
  created_at: number
  updated_at: number
}

/** 收藏组里的一条：卡片快照，避免前端再查一次 */
export interface FavItem {
  id: number
  card_id: number
  group_id: number
  created_at: number
  front: string
  back: string
  deck_id: number
  deck_name: string
  state: string
  due_at: number
}

/** 首页「继续」的候选入口，每次进首页随机挑几个 */
export interface JumpItem {
  kind: 'resumeReader' | 'resumeCard' | 'resumeSession' | 'inbox' | 'favorite' | 'randomDeck'
  label: string
  hint: string
  pdfId?: number
  page?: number
  cardId?: number
  deckId?: number
  deckName?: string
}
