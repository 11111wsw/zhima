import type {
  AiBudgetState,
  ApkgImportResult,
  AppConfig,
  LlmConfig,
  LlmStatus,
  Card,
  CardExplanation,
  ChapterRow,
  Deck,
  Detection,
  ExamBuildProgress,
  ExamBuildResult,
  ExamQuestion,
  ExamStats,
  FavGroup,
  FavItem,
  ImportPdfResult,
  ImportProgress,
  InboxItem,
  JumpItem,
  PdfDoc,
  Rating,
  ReviewMode,
  ReviewSessionRow,
  ReviewStartResult,
  RiskFlag,
  SavedMedia,
  SchedulerParams,
  SectionRow,
  SectionWord,
  SmartDeck,
  SmartFilter,
  SnapshotRow,
  TodayStats,
  TreeNode,
  WordStat
} from './types'

export interface WordDetail extends WordStat {
  examples: { page_no: number; sentence: string }[]
  card_count: number
}

export interface LlmPreset {
  id: string
  label: string
  baseUrl: string
  model: string
}

export interface AiCardsProgress {
  stage: 'preparing' | 'drafting' | 'saving' | 'done'
  page: number
  total: number
  created: number
  message: string
}

export interface AiCardsResult {
  /** 用户要求的张数 */
  requested: number
  /** 真正写进校验箱的张数 */
  created: number
  /** 差多少张没出（requested - created，最小 0） */
  shortfall: number
  skipped: number
  pages: number
  batches: number
  count: number
  from: number
  to: number
  model: string
  errors: string[]
}

