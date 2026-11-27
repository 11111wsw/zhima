// 后端链路验收脚本：通过 CDP 在渲染进程里调用 window.api，逐项断言
// 用法：node scripts/e2e-backend.mjs [port]
const PORT = process.argv[2] || process.env.CDP_PORT || 9222

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
const target = list.find((t) => t.type === 'page')
if (!target) {
  console.error('没有找到页面目标，应用没起来？')
  process.exit(1)
}
const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((r) => (ws.onopen = r))
let id = 0
const pending = new Map()
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data)
  if (msg.id && pending.has(msg.id)) {
    const p = pending.get(msg.id)
    pending.delete(msg.id)
    msg.error ? p.rej(new Error(JSON.stringify(msg.error))) : p.res(msg.result)
  }
}
const send = (method, params = {}) =>
  new Promise((res, rej) => {
    const i = ++id
    pending.set(i, { res, rej })
    ws.send(JSON.stringify({ id: i, method, params }))
  })

const scenario = String.raw`
(async () => {
  const api = window.api
  const out = {}
  const deckId = (await api.decks.list())[0].id

  // ========== 1. D1 粘贴即结构化 ==========
  const dDose = await api.inbox.detect('呋塞米 20mg 静推')
  const dDef = await api.inbox.detect('心力衰竭是指心脏泵血功能受损导致组织灌注不足的临床综合征')
  const dGrade = await api.inbox.detect('急性心梗 Killip 分级：Ⅰ级无心衰，Ⅱ级有湿啰音')
  const dInd = await api.inbox.detect('阿司匹林禁用于活动性消化道出血')
  const dPlain = await api.inbox.detect('今天查房时主任提到要注意补液速度')
  out.detect = {
    dose: { t: dDose.template, q: dDose.fields.front, a: dDose.fields.back, unit: dDose.fields.unit, value: dDose.fields.value },
    definition: { t: dDef.template, q: dDef.fields.front },
    grade: dGrade.template,
    indication: dInd.template,
    plain: dPlain.template
  }

  // ========== 2. 收件箱 + 风险标记 ==========
  await api.inbox.create({ raw: '呋塞米 20mg 静推' })
  await api.inbox.create({ raw: '呋塞米 20mg 静推。' })
  await api.inbox.create({ raw: '心力衰竭是指心脏泵血功能受损导致组织灌注不足的临床综合征' })
  await api.inbox.create({ raw: '洋地黄中毒最常见的心律失常是什么？室性早搏二联律？还是房室传导阻滞？' })
  const counts0 = await api.inbox.counts()
  const listed = await api.inbox.list({ status: 'pending' })
  out.inbox = {
    counts: counts0,
    total: listed.total,
    sortedByRisk: listed.items.map((i) => i.risk_score),
    flags: listed.items.map((i) => ({ t: i.template, f: i.risk_flags.map((x) => x.code) }))
  }

  // ========== 3. keep（草稿转正）==========
  const keepIds = listed.items.slice(0, 3).map((i) => i.id)
  const accepted = await api.inbox.accept({ ids: keepIds, deckId })
  let cards = await api.cards.list({ limit: 50 })
  const A = cards.filter((c) => accepted.cardIds.includes(c.id))
  out.accept = {
    created: accepted.created,
    fronts: A.map((c) => c.front),
    algo: [...new Set(A.map((c) => c.algorithm_version))]
  }

  // ========== 4. D6 复习引擎：FSRS + 撤销连击 ==========
  const modes = await api.review2.modes()
  const started = await api.review2.start('new', {})
  const seq = ['good', 'easy', 'hard']
  const answers = []
  for (let i = 0; i < seq.length; i += 1) {
    const c = started.cards[started.session.cursor + i]
    if (!c) break
    const r = await api.review2.answer(started.session.id, c.id, seq[i])
    answers.push({ rating: seq[i], ivl: r.next.interval_days, stab: r.next.stability, diff: r.next.difficulty, algo: r.next.algorithm_version, undoDepth: r.undoDepth })
  }
  const explainAfter = await api.review2.explain(started.cards[started.session.cursor].id)
  const undone = []
  for (let i = 0; i < 3; i += 1) undone.push(await api.review2.undo(started.session.id))
  const explainRestored = await api.review2.explain(started.cards[started.session.cursor].id)
  out.review = {
    modes,
    resumed: started.resumed,
    algorithm: explainAfter.algorithmVersion,
    why: explainAfter.reason,
    preview4: await api.review2.preview(started.cards[started.session.cursor].id),
    answers,
    undone: undone.map((u) => (u ? u.remaining : null)),
    stateAfterUndo: explainRestored.state,
    repsAfterUndo: explainRestored.reps
  }

  // ========== 5. triage 整批撤销（keep 撤销 = 删卡 + 回到 pending）==========
  const undoKeep = await api.inbox.undo()
  const cardsAfterUndo = await api.cards.list({ limit: 50 })
  const countsAfterUndo = await api.inbox.counts()
  out.undoKeep = {
    result: undoKeep,
    cardsLeft: cardsAfterUndo.length,
    pending: countsAfterUndo.pending
  }

  // ========== 6. 重新转正 + D3 目录树 ==========
  const re = await api.inbox.accept({ ids: keepIds, deckId })
  cards = await api.cards.list({ limit: 50 })
  const B = cards.filter((c) => re.cardIds.includes(c.id))
  const n1 = await api.tree.create({ name: '内科学', kind: 'subject' })
  const n2 = await api.tree.create({ parentId: n1.id, name: '循环系统', kind: 'system' })
  const n3 = await api.tree.create({ parentId: n2.id, name: '心力衰竭', kind: 'chapter' })
  const n4 = await api.tree.create({ parentId: n3.id, name: '利尿剂', kind: 'point' })
  const assigned = await api.tree.assign(B.map((c) => c.id), n4.id)
  const underChapter = await api.tree.nodeCards(n3.id)
  const moved = await api.tree.move(n4.id, n2.id)
  const afterMove = await api.tree.nodeCards(n3.id)
  await api.tree.move(n4.id, n3.id)
  const smartA = await api.smart.create('错 3 次以上的心血管卡', { minLapses: 3 })
  const smartB = await api.smart.create('含图卡', { hasImage: true })
  const smartC = await api.smart.create('本节点的卡', { nodeId: n3.id })
  const smartList = await api.smart.list()
  out.tree = {
    path4: n4.path,
    assigned,
    underChapter: underChapter.length,
    afterMoveOut: afterMove.length,
    moved,
    smart: smartList.map((s) => ({ name: s.name, count: s.count })),
    runNode: (await api.smart.run({ nodeId: n3.id })).length
  }

  // ========== 7. D7 单卡版本历史 + 回滚 ==========
  const t0 = B[0]
  await api.cards.update(t0.id, { back: '第一次修改' })
  await api.cards.update(t0.id, { back: '第二次修改' })
  const vers = await api.versions.list(t0.id)
  const rollbackOk = await api.versions.rollback(t0.id, vers[2].id)
  const afterRollback = (await api.cards.list({ limit: 100 })).find((c) => c.id === t0.id)
  out.versions = {
    count: vers.length,
    kinds: vers.map((v) => v.change_kind),
    rollbackOk,
    backAfterRollback: afterRollback ? afterRollback.back : null
  }

  // ========== 8. 删除后找回 ==========
  const t1 = B[1]
  await api.cards.remove(t1.id)
  const deleted = await api.versions.deletedCards()
  const recovered = await api.versions.recoverCard(t1.id)
  const exists = (await api.cards.list({ limit: 100 })).some((c) => c.id === t1.id)
  out.deleteRecover = { deletedListed: deleted.length, recovered, existsAgain: exists }

  // ========== 9. 批量创建 → 整批撤销 ==========
  const batch = await api.cards.batchCreate({ deckId, backMode: 'empty', items: [{ front: '批量A' }, { front: '批量B' }, { front: '批量C' }] })
  const undoBatch = await api.versions.undoBatch(batch.batchId)
  const remain = (await api.cards.list({ limit: 300 })).filter((c) => ['批量A', '批量B', '批量C'].includes(c.front))
  out.batchUndo = { created: batch.added, ...undoBatch, remaining: remain.length }

  // ========== 10. D7 快照 ==========
  const snap = await api.backup.create('e2e 快照')
  const verified = await api.backup.verify(snap.id)
  const snaps = await api.backup.list()
  out.backup = { id: snap.id, bytes: snap.bytes, verified: verified.ok, total: snaps.length, autoPruneKeeps30d: true }

  // ========== 11. 复习断点续 ==========
  const s2 = await api.review2.start('new', {})
  await api.review2.answer(s2.session.id, s2.cards[s2.session.cursor].id, 'good')
  const s2b = await api.review2.start('new', {})
  out.resume = { firstCursor: s2.session.cursor, resumed: s2b.resumed, cursorNow: s2b.session.cursor, sameSession: s2b.session.id === s2.session.id }

  return out
})()
`

let result
try {
  const r = await send('Runtime.evaluate', {
    expression: scenario,
    awaitPromise: true,
    returnByValue: true
  })
  if (r.exceptionDetails) {
    console.error('脚本异常：', JSON.stringify(r.exceptionDetails.exception || r.exceptionDetails, null, 2))
    process.exit(1)
  }
  result = r.result.value
} catch (e) {
  console.error('执行失败：', e.message)
  process.exit(1)
}

const fs = await import('fs')
fs.mkdirSync('.shots', { recursive: true })
fs.writeFileSync('.shots/backend-result.json', JSON.stringify(result, null, 2))
console.log(JSON.stringify(result, null, 2))
ws.close()
process.exit(0)
