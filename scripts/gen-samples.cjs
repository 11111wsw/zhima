// 生成验收用样例 PDF（公版内容 / 自撰文本，不含版权书籍）
// 运行：electron.exe scripts/gen-samples.cjs --no-sandbox --disable-gpu
const { app, BrowserWindow } = require('electron')
const fs = require('fs')
const path = require('path')

const OUT = path.join(__dirname, '..', 'samples')

const EN_PARAS = [
  `The physician kept a small notebook in which every patient was recorded with care. When a merchant arrived complaining of a persistent cough, the physician listened patiently, examined the chest, and wrote down the symptoms without hurry. The patient was told to rest, to drink warm water, and to return in a week so that the physician could compare the evidence gathered at the first visit.`,
  `In the harbour the vessel waited for the tide. A sailor climbed the rigging, counted the cargo, and reported that the supply of grain was smaller than the manifest promised. The merchant frowned, asked the captain to explain the shortage, and demanded that the crew search every hold before the vessel could sail again.`,
  `The experiment began at dawn. The student measured the temperature of the water, recorded the result, and repeated the measurement three times so that the reading would be reliable. When the numbers disagreed, the student did not guess; instead the student examined the instrument, cleaned the glass, and began the experiment again with greater patience.`,
  `Reading a difficult book is not a race. A careful reader pauses at an unfamiliar word, turns the sentence over in the mind, and tries to recover the meaning from the surrounding paragraph. Such a reader may finish fewer pages in an evening, but the knowledge gained is more durable, and the habit of attention becomes a permanent advantage.`,
  `The old library stood at the corner of the square. Its shelves were crowded with volumes that no one had opened for years, and the dust on the covers told the story of neglect. Yet a curious visitor who pulled down a single volume might discover a letter, a map, or a remark in the margin that changed the direction of an entire inquiry.`,
  `A good teacher does not simply deliver information. The teacher watches the faces of the students, notices where the explanation fails, and adjusts the pace accordingly. When a student asks a question that seems obvious, the teacher treats it seriously, because the obvious question often reveals the hidden difficulty of the whole subject.`,
  `The committee met on Tuesday to consider the proposal. Several members argued that the cost was too high, while others insisted that the benefit would justify the expense. After two hours of argument the committee agreed to request further evidence, to postpone the decision, and to invite the engineer to present a detailed estimate at the next meeting.`,
  `Winter arrived early that year. The river froze, the roads became dangerous, and the villagers stored what grain they could before the snow closed the passes. The elder of the village walked from house to house, counted the sacks in each cellar, and wrote the numbers in a ledger so that no family would be forgotten when the shortage came.`,
  `The physician explained that the fever was not itself the disease but a signal. A signal, the physician said, is useful only if we interpret it correctly; the same temperature may accompany a harmless infection or a dangerous one, and the treatment depends on the whole pattern rather than a single number. The students wrote the sentence down, and one of them asked how the pattern could be recognised early.`,
  `Every instrument has an error. A balance that claims to measure a grain may be wrong by a fraction, and a clock that claims precision may drift by a second in a month. The honest experimenter therefore repeats the measurement, compares instruments, and reports the uncertainty instead of pretending that the number is exact.`,
  `The vessel carried letters as well as cargo. A sailor handed the packet to the harbour master, who sorted the letters by destination and set aside those addressed to the physician. The physician read the letters that evening, answered two of them at once, and left the third unanswered because it required a decision that could not be made without further evidence.`,
  `Patience is a form of courage. The student who fails an examination and returns to the same chapter with a clearer method shows more courage than the student who succeeds by accident. The difference between them is not talent but the willingness to examine the failure honestly, to identify the weakness, and to begin the work again.`
]

