import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { Api } from '../shared/api'

const api: Api = {
  decks: {
    list: () => ipcRenderer.invoke('decks:list'),
    create: (name) => ipcRenderer.invoke('decks:create', name),
    rename: (id, name) => ipcRenderer.invoke('decks:rename', id, name),
    remove: (id) => ipcRenderer.invoke('decks:delete', id)
  },
  cards: {
    list: (opts) => ipcRenderer.invoke('cards:list', opts),
    get: (id) => ipcRenderer.invoke('cards:get', id),
    create: (payload) => ipcRenderer.invoke('cards:create', payload),
    update: (id, patch) => ipcRenderer.invoke('cards:update', id, patch),
    remove: (id) => ipcRenderer.invoke('cards:delete', id),
    batchCreate: (payload) => ipcRenderer.invoke('cards:batchCreate', payload)
  },
  pdfs: {
    list: () => ipcRenderer.invoke('pdfs:list'),
    pick: () => ipcRenderer.invoke('pdfs:pick'),
    import: (filePath, force) => ipcRenderer.invoke('pdfs:import', filePath, force),
    remove: (id) => ipcRenderer.invoke('pdfs:remove', id),
    read: (id) => ipcRenderer.invoke('pdfs:read', id),
    reparse: (id) => ipcRenderer.invoke('pdfs:reparse', id),
    forPage: (pdfId, pageNo) => ipcRenderer.invoke('words:forPage', pdfId, pageNo),
    chapters: (pdfId) => ipcRenderer.invoke('pdfs:chapters', pdfId),
    thinPages: (pdfId) => ipcRenderer.invoke('pdfs:thinPages', pdfId),
    pagesToCards: (pdfId, pageNumbers, opts) =>
      ipcRenderer.invoke('pdfs:pagesToCards', pdfId, pageNumbers, opts),
    thumbs: (pdfId, pages) => ipcRenderer.invoke('pdfs:thumbs', pdfId, pages),
    thumbsRelease: () => ipcRenderer.invoke('pdfs:thumbsRelease'),
    onProgress: (cb) => {
      const listener = (_e: unknown, p: any) => cb(p)
      ipcRenderer.on('pdfs:progress', listener)
      return () => ipcRenderer.removeListener('pdfs:progress', listener)
    },
    pathForFile: (file: File) => webUtils.getPathForFile(file),
    openSource: (id) => ipcRenderer.invoke('pdfs:openSource', id),
    locateQuote: (pdfId, page, query) => ipcRenderer.invoke('pdfs:locateQuote', pdfId, page, query)
  },
  words: {
    list: (opts) => ipcRenderer.invoke('words:list', opts),
    detail: (pdfId, token) => ipcRenderer.invoke('words:detail', pdfId, token)
  },
  sections: {
    list: (pdfId) => ipcRenderer.invoke('sections:list', pdfId),
    create: (input) => ipcRenderer.invoke('sections:create', input),
    rename: (id, name) => ipcRenderer.invoke('sections:rename', id, name),
    remove: (id) => ipcRenderer.invoke('sections:remove', id),
    words: (id, limit) => ipcRenderer.invoke('sections:words', id, limit),
    autoCards: (id, opts) => ipcRenderer.invoke('sections:autoCards', id, opts),
    createCard: (id, front, back, page) =>
      ipcRenderer.invoke('sections:createCard', id, front, back, page)
  },
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    set: (patch) => ipcRenderer.invoke('settings:set', patch),
    openDataDir: () => ipcRenderer.invoke('settings:openDataDir'),
    backup: () => ipcRenderer.invoke('settings:backup'),
    dataDir: () => ipcRenderer.invoke('settings:dataDir'),
    changeDataDir: () => ipcRenderer.invoke('settings:changeDataDir')
  },
  wallpaper: {
    pick: () => ipcRenderer.invoke('wallpaper:pick'),
    data: () => ipcRenderer.invoke('wallpaper:data'),
    clear: () => ipcRenderer.invoke('wallpaper:clear')
  },
  apkg: {
    exportDeck: (deckId) => ipcRenderer.invoke('apkg:export', deckId),
    importFile: () => ipcRenderer.invoke('apkg:import'),
  },
  win: {
    minimize: () => ipcRenderer.invoke('win:minimize'),
    maximize: () => ipcRenderer.invoke('win:maximize'),
    close: () => ipcRenderer.invoke('win:close'),
    isMaximized: () => ipcRenderer.invoke('win:isMaximized'),
    fullscreen: () => ipcRenderer.invoke('win:fullscreen')
  },
  app: {
  },
  inbox: {
    detect: (text) => ipcRenderer.invoke('inbox:detect', text),
    create: (payload) => ipcRenderer.invoke('inbox:create', payload),
    list: (opts) => ipcRenderer.invoke('inbox:list', opts),
    counts: () => ipcRenderer.invoke('inbox:counts'),
    update: (id, patch) => ipcRenderer.invoke('inbox:update', id, patch),
    trash: (ids) => ipcRenderer.invoke('inbox:trash', ids),
    restore: (ids) => ipcRenderer.invoke('inbox:restore', ids),
    purge: (ids) => ipcRenderer.invoke('inbox:purge', ids),
    accept: (payload) => ipcRenderer.invoke('inbox:accept', payload),
    bulkTag: (ids, tags) => ipcRenderer.invoke('inbox:bulkTag', ids, tags),
    aiReview: (ids, opts) => ipcRenderer.invoke('inbox:aiReview', ids, opts),
    onAiReviewProgress: (cb) => {
      const fn = (_e: unknown, p: { done: number; total: number }) => cb(p)
      ipcRenderer.on('inbox:aiReviewProgress', fn)
      return () => ipcRenderer.removeListener('inbox:aiReviewProgress', fn)
    },
    aiApply: (payload) => ipcRenderer.invoke('inbox:aiApply', payload),
    undo: () => ipcRenderer.invoke('triage:undo')
  },
  media: {
    saveImage: (data, origin) => ipcRenderer.invoke('media:saveImage', data, origin),
    dataUrl: (id) => ipcRenderer.invoke('media:dataUrl', id)
  },
  versions: {
    undoBatch: (batchId) => ipcRenderer.invoke('versions:undoBatch', batchId),
    recentBatches: () => ipcRenderer.invoke('versions:recentBatches'),
    deletedCards: () => ipcRenderer.invoke('versions:deletedCards'),
    recoverCard: (cardId) => ipcRenderer.invoke('versions:recoverCard', cardId)
  },
  backup: {
    list: () => ipcRenderer.invoke('backup:list'),
    create: (note) => ipcRenderer.invoke('backup:create', note),
    verify: (id) => ipcRenderer.invoke('backup:verify', id),
    restore: (id) => ipcRenderer.invoke('backup:restore', id),
  },
  review2: {
    modes: (scope) => ipcRenderer.invoke('review2:modes', scope),
    start: (mode, scope, intensity, surface) =>
      ipcRenderer.invoke('review2:start', mode, scope, intensity, surface),
    answer: (sessionId, cardId, rating, opts) =>
      ipcRenderer.invoke('review2:answer', sessionId, cardId, rating, opts),
    view: (cardId) => ipcRenderer.invoke('review2:view', cardId),
    undo: (sessionId) => ipcRenderer.invoke('review2:undo', sessionId),
    finish: (sessionId) => ipcRenderer.invoke('review2:finish', sessionId),
    explain: (cardId) => ipcRenderer.invoke('review2:explain', cardId),
    preview: (cardId) => ipcRenderer.invoke('review2:preview', cardId),
    session: (sessionId) => ipcRenderer.invoke('review2:session', sessionId),
    resumeLatest: () => ipcRenderer.invoke('review2:resumeLatest'),
  },
  leech: {
    list: () => ipcRenderer.invoke('leech:list'),
    count: () => ipcRenderer.invoke('leech:count'),
    action: (cardId, input) => ipcRenderer.invoke('leech:action', cardId, input)
  },
  errors: {
    byCount: (limit) => ipcRenderer.invoke('errors:count', limit),
    byTime: (limit) => ipcRenderer.invoke('errors:time', limit),
    queue: (limit) => ipcRenderer.invoke('errors:queue', limit),
    manual: (cardId) => ipcRenderer.invoke('errors:manual', cardId),
    removeBatch: (cardIds) => ipcRenderer.invoke('errors:removeBatch', cardIds),
    cardDetail: (cardId) => ipcRenderer.invoke('errors:cardDetail', cardId)
  },
  reader: {
    setLast: (pdfId, page) => ipcRenderer.invoke('reader:setLast', pdfId, page),
    last: () => ipcRenderer.invoke('reader:last')
  },
  cardNav: {
    setLast: (cardId) => ipcRenderer.invoke('card:setLast', cardId),
    last: () => ipcRenderer.invoke('card:last')
  },
  mindmap: {
    keyword: (keyword, opts) => ipcRenderer.invoke('mindmap:keyword', keyword, opts),
    rejudge: (keyword, nodes) => ipcRenderer.invoke('mindmap:rejudge', keyword, nodes)
  },
  exam: {
    get: (cardId) => ipcRenderer.invoke('exam:get', cardId),
    warm: (cardIds, limit) => ipcRenderer.invoke('exam:warm', cardIds, limit),
    stats: () => ipcRenderer.invoke('exam:stats'),
    buildAll: (opts) => ipcRenderer.invoke('exam:buildAll', opts),
    cancel: () => ipcRenderer.invoke('exam:cancel'),
    onBuildProgress: (cb) => {
      const fn = (_e: unknown, p: Parameters<typeof cb>[0]) => cb(p)
      ipcRenderer.on('exam:buildProgress', fn)
      return () => ipcRenderer.removeListener('exam:buildProgress', fn)
    }
  },
  medpack: {
    pick: () => ipcRenderer.invoke('medpack:pick'),
    pickSave: (defaultName) => ipcRenderer.invoke('medpack:pickSave', defaultName),
    export: (opts) => ipcRenderer.invoke('medpack:export', opts),
    inspect: (file) => ipcRenderer.invoke('medpack:inspect', file),
    import: (file, opts) => ipcRenderer.invoke('medpack:import', file, opts),
  },
  print: {
    collect: (opts) => ipcRenderer.invoke('print:collect', opts),
    export: (cards, opts, name, outPath) => ipcRenderer.invoke('print:export', cards, opts, name, outPath),
  },
  translate: {
    run: (text, opts) => ipcRenderer.invoke('translate:run', text, opts)
  },
  fav: {
    groups: () => ipcRenderer.invoke('fav:groups'),
    createGroup: (name, note) => ipcRenderer.invoke('fav:createGroup', name, note),
    renameGroup: (id, name) => ipcRenderer.invoke('fav:renameGroup', id, name),
    deleteGroup: (id) => ipcRenderer.invoke('fav:deleteGroup', id),
    items: (groupId) => ipcRenderer.invoke('fav:items', groupId),
    cardGroups: (cardId) => ipcRenderer.invoke('fav:cardGroups', cardId),
    cardFavCounts: (cardIds) => ipcRenderer.invoke('fav:cardFavCounts', cardIds),
    setCardGroups: (cardId, groupIds) => ipcRenderer.invoke('fav:setCardGroups', cardId, groupIds),
    removeFromGroup: (groupId, cardIds) => ipcRenderer.invoke('fav:removeFromGroup', groupId, cardIds),
  },
  jumps: {
    options: (limit) => ipcRenderer.invoke('jumps:options', limit)
  },
  provenance: {
    verifyDeck: (deckId, opts) => ipcRenderer.invoke('provenance:verifyDeck', deckId, opts),
    deckVerdicts: (deckId) => ipcRenderer.invoke('provenance:deckVerdicts', deckId),
  },
  distractors: {
    generate: (cardId) => ipcRenderer.invoke('distractors:generate', cardId),
    save: (cardId) => ipcRenderer.invoke('distractors:save', cardId)
  },
  weekly: {
    report: () => ipcRenderer.invoke('weekly:report')
  },
  rootcause: {
    cluster: (minCards) => ipcRenderer.invoke('rootcause:cluster', minCards),
    reject: (sig, rejected) => ipcRenderer.invoke('rootcause:reject', sig, rejected),
  },
  goal: {
    get: () => ipcRenderer.invoke('goal:get'),
    set: (patch) => ipcRenderer.invoke('goal:set', patch),
    snapshot: () => ipcRenderer.invoke('goal:snapshot'),
    learnQueue: () => ipcRenderer.invoke('goal:learnQueue'),
    reviewQueue: () => ipcRenderer.invoke('goal:reviewQueue')
  },
  hotkeys: {
    get: () => ipcRenderer.invoke('hotkeys:get'),
    update: (accel) => ipcRenderer.invoke('hotkeys:update', accel)
  },
  quick: {
    hide: () => ipcRenderer.invoke('quick:hide'),
    show: () => ipcRenderer.invoke('quick:show'),
    onFocus: (cb) => {
      const listener = () => cb()
      ipcRenderer.on('quick:focus', listener)
      return () => ipcRenderer.removeListener('quick:focus', listener)
    }
  },
  logs: {
    open: () => ipcRenderer.invoke('logs:open'),
    tail: (lines) => ipcRenderer.invoke('logs:tail', lines)
  },
  llm: {
    status: () => ipcRenderer.invoke('llm:status'),
    presets: () => ipcRenderer.invoke('llm:presets'),
    test: () => ipcRenderer.invoke('llm:test')
  },
  ai: {
    cards: (input) => ipcRenderer.invoke('ai:cards', input),
    onProgress: (cb) => {
      const listener = (_e: unknown, p: any) => cb(p)
      ipcRenderer.on('ai:cardsProgress', listener)
      return () => ipcRenderer.removeListener('ai:cardsProgress', listener)
    }
  }
}

contextBridge.exposeInMainWorld('api', api)