export interface Api {
  decks: {
    list(): Promise<Deck[]>
    create(name: string): Promise<Deck>
    rename(id: number, name: string): Promise<boolean>
    remove(id: number): Promise<boolean>
  }
  cards: {
    list(opts?: { deckId?: number; q?: string; limit?: number }): Promise<Card[]>
    get(id: number): Promise<Card | null>
    create(payload: {
      deckId: number
      front: string
      back?: string
      example?: string
      tags?: string
      sourcePdfId?: number | null
      sourcePage?: number | null
      sourceTitle?: string
      cardType?: string
      payload?: Record<string, unknown>
      mediaId?: number | null
    }): Promise<Card>
    update(id: number, patch: Record<string, unknown>): Promise<boolean>
    remove(id: number): Promise<boolean>
    batchCreate(payload: {
      deckId: number
      backMode: 'empty' | 'example'
      items: {
        front: string
        example?: string
        sourcePdfId?: number | null
        sourcePage?: number | null
        sourceTitle?: string
      }[]
    }): Promise<{ added: number; skipped: number; batchId: string }>
  }
  pdfs: {
    list(): Promise<PdfDoc[]>
    pick(): Promise<
      ({ ok: true } & ImportPdfResult | { ok: false; path: string; code: string; message: string })[]
    >
    import(filePath: string, force?: boolean): Promise<ImportPdfResult>
    remove(id: number): Promise<boolean>
    read(id: number): Promise<Uint8Array>
    reparse(id: number): Promise<ImportPdfResult>
    forPage(pdfId: number, pageNo: number): Promise<string>
    /** 长篇 PDF 的章节切分（按页首标题识别，识别不到就按 40 页等分） */
    chapters(pdfId: number): Promise<ChapterRow[]>
    /** 几乎没有文字的页（图谱页、扫描页），建议直接做成图片卡 */
    thinPages(pdfId: number): Promise<number[]>
    /** 把整页渲成图，直接做成图片卡（图谱页的正确用法） */
    pagesToCards(
      pdfId: number,
      pageNumbers: number[],
      opts: {
        deckId: number
        frontTemplate?: string
        backMode?: 'text' | 'empty' | 'custom'
        backText?: string
        tags?: string
      }
    ): Promise<{ created: number; pages: number; skipped: number; cardIds: number[] }>
    /** 分节弹窗的页面缩略图：主进程按页渲成小 JPEG（data URL），渲染进程不读原始 PDF */
    thumbs(pdfId: number, pages: number[]): Promise<Record<string, string>>
    thumbsRelease(): Promise<void>
    onProgress(cb: (p: ImportProgress) => void): () => void
    pathForFile(file: File): string
    /** 在系统里打开这本书的原文件（docx/epub 也能回到原始文档） */
    openSource(id: number): Promise<boolean>
    locateQuote(pdfId: number, page: number, query: string): Promise<{ ok: boolean; quote?: string; error?: string }>
  }
  words: {
    list(opts: {
      pdfId: number
      limit?: number
      q?: string
      onlyNew?: boolean
      /** 章节范围（按首次出现页过滤） */
      startPage?: number
      endPage?: number
    }): Promise<WordStat[]>
    detail(pdfId: number, token: string): Promise<WordDetail | null>
  }
  /**
   * 手动分节：按缩略图圈「第 X 页到第 Y 页」，在这一节范围内重新分词选词、批量制卡。
   * 自动生成的东西一样走校验箱，不直接进牌组。
   */
  sections: {
    list(pdfId: number): Promise<SectionRow[]>
    create(input: {
      pdfId: number
      name?: string
      startPage: number
      endPage: number
    }): Promise<SectionRow>
    rename(id: number, name: string): Promise<boolean>
    remove(id: number): Promise<boolean>
    /** 只在这一节的正文里统计出的候选词（按分数降序） */
    words(id: number, limit?: number): Promise<SectionWord[]>
    /** 自动选词制卡：术语卡 + 考点句卡，全部进校验箱 */
    autoCards(
      id: number,
      opts?: { words?: number; sentences?: number }
    ): Promise<{ words: number; sentences: number }>
    /** 手动写一张卡，记在这一节名下 */
    createCard(id: number, front: string, back: string, page?: number | null): Promise<number>
  }
  settings: {
    get(): Promise<AppConfig & { dataDir: string }>
    set(patch: Partial<AppConfig>): Promise<AppConfig>
    openDataDir(): Promise<string>
    backup(): Promise<string | null>
    /** 当前数据目录 + 占用大小（反馈：数据目录只能打开不能改） */
    dataDir(): Promise<{ dir: string; configFile: string; bytes: number; files: number }>
    /** 选新目录、把现有数据复制过去、重启后生效 */
    changeDataDir(): Promise<{
      ok: boolean
      dir: string
      copied?: boolean
      canceled?: boolean
      restarting?: boolean
      message?: string
    }>
  }
  wallpaper: {
    /** 选一张图片，存进数据目录并切到「自定义」 */
    pick(): Promise<(AppConfig & { dataDir: string }) | null>
    /** 当前壁纸的 data URL，没有则 null */
    data(): Promise<string | null>
    /** 清除壁纸并退回深色 */
    clear(): Promise<AppConfig & { dataDir: string }>
  }
  apkg: {
    exportDeck(deckId: number): Promise<{ path: string; count: number; media?: number } | null>
    importFile(): Promise<(ApkgImportResult & { decks: string[] }) | null>
  }
  win: {
    minimize(): Promise<void>
    maximize(): Promise<boolean>
    close(): Promise<void>
    isMaximized(): Promise<boolean>
    /** 切换全屏（F11）：小窗尺寸固定，但可以最大化/全屏 */
    fullscreen(): Promise<boolean>
  }
  app: {
  }
  inbox: {
    detect(text: string): Promise<Detection>
    create(payload: {
      raw: string
      template?: string
      fields?: Record<string, string>
      mediaId?: number | null
      kind?: string
      sourceQuote?: string
      sourcePdfId?: number | null
      sourcePage?: number | null
    }): Promise<{ id: number; template: string; fields: Record<string, string>; media_id: number | null; risk_flags: RiskFlag[] }>
    list(opts?: {
      status?: 'pending' | 'triaged' | 'trashed' | 'all'
      limit?: number
      offset?: number
    }): Promise<{ items: InboxItem[]; total: number }>
    counts(): Promise<Record<'pending' | 'triaged' | 'trashed', number>>
    update(id: number, patch: { fields?: Record<string, string>; template?: string }): Promise<boolean>
    trash(ids: number[]): Promise<{ trashed: number }>
    restore(ids: number[]): Promise<{ restored: number }>
    purge(ids: number[]): Promise<{ purged: number }>
    accept(payload: { ids: number[]; deckId: number; nodeId?: number | null }): Promise<{
      created: number
      cardIds: number[]
      batchId: string
    }>
    bulkTag(ids: number[], tags: string): Promise<{ tagged: number }>
    /** AI 校验：给出 keep/fix/drop 建议，不落库 */
    aiReview(
      ids: number[],
      opts?: { limit?: number }
    ): Promise<{
      ok: boolean
      needApi?: boolean
      error?: string
      judged?: number
      pendingLeft: number
      items: {
        id: number
        action: 'keep' | 'fix' | 'drop'
        front: string
        back: string
        reason: string
        origin: { front: string; back: string }
        changed: boolean
      }[]
    }>
    /** AI 校验进度（分批跑时每批完成回调一次） */
    onAiReviewProgress(cb: (p: { done: number; total: number }) => void): () => void
    /** AI 校验：应用建议（fix 改字段、drop 弃掉、其余入库） */
    aiApply(payload: {
      items: {
        id: number
        action: 'keep' | 'fix' | 'drop'
        front: string
        back: string
        reason?: string
        origin?: { front: string; back: string }
        changed?: boolean
      }[]
      deckId: number
    }): Promise<{ ok: boolean; accepted?: number; dropped?: number; reviewed?: number; error?: string }>
    undo(): Promise<{ ok: boolean; restored?: number; type?: string; message?: string }>
  }
  media: {
    saveImage(data: Uint8Array, origin?: string): Promise<SavedMedia>
    dataUrl(id: number): Promise<string | null>
  }
  versions: {
    undoBatch(batchId: string): Promise<{ restored: number; skipped: number }>
    recentBatches(): Promise<{ batch_id: string; at: number; count: number; kind: string }[]>
    deletedCards(): Promise<{ cardId: number; at: number; front: string; back: string }[]>
    recoverCard(cardId: number): Promise<boolean>
  }
  backup: {
    list(): Promise<SnapshotRow[]>
    create(note?: string): Promise<SnapshotRow>
    verify(id: number): Promise<{ ok: boolean; expected: string; actual: string }>
    restore(id: number): Promise<{ ok: boolean; safety?: string }>
  }
  review2: {
    modes(scope?: Record<string, unknown>): Promise<{ new: number; review: number; wrong: number; random: number; image: number; total: number }>
    start(
      mode: ReviewMode,
      scope?: Record<string, unknown>,
      intensity?: 'browse' | 'recall' | 'test',
      surface?: 'learn' | 'review'
    ): Promise<ReviewStartResult>
    answer(
      sessionId: number,
      cardId: number,
      rating: Rating,
      opts?: { elapsedMs?: number; timedOut?: boolean; selectedOption?: string; intensity?: string; surface?: 'learn' | 'review' }
    ): Promise<{
      card: Card
      next: any
      undoDepth: number
    }>
    view(cardId: number): Promise<{ viewCount: number; hint: boolean }>
    undo(sessionId: number): Promise<{ cardId: number; remaining: number } | null>
    finish(sessionId: number): Promise<void>
    explain(cardId: number): Promise<CardExplanation | null>
    preview(cardId: number): Promise<Record<Rating, number> | null>
    session(sessionId: number): Promise<ReviewSessionRow | null>
    resumeLatest(): Promise<ReviewStartResult | null>
  }
  leech: {
    list(): Promise<any[]>
    count(): Promise<number>
    action(cardId: number, input: { action: string; front?: string; parts?: string[] }): Promise<{ ok: boolean; message: string }>
  }
  errors: {
    byCount(limit?: number): Promise<any[]>
    byTime(limit?: number): Promise<any[]>
    queue(limit?: number): Promise<number[]>
    manual(cardId: number): Promise<boolean>
    removeBatch(cardIds: number[]): Promise<{ removed: number }>
    cardDetail(cardId: number): Promise<{ front: string; back: string; cardType: string; errors: number; events: { ts: number; mode: string; rating: string; elapsedMs: number; source: string; recurrence: boolean }[] } | null>
  }
  reader: {
    setLast(pdfId: number, page: number): Promise<boolean>
    last(): Promise<{ pdfId: number; page: number; at: number; title: string } | null>
  }
  cardNav: {
    setLast(cardId: number): Promise<boolean>
    last(): Promise<{ cardId: number; at: number } | null>
  }
  mindmap: {
    keyword(
      keyword: string,
      opts?: { maxNodes?: number; deckId?: number; cardIds?: number[] }
    ): Promise<{
      keyword: string
      nodes: {
        cardId: number
        front: string
        back: string
        distance: number
        score: number
        lapses: number
        relation?: string
        group?: string
      }[]
      scanned: number
      note: string
    }>
    /** AI 重新判断远近与关系（只重排已有节点） */
    rejudge(
      keyword: string,
      nodes: {
        cardId: number
        front: string
        back: string
        distance: number
        score: number
        lapses: number
        relation?: string
        group?: string
      }[]
    ): Promise<{
      ok: boolean
      nodes?: {
        cardId: number
        front: string
        back: string
        distance: number
        score: number
        lapses: number
        relation?: string
        group?: string
      }[]
      count?: number
      error?: string
    }>
  }
  exam: {
    get(cardId: number): Promise<ExamQuestion>
    warm(
      cardIds: number[],
      limit?: number
    ): Promise<{ ready: number; failed: number; needApi: boolean; ai: number; card: number }>
    stats(): Promise<ExamStats>
    buildAll(opts?: { force?: boolean }): Promise<ExamBuildResult>
    cancel(): Promise<{ ok: boolean }>
    /** 全库补全的进度；返回取消订阅函数 */
    onBuildProgress(cb: (p: ExamBuildProgress) => void): () => void
  }
  medpack: {
    pick(): Promise<string | null>
    pickSave(defaultName: string): Promise<string | null>
    export(opts: {
      deckId: number
      name: string
      author: string
      outPath: string
      includeMedia?: boolean
    }): Promise<{ ok: boolean; path: string; cardCount: number; mediaCount: number; skipped: string[] }>
    inspect(file: string): Promise<{
      manifest: { name: string; author: string; card_count: number; created_at: number; schema_version: number }
      cards: number
      chapters: { chapter: string; count: number }[]
      withMedia: number
      withSourceButNoPdf: number
      duplicateInLibrary: number
      entities: number
      internalConflicts: number
      valid: boolean
      problems: string[]
    }>
    import(
      file: string,
      opts: { deckId: number; chapters?: string[]; preview: any }
    ): Promise<{
      ok: boolean
      added: number
      skippedDuplicate: number
      conflicts: { front: string; localId: number }[]
      entitiesMerged: number
      mediaRestored: number
      author: string
      report: string[]
    }>
  }
  print: {
    collect(opts: { deckId?: number; wrongOnly?: boolean; from?: number; to?: number; limit?: number }): Promise<
      {
        id: number
        front: string
        back: string
        example: string
        chapter: string
        lapses: number
        mediaId: number | null
        cardType: string
        payload: string
      }[]
    >
    export(
      cards: any[],
      opts: { title: string; layout: 'cheatsheet' | 'blank' | 'wrong'; colored?: boolean; bindingMm?: number },
      name: string,
      outPath?: string
    ): Promise<{ ok: boolean; path?: string; error?: string; canceled?: boolean }>
  }
  translate: {
    run(
      text: string,
      opts?: { target?: 'zh' | 'en' }
    ): Promise<{
      text: string
      translation: string
      model?: string
      error?: string
      coverage?: number
      lang?: 'en' | 'zh'
      /** translate=翻译文段；explain=解释中文名词 */
      mode?: 'translate' | 'explain'
      /** 结果下方的一行说明（走的哪个通道 / 为什么退回离线） */
      note?: string
    }>
  }
  fav: {
    groups(): Promise<FavGroup[]>
    createGroup(name: string, note?: string): Promise<FavGroup>
    renameGroup(id: number, name: string): Promise<boolean>
    deleteGroup(id: number): Promise<boolean>
    items(groupId: number): Promise<FavItem[]>
    cardGroups(cardId: number): Promise<number[]>
    /** 批量：卡 id → 被收进几个组（0 表示没收藏） */
    cardFavCounts(cardIds: number[]): Promise<Record<number, number>>
    setCardGroups(cardId: number, groupIds: number[]): Promise<number[]>
    removeFromGroup(groupId: number, cardIds: number[]): Promise<number>
  }
  jumps: {
    options(limit?: number): Promise<JumpItem[]>
  }
  provenance: {
    verifyDeck(
      deckId: number,
      opts?: { mode?: 'auto' | 'local'; highRiskOnly?: boolean; sampleRate?: number }
    ): Promise<{ checked: number; skipped: number; byVerdict: Record<string, number> }>
    deckVerdicts(deckId: number): Promise<
      Record<
        number,
        {
          cardId: number
          verdict: 'supported' | 'partial' | 'unsupported' | 'unchecked'
          evidence: { quoted: string; page: number; offset?: [number, number]; verified?: boolean }[]
          reason: string
          method: 'local' | 'ai'
          checkedAt: number
        }
      >
    >
  }
  distractors: {
    generate(cardId: number): Promise<
      | { error: string }
      | {
          cardId: number
          question: string
          options: { text: string; correct: boolean; kind?: string; sourceCardId?: number; why?: string }[]
          answerIndex: number
          explain: string
          kinds: string[]
          librarySourceIds: number[]
          usedSelfTransform: boolean
        }
    >
    save(cardId: number): Promise<{ ok: boolean; id?: number; error?: string }>
  }
  weekly: {
    report(): Promise<{
      ok: boolean
      state: 'ok' | 'idle' | 'insufficient'
      headline: string
      evidence: string
      regressed: { name: string; thisWeek: number; lastWeek: number; cardIds: number[] }[]
      actions: { label: string; hint: string; cardIds?: number[]; target?: 'review' | 'inbox' | 'decks' }[]
      stats: { reviewedThisWeek: number; errorEventsThisWeek: number; activeDays: number; weeksCompared: number }
    }>
  }
  rootcause: {
    cluster(minCards?: number): Promise<{
      ok: boolean
      message: string
      scanned: number
      causes: {
        kind: 'entity_field' | 'field_systemic' | 'entity_whole'
        sig: string
        title: string
        detail: string
        card_ids: number[]
        error_count: number
        suggestion: string
        sharedCardIds: number[]
      }[]
    }>
    reject(sig: string, rejected: boolean): Promise<boolean>
  }
  goal: {
    get(): Promise<{ mode: 'due' | 'fixed' | 'exam'; fixed: number; examDate: number | null; examName: string; muteUntil: number | null }>
    set(patch: Record<string, unknown>): Promise<any>
    /**
     * 今日应学（新卡）与今日复习（到期旧卡）两套独立进度，
     * 都只在「考一遍」答对后才计入。
     */
    snapshot(): Promise<{
      mode: 'fixed'
      learnTarget: number
      learnDone: number
      reviewTarget: number
      reviewDone: number
      newPool: number
      fixed: number
      target: number
      done: number
      dueNow: number
      remaining: number
      muted: boolean
      message: string
    }>
    learnQueue(): Promise<number[]>
    reviewQueue(): Promise<number[]>
  }
  hotkeys: {
    get(): Promise<{ quickCapture: string }>
    update(accel: string): Promise<{ ok: boolean; hotkey: string; message?: string }>
  }
  quick: {
    hide(): Promise<void>
    show(): Promise<void>
    onFocus(cb: () => void): () => void
  }
  /** 运行日志（反馈：看不到出错原因） */
  logs: {
    open(): Promise<string>
    tail(lines?: number): Promise<string>
  }
  /** 模型接口：设置页配置 + 连通性测试 */
  llm: {
    status(): Promise<LlmStatus>
    presets(): Promise<LlmPreset[]>
    test(): Promise<{ ok: boolean; latencyMs: number; model?: string; baseUrl?: string; sample?: string; error?: string }>
  }
  /** AI 制卡：严格按页范围与张数，返回真实入库数 */
  ai: {
    cards(input: { pdfId: number; from?: number; to?: number; count?: number; pages?: number[] }): Promise<AiCardsResult>
    onProgress(cb: (p: AiCardsProgress) => void): () => void
  }
}
