import { useCallback, useEffect, useMemo, useState } from 'react'
import { BookOpen, FileText, FolderOpen, Image, LayoutGrid, RefreshCw, Scan, Search, Sparkles, Trash2, Upload } from 'lucide-react'
import type { PdfDoc } from '../../../shared/types'
import type { ImportProgress } from '../../../shared/types'
import { Btn, Empty, Modal, Panel } from '../components/ui'
import { PdfSectionDialog } from '../components/PdfSectionDialog'

interface Props {
  pdfs: PdfDoc[]
  decks: { id: number; name: string }[]
  onRefresh: () => Promise<void>
  toast: (text: string, type?: 'info' | 'error') => void
  onOpenReader: (pdfId: number, page: number, highlight?: string) => void
  onOpenWords: (pdfId: number) => void
}

/** 单页解析失败时的补充说明 */
function skipNote(n?: number): string {
  return n && n > 0 ? `（${n} 页解析失败已跳过）` : ''
}

/** Electron 的 invoke 抛错会加「Error invoking remote method 'xxx': Error: 」前缀，去掉再显示 */
function cleanIpcError(msg?: string): string {
  let m = msg || '导入失败'
  if (m.startsWith('Error invoking remote method')) {
    const i = m.indexOf("': ")
    if (i > 0) m = m.slice(i + 3)
  }
  if (m.startsWith('Error: ')) m = m.slice(7)
  return m
}

