import { useEffect, useState } from 'react'
import { FileDown, Loader2 } from 'lucide-react'
import { Btn, Modal } from './ui'
import { splitFormula } from './Formula'

interface Props {
  deckId?: number
  deckName: string
  onClose: () => void
  toast: (text: string, type?: 'info' | 'error') => void
}

type Layout = 'cheatsheet' | 'blank' | 'wrong'

const escapeHtml = (s: string) =>
  String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/**
 * 打印与 PDF 复习册。
 * 渲染层负责把公式（KaTeX → 矢量字形）和图片（内嵌 data URL）变成 HTML，
 * 主进程负责分页拼装与 printToPDF。
 */
export default function PrintSheetDialog({ deckId, deckName, onClose, toast }: Props) {
  const api = window.api
  const [layout, setLayout] = useState<Layout>('cheatsheet')
  const [wrongOnly, setWrongOnly] = useState(false)
  const [colored, setColored] = useState(false)
  const [binding, setBinding] = useState(12)
  const [busy, setBusy] = useState(false)
  const [stat, setStat] = useState<{ count: number; pages: number; byChapter: { chapter: string; count: number }[] } | null>(null)

  useEffect(() => {
    let alive = true
    api.print.collect({ deckId, wrongOnly }).then((cards: any[]) => {
      if (!alive) return
      const perPage = layout === 'cheatsheet' ? 30 : layout === 'blank' ? 16 : 24
      const groups = new Map<string, number>()
      for (const c of cards) groups.set(c.chapter || '未分类', (groups.get(c.chapter || '未分类') || 0) + 1)
      setStat({
        count: cards.length,
        pages: Math.max(1, Math.ceil(cards.length / perPage)),
        byChapter: [...groups.entries()].map(([chapter, count]) => ({ chapter, count }))
      })
    })
    return () => {
      alive = false
    }
  }, [api, deckId, wrongOnly, layout])

  const doExport = async () => {
    setBusy(true)
    try {
      const cards: any[] = await api.print.collect({ deckId, wrongOnly })
      if (!cards.length) {
        toast('这个范围里没有卡片', 'error')
        return
      }

      // 动态加载 KaTeX（没公式的册子不会请求它）
      let katex: any = null
      const hasMath = cards.some((c) => /\$|\\\(|\\\[/.test(`${c.front}${c.back}${c.example}`))
      if (hasMath) {
        const mod: any = await import('katex')
        katex = mod.default ?? mod
      }
      const renderText = (t: string): string => {
        if (!t) return ''
        if (!katex) return escapeHtml(t)
        return splitFormula(t)
          .map((seg) =>
            seg.kind === 'text'
              ? escapeHtml(seg.text)
              : katex.renderToString(seg.text, { throwOnError: false, displayMode: !!seg.display })
          )
          .join('')
      }

      // 图片卡 / 遮挡卡：把图内嵌成 data URL（打印册离线可看）
      const imgCache = new Map<number, string>()
      const getImg = async (mediaId: number | null): Promise<string> => {
        if (!mediaId) return ''
        if (imgCache.has(mediaId)) return imgCache.get(mediaId)!
        const url = (await api.media.dataUrl(mediaId)) || ''
        imgCache.set(mediaId, url)
        return url
      }

      const rendered = []
      let i = 0
      for (const c of cards) {
        i += 1
        let payload: any = {}
        try {
          payload = c.payload ? JSON.parse(c.payload) : {}
        } catch {
          payload = {}
        }
        let bodyHtml = ''
        if (c.cardType === 'table') {
          const headers: string[] = payload.headers || []
          const rows: string[][] = payload.rows || []
          bodyHtml =
            `<div class="table-wrap"><table><thead><tr>${headers
              .map((h) => `<th>${renderText(h)}</th>`)
              .join('')}</tr></thead><tbody>${rows
              .map((r) => `<tr>${r.map((x) => `<td>${renderText(x)}</td>`).join('')}</tr>`)
              .join('')}</tbody></table></div>`
        } else if (c.cardType === 'mcq') {
          const options: string[] = payload.options || []
          bodyHtml = `<div>${options
            .map((o, k) => `${String.fromCharCode(65 + k)}. ${renderText(o)}`)
            .join('<br/>')}${payload.explain ? `<div class="note">解析：${renderText(payload.explain)}</div>` : ''}</div>`
        } else if (c.cardType === 'case') {
          bodyHtml = `<div>${renderText(payload.answer || c.back)}</div>`
        } else if (c.mediaId) {
          const url = await getImg(c.mediaId)
          bodyHtml = url ? `<img src="${url}" alt="" />` : '<div class="muted">图片缺失</div>'
        }

        const backHtml = bodyHtml || renderText(c.back)
        rendered.push({
          id: c.id,
          front: c.front,
          back: c.back,
          example: c.example,
          chapter: c.chapter,
          lapses: c.lapses,
          frontHtml: renderText(c.front),
          backHtml,
          exampleHtml: renderText(c.example)
        })
      }

      const name =
        `${deckName || '全部卡片'}-${layout === 'cheatsheet' ? '速查册' : layout === 'blank' ? '填空卷' : '错题卷'}-` +
        `${new Date().toISOString().slice(0, 10)}.pdf`
      const r = await api.print.export(rendered, { title: deckName || '全部卡片', layout, colored, bindingMm: binding }, name)
      if (r.ok) {
        toast(`已导出 ${rendered.length} 张卡的 PDF`)
        onClose()
      } else if (!r.canceled) {
        toast(r.error || '导出失败', 'error')
      }
    } catch (e: any) {
      toast(e?.message || '导出失败', 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title="打印 / 导出 PDF 复习册"
      onClose={onClose}
      width={640}
      footer={
        <>
          <Btn onClick={onClose}>取消</Btn>
          <Btn variant="primary" onClick={doExport} disabled={busy || !stat?.count}>
            {busy ? <Loader2 size={14} strokeWidth={1.5} /> : <FileDown size={14} strokeWidth={1.5} />}
            {busy ? '生成中…' : '导出 PDF'}
          </Btn>
        </>
      }
    >
      <div className="form-row">
        <label className="form-label">版式</label>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          {(
            [
              ['cheatsheet', '速查册', '双栏，左问题右答案，A4 单面约 30 张'],
              ['blank', '填空卷', '只印问题 + 书写留白，约 16 张/面'],
              ['wrong', '错题卷', '只印错过的卡，按错误次数降序']
            ] as [Layout, string, string][]
          ).map(([id, label, desc]) => (
            <button key={id} className={`chip ${layout === id ? 'active' : ''}`} onClick={() => setLayout(id)} title={desc}>
              {label}
            </button>
          ))}
        </div>
        <div className="form-hint">
          {layout === 'cheatsheet' ? '适合「过一遍」' : layout === 'blank' ? '适合「自测」，留了手写空间' : '适合考前最后一遍'}
        </div>
      </div>

      <div className="row" style={{ gap: 16, flexWrap: 'wrap' }}>
        <label className="row" style={{ gap: 6, fontSize: 13 }}>
          <input type="checkbox" checked={wrongOnly} onChange={(e) => setWrongOnly(e.target.checked)} />
          只印错题
        </label>
        <label className="row" style={{ gap: 6, fontSize: 13 }}>
          <input type="checkbox" checked={colored} onChange={(e) => setColored(e.target.checked)} />
          保留彩色图片（默认转灰度省墨）
        </label>
        <label className="row" style={{ gap: 6, fontSize: 13 }}>
          装订边
          <input
            className="field"
            type="number"
            style={{ width: 64, height: 28 }}
            value={binding}
            onChange={(e) => setBinding(Number(e.target.value) || 0)}
          />
          mm
        </label>
      </div>

      <div className="form-row">
        <label className="form-label">预览</label>
        {!stat ? (
          <div className="form-hint">统计中…</div>
        ) : stat.count === 0 ? (
          <div className="form-hint">这个范围里没有卡片</div>
        ) : (
          <div className="print-preview">
            <div className="print-summary">
              共 <b>{stat.count}</b> 张卡，预计 <b>{stat.pages}</b> 页（A4）
            </div>
            <div className="print-chapters">
              {stat.byChapter.map((c) => (
                <span key={c.chapter} className="alias-chip">
                  {c.chapter} · {c.count}
                </span>
              ))}
            </div>
            <div className="form-hint">
              每章强制换页（方便按章撕开）；一张卡不会被切到两页；表格跨页会重复表头；公式走矢量字形，8pt 下也不糊。
            </div>
          </div>
        )}
      </div>
    </Modal>
  )
}