const ZH_PARAS = [
  `清晨的门诊还没有开门，走廊里已经坐满了人。老医生把听诊器放在桌上，先问病人昨晚睡得如何，再问饭量有没有变化，最后才让他躺下检查。病人说的每一句话，他都记在那本翻旧了的簿子上，因为症状常常藏在闲话里。`,
  `读一本书要有耐心。遇到不认识的词，先不要急着查，把整句话读完，让上下文替你解释一半的意思；等整段读完，再回头核对，那个词就会牢牢记住。这样的读法看着慢，实际上省下了反复遗忘的时间。`,
  `实验室的窗子朝北，光线稳定，适合做长时间的观察。学生把水加热，记录温度，隔一分钟再看一次，三次结果不完全一样。老师没有批评他，只是问：你的仪器准吗？你有没有想过，误差本身也是一条信息？`,
  `这条河在冬天会结冰，冰面厚的时候，村里的孩子会在上面跑。老人每年都在岸边插一根木桩，记住冰的厚度，也记住哪一年雪下得早。他说，记下来的东西不会骗人，凭感觉才容易出事。`,
  `会议开到一半，两种意见仍然对立。一方认为成本太高，另一方认为收益更大；争到最后，大家同意先把数据补齐，请工程师下个月带详细的预算再来。散会时天色已暗，走廊的灯一盏一盏亮起来。`,
  `老师讲课的时候，会看学生的脸。讲到第三遍还有人皱眉，他就换一种说法，把抽象的道理换成一个具体的例子。有学生问了一个看起来很简单的问题，他仍然认真回答，因为简单的问题常常指向最难的地方。`,
  `旧图书馆在广场的拐角，书架上堆着多年没有人翻过的书。灰尘落在书脊上，像一层薄薄的雪。偶尔有人抽出一本，会在扉页上看到一行铅笔字，或者夹着一封没有寄出的信，于是整段被遗忘的往事又活了过来。`,
  `港口的风很大。船员爬上桅杆，清点货物，发现粮食比清单上写的少了两袋。商人皱起眉头，请船长解释，要求把每个货舱都搜一遍，才肯让船再次出海。海面平静，可谁都知道，账目不清比风浪更危险。`
]

function enHtml(pageCount) {
  const pages = []
  for (let i = 0; i < pageCount; i++) {
    const a = EN_PARAS[i % EN_PARAS.length]
    const b = EN_PARAS[(i * 5 + 3) % EN_PARAS.length]
    const c = EN_PARAS[(i * 7 + 5) % EN_PARAS.length]
    pages.push(
      `<section class="page"><h2>Chapter ${i + 1}</h2><p>${a}</p><p>${b}</p><p>${c}</p><div class="num">${i + 1}</div></section>`
    )
  }
  return `<html><head><meta charset="utf-8"><style>
    @page { size: A4; margin: 22mm 20mm; }
    body { font-family: Georgia, "Times New Roman", serif; font-size: 12.5pt; line-height: 1.75; }
    h2 { font-size: 15pt; margin: 0 0 12pt; }
    p { margin: 0 0 10pt; text-align: justify; }
    .page { page-break-after: always; }
    .num { text-align: center; color: #888; font-size: 10pt; }
  </style></head><body>${pages.join('')}</body></html>`
}

function zhHtml(pageCount) {
  const pages = []
  for (let i = 0; i < pageCount; i++) {
    const a = ZH_PARAS[i % ZH_PARAS.length]
    const b = ZH_PARAS[(i * 3 + 2) % ZH_PARAS.length]
    pages.push(
      `<section class="page"><h2>第 ${i + 1} 章</h2><p>${a}</p><p>${b}</p><div class="num">${i + 1}</div></section>`
    )
  }
  return `<html><head><meta charset="utf-8"><style>
    @page { size: A4; margin: 22mm 20mm; }
    body { font-family: "Microsoft YaHei", "SimSun", serif; font-size: 12pt; line-height: 1.9; }
    h2 { font-size: 15pt; margin: 0 0 12pt; }
    p { margin: 0 0 10pt; text-indent: 2em; text-align: justify; }
    .page { page-break-after: always; }
    .num { text-align: center; color: #888; font-size: 10pt; }
  </style></head><body>${pages.join('')}</body></html>`
}

// 扫描件样例：无文字层（纯图形）
function scannedHtml() {
  return `<html><head><meta charset="utf-8"><style>
    body { margin:0; font-family:"Microsoft YaHei"; }
    .sheet { width:100%; height:100vh; background: repeating-linear-gradient(45deg,#d8d8d8,#d8d8d8 6px,#cfcfcf 6px,#cfcfcf 12px); }
  </style></head><body><div class="sheet"></div></body></html>`
}

let sharedWin = null

async function make(name, html) {
  if (!sharedWin) {
    sharedWin = new BrowserWindow({ show: false, width: 1240, height: 1600 })
  }
  const win = sharedWin
  try {
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
    await new Promise((r) => setTimeout(r, 500))
    const buf = await win.webContents.printToPDF({ printBackground: true, pageSize: 'A4' })
    fs.mkdirSync(OUT, { recursive: true })
    fs.writeFileSync(path.join(OUT, name), buf)
    console.log(`generated samples/${name} (${(buf.length / 1024).toFixed(0)} KB)`)
  } catch (e) {
    console.error(`failed ${name}:`, e && e.message)
  }
}

app.whenReady().then(async () => {
  await make('english-book.pdf', enHtml(30))
  await make('chinese-book.pdf', zhHtml(6))
  await make('scanned-no-text.pdf', scannedHtml())
  app.quit()
})