export default function ImportView({ pdfs, decks, onRefresh, toast, onOpenReader, onOpenWords }: Props) {
  const api = window.api
  const [over, setOver] = useState(false)
  const [progress, setProgress] = useState<ImportProgress | null>(null)
  const [confirmDel, setConfirmDel] = useState<PdfDoc | null>(null)
  const [busy, setBusy] = useState(false)

  /** 图谱页处理：选中一本后列出没文字的页 */
  const [imgDoc, setImgDoc] = useState<PdfDoc | null>(null)
  const [imgPages, setImgPages] = useState<number[]>([])
  const [imgPicked, setImgPicked] = useState<Set<number>>(new Set())
  const [imgDeck, setImgDeck] = useState<number | null>(decks[0]?.id ?? null)
  const [imgBusy, setImgBusy] = useState(false)

  /** 手动分节：缩略图圈页码范围，在这一节里制卡 */
  const [secDoc, setSecDoc] = useState<PdfDoc | null>(null)

  /** AI 制卡：指定页码区间与目标张数，由模型逐页读完再出卡 */
  const [aiDoc, setAiDoc] = useState<PdfDoc | null>(null)
  const [aiFrom, setAiFrom] = useState(1)
  const [aiTo, setAiTo] = useState(1)
  const [aiCount, setAiCount] = useState(20)
  const [aiBusy, setAiBusy] = useState(false)
  const [aiMsg, setAiMsg] = useState('')
  const [aiRes, setAiRes] = useState<{
    requested: number
    created: number
    shortfall: number
    scannedPages: number
    errors: string[]
  } | null>(null)

  const openAiPanel = (doc: PdfDoc) => {
    setAiDoc(doc)
    setAiFrom(1)
    setAiTo(doc.page_count || 1)
    setAiCount(Math.min(30, Math.max(5, Math.round((doc.page_count || 10) / 2))))
    setAiRes(null)
    setAiMsg('')
  }

  const runAiCards = async () => {
    if (!aiDoc || aiBusy) return
    const from = Math.max(1, Math.min(aiFrom, aiDoc.page_count || 1))
    const to = Math.max(from, Math.min(aiTo, aiDoc.page_count || 1))
    const want = Math.max(1, Math.min(200, Math.round(aiCount)))
    setAiBusy(true)
    setAiRes(null)
    setAiMsg(`正在读第 ${from}–${to} 页…`)
    const off = api.ai.onProgress((p) => setAiMsg(p.message))
    try {
      const r = await api.ai.cards({ pdfId: aiDoc.id, from, to, count: want })
      setAiRes({
        requested: r.requested ?? want,
        created: r.created,
        shortfall: r.shortfall ?? Math.max(0, want - r.created),
        scannedPages: r.pages,
        errors: r.errors || []
      })
      if (r.created > 0) {
        toast(`AI 制卡完成：出了 ${r.created} 张待审卡`)
        await onRefresh()
      }
    } catch (e: any) {
      setAiMsg(e?.message || 'AI 制卡失败')
    } finally {
      off?.()
      setAiBusy(false)
      setAiMsg('')
    }
  }

  useEffect(() => {
    if (!imgDeck && decks.length) setImgDeck(decks[0].id)
  }, [decks, imgDeck])

  const openImagePanel = async (doc: PdfDoc) => {
    setImgDoc(doc)
    setImgPicked(new Set())
    setImgBusy(true)
    try {
      const pages = await api.pdfs.thinPages(doc.id)
      setImgPages(pages)
      setImgPicked(new Set(pages))
      if (!pages.length) toast('这本没有空白页，每页都有文字')
    } catch (e: any) {
      toast(e?.message || '读不出页面', 'error')
    } finally {
      setImgBusy(false)
    }
  }

  const runImageCards = async () => {
    if (!imgDoc || !imgPicked.size) return
    const pages = Array.from(imgPicked).sort((a, b) => a - b)
    setImgBusy(true)
    try {
      if (!imgDeck) {
        toast('先选一个牌组', 'error')
        return
      }
      const r = await api.pdfs.pagesToCards(imgDoc.id, pages, {
        deckId: imgDeck,
        frontTemplate: '第 {page} 页这张图，说明什么？',
        backMode: 'text'
      })
      toast(`已生成 ${r.created} 张图片卡${r.skipped ? `，${r.skipped} 页没渲出来` : ''}`)
      await onRefresh()
    } catch (e: any) {
      toast(e?.message || '处理失败', 'error')
    } finally {
      setImgBusy(false)
    }
  }

  useEffect(() => {
    const off = api.pdfs.onProgress((p) => setProgress(p))
    return off
  }, [api])

  const runImport = useCallback(
    async (paths: string[]) => {
      if (!paths.length) return
      setBusy(true)
      try {
        for (const p of paths) {
          try {
            const r = await api.pdfs.import(p, false)
            if (r.cached) {
              toast(`「${r.title}」已解析过，直接使用缓存结果`)
            } else {
              toast(`「${r.title}」导入完成：${r.pageCount} 页 / ${r.tokenCount} 个词条${skipNote(r.failedPages)}`)
            }
          } catch (e: any) {
            toast(cleanIpcError(e?.message), 'error')
          }
        }
        await onRefresh()
      } finally {
        setBusy(false)
        setProgress(null)
      }
    },
    [api, onRefresh, toast]
  )

  const onPick = async () => {
    const res = await api.pdfs.pick()
    if (!res.length) return
    for (const r of res) {
      if (!r.ok) {
        toast(r.message || '导入失败', 'error')
      } else if (r.cached) {
        toast(`「${r.title}」已有缓存词表`)
      } else {
        toast(`「${r.title}」导入完成：${r.pageCount} 页 / ${r.tokenCount} 个词条${skipNote(r.failedPages)}`)
      }
    }
    setProgress(null)
    await onRefresh()
  }

  const reparse = async (doc: PdfDoc) => {
    setBusy(true)
    try {
      const r = await api.pdfs.reparse(doc.id)
      toast(`「${r.title}」已重新解析`)
      await onRefresh()
    } catch (e: any) {
      toast(e?.message || '重新解析失败', 'error')
    } finally {
      setBusy(false)
      setProgress(null)
    }
  }

  const pct =
    progress && progress.total > 0 ? Math.round((progress.page / progress.total) * 100) : 0

  return (
    <>
      <Panel
        title="导入文档"
        actions={
          <Btn variant="primary" onClick={onPick} disabled={busy}>
            <FolderOpen size={14} strokeWidth={1.5} />
            选择文件
          </Btn>
        }
      >
        <div
          className={`dropzone ${over ? 'over' : ''}`}
          onDragOver={(e) => {
            e.preventDefault()
            setOver(true)
          }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => {
            e.preventDefault()
            setOver(false)
            const files = Array.from(e.dataTransfer.files)
            const exts = ['.pdf', '.docx', '.doc', '.epub', '.txt', '.md', '.markdown', '.rtf']
            const paths = files
              .map((f) => api.pdfs.pathForFile(f))
              .filter((p) => p && exts.some((x) => p.toLowerCase().endsWith(x)))
            if (!paths.length) {
              toast('请拖入 PDF / Word / EPUB / TXT 文件', 'error')
              return
            }
            runImport(paths)
          }}
        >
          <Upload size={22} strokeWidth={1.5} />
          <div style={{ fontSize: 13, color: 'var(--text)' }}>
            把 PDF、Word、EPUB、TXT 拖到这里，或点击右上角选择文件
          </div>
        </div>

        {progress && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div className="row" style={{ fontSize: 12, color: 'var(--muted)' }}>
              <span>{progress.message}</span>
              <div className="spacer" />
              <span>{pct}%</span>
            </div>
            <div className="progress-track">
              <div className="progress-fill" style={{ width: `${pct}%` }} />
            </div>
          </div>
        )}
      </Panel>

      <Panel title={`已导入文档 · ${pdfs.length}`}>
        {pdfs.length === 0 ? (
          <Empty text="还没有导入任何文档" />
        ) : (
          <div className="list">
            {pdfs.map((p) => (
              <div key={p.id} className="list-row">
                <div className="thumb">
                  <FileText size={18} strokeWidth={1.5} />
                </div>
                <div className="list-main">
                  <div className="list-title">
                    {p.title}
                    {p.status === 'missing' && (
                      <span className="tag" style={{ marginLeft: 8, color: 'var(--danger)' }}>
                        文件缺失
                      </span>
                    )}
                    {p.status === 'moved' && (
                      <span className="tag" style={{ marginLeft: 8 }}>
                        原文件已移动
                      </span>
                    )}
                  </div>
                  <div className="list-sub">
                    {p.page_count} 页 · {p.token_count} 个词条 ·{' '}
                    {new Date(p.imported_at).toLocaleDateString('zh-CN')} 导入
                  </div>
                </div>
                <div className="list-actions">
                  <Btn onClick={() => onOpenReader(p.id, 1)}>
                    <BookOpen size={14} strokeWidth={1.5} />
                    阅读
                  </Btn>
                  <Btn onClick={() => onOpenWords(p.id)}>
                    <Search size={14} strokeWidth={1.5} />
                    查词
                  </Btn>
                  <Btn onClick={() => setSecDoc(p)} title="按缩略图圈页码范围，在这一节里选词制卡 / 机器制卡 / AI 制卡">
                    <LayoutGrid size={14} strokeWidth={1.5} />
                    分节制卡
                  </Btn>
                  <button className="icon-btn" title="重新解析" onClick={() => reparse(p)}>
                    <RefreshCw size={15} strokeWidth={1.5} />
                  </button>
                  <button className="icon-btn" title="删除" onClick={() => setConfirmDel(p)}>
                    <Trash2 size={15} strokeWidth={1.5} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </Panel>

      {aiDoc && (
        <Modal
          title={`AI 制卡 · ${aiDoc.title}`}
          onClose={() => {
            if (!aiBusy) setAiDoc(null)
          }}
          footer={
            <>
              <Btn onClick={() => setAiDoc(null)} disabled={aiBusy}>
                关闭
              </Btn>
              <Btn variant="primary" onClick={runAiCards} disabled={aiBusy}>
                {aiBusy ? '生成中…' : '开始生成'}
              </Btn>
            </>
          }
        >
          <div className="row" style={{ gap: 10, alignItems: 'flex-end' }}>
            <div className="form-row" style={{ flex: 1 }}>
              <label className="form-label">起始页</label>
              <input
                className="field"
                type="number"
                min={1}
                max={aiDoc.page_count}
                value={aiFrom}
                onChange={(e) => setAiFrom(Number(e.target.value) || 1)}
              />
            </div>
            <div className="form-row" style={{ flex: 1 }}>
              <label className="form-label">结束页</label>
              <input
                className="field"
                type="number"
                min={1}
                max={aiDoc.page_count}
                value={aiTo}
                onChange={(e) => setAiTo(Number(e.target.value) || 1)}
              />
            </div>
            <div className="form-row" style={{ flex: 1 }}>
              <label className="form-label">要几张卡</label>
              <input
                className="field"
                type="number"
                min={1}
                max={200}
                value={aiCount}
                onChange={(e) => setAiCount(Number(e.target.value) || 1)}
              />
            </div>
          </div>
          <div className="form-hint" style={{ marginTop: 8 }}>
            共 {aiDoc.page_count} 页。模型会读完第 {Math.min(aiFrom, aiDoc.page_count)}–
            {Math.min(Math.max(aiFrom, aiTo), aiDoc.page_count)} 页的内容，按你填的张数出卡；出不了的会如实告诉你差几张。
            生成结果进「校验」待处理，可以先审再入库。
          </div>
          {aiBusy && <div className="form-hint" style={{ marginTop: 8 }}>{aiMsg || '模型正在读…'}</div>}
          {aiRes && (
            <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div className="list-title">
                要求 {aiRes.requested} 张 · 实际出了 {aiRes.created} 张
                {aiRes.shortfall > 0 ? `（差 ${aiRes.shortfall} 张）` : '（已达标）'}
              </div>
              <div className="list-sub">读了 {aiRes.scannedPages} 页</div>
              {aiRes.shortfall > 0 && (
                <div className="form-hint">
                  这段内容里能独立成卡的知识点不够，或模型判断重复；可以扩大页码范围，或减少张数再试。
                </div>
              )}
              {aiRes.errors.length > 0 && (
                <div className="form-hint" style={{ color: 'var(--danger)' }}>
                  {aiRes.errors.slice(0, 3).join('；')}
                </div>
              )}
            </div>
          )}
        </Modal>
      )}

      {imgDoc && (
        <Modal
          title={`图谱页 · ${imgDoc.title}`}
          onClose={() => setImgDoc(null)}
          footer={
            <>
              <Btn onClick={() => setImgDoc(null)}>关闭</Btn>
              <Btn variant="primary" onClick={runImageCards} disabled={imgBusy || !imgPicked.size}>
                <Image size={14} strokeWidth={1.5} />
                {imgPicked.size ? `做成 ${imgPicked.size} 张图片卡` : '做成图片卡'}
              </Btn>
            </>
          }
        >
          <div style={{ fontSize: 13, lineHeight: 1.9, color: 'var(--muted)' }}>
            心电图、影像、病理、解剖图、流程图这类页面本来就没有正文，词频表里自然也长不出词。
            直接把整页做成图片卡：正面问「这张图说明什么」，背面放这一页的文字（没有就留空）。
          </div>

          {imgBusy && <div className="progress-track"><div className="progress-fill" style={{ width: '40%' }} /></div>}

          {!imgBusy && imgPages.length === 0 ? (
            <Empty text="这本每页都有文字" hint="没有需要转成图片的页面" />
          ) : (
            <>
              <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
                <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                  没文字的页 {imgPages.length} 张，已选 {imgPicked.size}：
                </span>
                {imgPages.map((p) => (
                  <button
                    key={p}
                    className={`chip ${imgPicked.has(p) ? 'active' : ''}`}
                    onClick={() => {
                      setImgPicked((prev) => {
                        const next = new Set(prev)
                        if (next.has(p)) next.delete(p)
                        else next.add(p)
                        return next
                      })
                    }}
                  >
                    P{p}
                  </button>
                ))}
              </div>
              <div className="form-row">
                <label className="form-label">图片卡放进</label>
                <select
                  className="field"
                  value={imgDeck ?? ''}
                  onChange={(e) => setImgDeck(Number(e.target.value))}
                >
                  {decks.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                    </option>
                  ))}
                </select>
              </div>
            </>
          )}
        </Modal>
      )}

      {confirmDel && (
        <Modal
          title="删除文档"
          onClose={() => setConfirmDel(null)}
          footer={
            <>
              <Btn onClick={() => setConfirmDel(null)}>取消</Btn>
              <Btn
                variant="danger"
                onClick={async () => {
                  await api.pdfs.remove(confirmDel.id)
                  setConfirmDel(null)
                  await onRefresh()
                  toast('文档已删除')
                }}
              >
                删除
              </Btn>
            </>
          }
        >
          <div style={{ fontSize: 13, lineHeight: 1.8 }}>
            将删除「{confirmDel.title}」的解析结果与词表（已生成的卡片会保留）。此操作不可撤销。
          </div>
        </Modal>
      )}

      {secDoc && (
        <PdfSectionDialog
          doc={secDoc}
          onClose={() => setSecDoc(null)}
          toast={toast}
          onCardsAdded={() => {
            onRefresh().catch(() => undefined)
          }}
        />
      )}
    </>
  )
}
