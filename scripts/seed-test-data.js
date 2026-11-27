/**
 * 压测/验收造数据脚本
 *
 * 用法（二选一）：
 *   A. 应用里按 Ctrl+Shift+I 打开 DevTools → Console → 粘贴本文件全部内容 → 回车
 *   B. node scripts/eval-file.mjs scripts/seed-test-data.js   （应用需带 --remote-debugging-port=9222 启动）
 *
 * 想改数量：粘贴前把下面 COUNTS 里的数字改掉。
 */
(async () => {
  const COUNTS = {
    inbox: 300, // 收件箱草稿数（T1a 用）
    cards: 8000, // 卡片总数（D3 的 8000 张筛选测试用）
    wrongCards: 60, // 其中带遗忘次数（只练错题模式用）
    assignToNode: 500, // 挂到「内科学>循环系统>心力衰竭>利尿剂」的卡数
    batchSize: 500 // 每次 batchCreate 的批量（太大容易顶到 IPC）
  }

  const api = window.api
  const t0 = performance.now()
  const log = (...args) => console.log('%c[seed]', 'color:#7FB3F0', ...args)
  const deckId = (await api.decks.list())[0].id

  /* ---------- 1. 目录树 ---------- */
  let nodes = await api.tree.list()
  const findNode = (name) => nodes.find((n) => n.name === name)
  let subject = findNode('内科学')
  if (!subject) subject = await api.tree.create({ name: '内科学', kind: 'subject' })
  let system = findNode('循环系统')
  if (!system) system = await api.tree.create({ parentId: subject.id, name: '循环系统', kind: 'system' })
  let chapter = findNode('心力衰竭')
  if (!chapter) chapter = await api.tree.create({ parentId: system.id, name: '心力衰竭', kind: 'chapter' })
  let point = findNode('利尿剂')
  if (!point) point = await api.tree.create({ parentId: chapter.id, name: '利尿剂', kind: 'point' })
  log('目录树就绪', `${subject.name}/${system.name}/${chapter.name}/${point.name}`)

  /* ---------- 2. 收件箱草稿 ---------- */
  const SAMPLES = [
    '呋塞米 20mg 静推，每日一次',
    '氢氯噻嗪 25mg 口服 qd',
    '螺内酯 20mg 口服 bid',
    '美托洛尔 12.5mg 口服 bid，逐步加量',
    '心力衰竭是指心脏泵血功能受损导致组织灌注不足的临床综合征',
    '心房颤动是指心房电活动完全无序的快速性心律失常',
    '急性心梗 Killip 分级：Ⅰ级无心衰，Ⅱ级有湿啰音，Ⅲ级肺水肿，Ⅳ级心源性休克',
    '慢性心衰 NYHA 分级：Ⅰ级日常活动不受限，Ⅱ级轻度受限，Ⅲ级明显受限，Ⅳ级静息即有症状',
    '阿司匹林禁用于活动性消化道出血及阿司匹林哮喘',
    'ACEI 禁用于妊娠、双侧肾动脉狭窄及高钾血症',
    '慢性心衰首选 ACEI 还是 ARB？两者能否联用？',
    '洋地黄中毒最常见的心律失常是什么？室性早搏二联律？还是房室传导阻滞？',
    '今天查房时主任提到要注意补液速度',
    '利尿剂抵抗时可以考虑静脉持续泵入呋塞米'
  ]
  const created = []
  const tInbox = performance.now()
  for (let i = 0; i < COUNTS.inbox; i += 1) {
    const raw = SAMPLES[i % SAMPLES.length] + (i >= SAMPLES.length ? `（第 ${i + 1} 条重复样本）` : '')
    const r = await api.inbox.create({ raw })
    created.push(r.id)
    if (created.length % 100 === 0) log(`收件箱 ${created.length}/${COUNTS.inbox}`)
  }
  const inboxMs = Math.round(performance.now() - tInbox)
  log(`收件箱造好 ${created.length} 条，用时 ${inboxMs}ms`)

  /* ---------- 3. 卡片 ---------- */
  const tCards = performance.now()
  let added = 0
  const allIds = []
  for (let i = 0; i < COUNTS.cards; i += COUNTS.batchSize) {
    const n = Math.min(COUNTS.batchSize, COUNTS.cards - i)
    const items = []
    for (let k = 0; k < n; k += 1) {
      const idx = i + k
      items.push({
        front: `压测卡片 #${idx + 1}：${['呋塞米', '螺内酯', '美托洛尔', '依那普利', '地高辛'][idx % 5]} 的作用机制？`,
        example: '来自压测数据的示例句子',
        sourceTitle: '压测样例'
      })
    }
    const r = await api.cards.batchCreate({ deckId, backMode: 'empty', items })
    added += r.added
    if (added % 2000 === 0) log(`卡片 ${added}/${COUNTS.cards}`)
  }
  const cardsMs = Math.round(performance.now() - tCards)
  log(`卡片造好 ${added} 张，用时 ${cardsMs}ms`)

  /* ---------- 4. 给一部分卡挂节点 / 制造错题 ---------- */
  const recent = await api.cards.list({ limit: COUNTS.cards })
  const ids = recent.map((c) => c.id)
  const assignIds = ids.slice(0, COUNTS.assignToNode)
  if (assignIds.length) await api.tree.assign(assignIds, point.id)
  log(`挂到「${point.name}」${assignIds.length} 张`)

  const wrongIds = ids.slice(COUNTS.assignToNode, COUNTS.assignToNode + COUNTS.wrongCards)
  for (const id of wrongIds) {
    await api.review2.answer(-1, id, 'again')
  }
  log(`制造错题 ${wrongIds.length} 张（lapses ≥ 1）`)

  /* ---------- 5. 智能牌组 ---------- */
  const existing = await api.smart.list()
  const ensureSmart = async (name, filter) => {
    if (existing.some((d) => d.name === name)) return
    await api.smart.create(name, filter)
  }
  await ensureSmart('错 3 次以上的心血管卡', { minLapses: 3 })
  await ensureSmart('本节点的卡', { nodeId: chapter.id })
  await ensureSmart('含图卡', { hasImage: true })
  log('智能牌组就绪', (await api.smart.list()).map((d) => `${d.name}(${d.count})`).join('、'))

  /* ---------- 6. 目录筛选性能 ---------- */
  const t1 = performance.now()
  const underChapter = await api.smart.run({ nodeId: chapter.id })
  const filterMs = Math.round(performance.now() - t1)
  const t2 = performance.now()
  const allList = await api.cards.list({ limit: 2000 })
  const listMs = Math.round(performance.now() - t2)

  const summary = {
    收件箱待处理: (await api.inbox.counts()).pending,
    卡片总数: (await api.review2.modes()).total,
    节点筛选命中: underChapter.length,
    '节点筛选耗时(ms)': filterMs,
    '列表查询耗时(ms)': listMs,
    造数据总耗时ms: Math.round(performance.now() - t0)
  }
  console.log('%c[seed] 完成', 'color:#4caf50;font-weight:bold', summary)
  console.table(summary)
  return summary
})()
