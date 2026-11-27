import { useCallback, useEffect, useState } from 'react'
import {
  Copy,
  Eye,
  EyeOff,
  FileClock,
  FileText,
  FolderInput,
  FolderOpen,
  HardDriveDownload,
  History,
  Image as ImageIcon,
  Loader2,
  PlugZap,
  RotateCcw,
  Save,
  ScrollText,
  ShieldCheck,
  Undo2
} from 'lucide-react'
import licenses from '../third-party-licenses.json'
import type { AppConfig, ExamBuildProgress, ExamConfig, ExamStats, LlmConfig, LlmStatus, SnapshotRow } from '../../../shared/types'
import type { LlmPreset } from '../../../shared/api'
import { Btn, Empty, Modal, Panel, Segmented } from '../components/ui'
import { SHORTCUT_DEFAULTS, SHORTCUT_LABELS, accelFromEvent, prettyAccel, resolveShortcuts, type ShortcutKey } from '../shortcuts'

/** 设置页里的壁纸缩略图，重新读一次以免换了图还显示旧的 */
function WallpaperThumb() {
  const [src, setSrc] = useState<string | null>(null)
  useEffect(() => {
    window.api.wallpaper.data().then(setSrc)
  }, [])
  if (!src) return <div className="wallpaper-empty">还没有选壁纸</div>
  return <img src={src} alt="当前壁纸" className="wallpaper-img" />
}

/** 字节数换成人看的单位：KB / MB / GB */
function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB'
  const kb = bytes / 1024
  if (kb < 1024) return `${Math.max(1, Math.round(kb))} KB`
  const mb = kb / 1024
  if (mb < 1024) return `${mb.toFixed(1)} MB`
  return `${(mb / 1024).toFixed(2)} GB`
}

/** 复制文本：优先用剪贴板 API，老内核或没有安全上下文时退回隐藏 textarea */
async function copyText(text: string): Promise<boolean> {
  if (!text) return false
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    try {
      const el = document.createElement('textarea')
      el.value = text
      el.style.position = 'fixed'
      el.style.opacity = '0'
      document.body.appendChild(el)
      el.select()
      const ok = document.execCommand('copy')
      document.body.removeChild(el)
      return ok
    } catch {
      return false
    }
  }
}

/** 模型接口表单：apiKey 只存用户这次新填的，盘上的密钥永远不回填到输入框 */
interface LlmFormState {
  enabled: boolean
  provider: string
  baseUrl: string
  model: string
  apiKey: string
  temperature: number
}

interface Props {
  config: (AppConfig & { dataDir: string }) | null
  onConfigChange: (patch: Partial<AppConfig>) => Promise<void>
  toast: (text: string, type?: 'info' | 'error') => void
  onRefresh: () => Promise<void>
}

export default function Settings({ config, onConfigChange, toast, onRefresh }: Props) {
  const api = window.api
  const [params, setParams] = useState(config?.scheduler ?? null)
  const [snapshots, setSnapshots] = useState<SnapshotRow[]>([])
  const [batches, setBatches] = useState<{ batch_id: string; at: number; count: number; kind: string }[]>([])
  const [deletedCards, setDeletedCards] = useState<{ cardId: number; at: number; front: string }[]>([])
  const [verifyState, setVerifyState] = useState<Record<number, boolean>>({})
  const [hotkey, setHotkey] = useState('')
  const [recording, setRecording] = useState(false)
  const [goal, setGoal] = useState<any>(null)
  const [licOpen, setLicOpen] = useState(false)
  const [shortcuts, setShortcuts] = useState<Record<ShortcutKey, string>>(() => resolveShortcuts())
  const [recordingKey, setRecordingKey] = useState<ShortcutKey | null>(null)
  /** 数据目录占用情况（拿不到就退回 config.dataDir） */
  const [dirInfo, setDirInfo] = useState<{ dir: string; configFile: string; bytes: number; files: number } | null>(null)
  const [changingDir, setChangingDir] = useState(false)
  const [logOpen, setLogOpen] = useState(false)
  const [logText, setLogText] = useState('')
  const [logLoading, setLogLoading] = useState(false)
  /** 模型接口：状态与预设从主进程拉，表单是本地草稿，保存后才落盘 */
  const [llmStatus, setLlmStatus] = useState<LlmStatus | null>(null)
  const [presets, setPresets] = useState<LlmPreset[]>([])
  const [llmForm, setLlmForm] = useState<LlmFormState>({
    enabled: false,
    provider: 'deepseek',
    baseUrl: '',
    model: '',
    apiKey: '',
    temperature: 0.3
  })
  const [showKey, setShowKey] = useState(false)
  // 盘上已保存的 Key（明文存本地）；输入框空着时显示成星号，点眼睛才露出来
  const [savedKey, setSavedKey] = useState('')
  const [testingLlm, setTestingLlm] = useState(false)
  const [savingLlm, setSavingLlm] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null)
  /** 题库补全：统计 + 进度由主进程推送 */
  const [examStats, setExamStats] = useState<ExamStats | null>(null)
  const [examBuilding, setExamBuilding] = useState(false)
  const [examProgress, setExamProgress] = useState<ExamBuildProgress | null>(null)

  useEffect(() => {
    setShortcuts(resolveShortcuts((config as any)?.shortcuts))
  }, [config])

  const startRecordShortcut = (key: ShortcutKey) => {
    setRecordingKey(key)
    const onKey = async (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopPropagation()
      if (e.key === 'Escape') {
        setRecordingKey(null)
        window.removeEventListener('keydown', onKey, true)
        return
      }
      const accel = accelFromEvent(e)
      if (!accel) return
      const next = { ...shortcuts, [key]: accel }
      setShortcuts(next)
      setRecordingKey(null)
      window.removeEventListener('keydown', onKey, true)
      await onConfigChange({ shortcuts: next })
      toast(`已改为 ${prettyAccel(accel)}`)
    }
    window.addEventListener('keydown', onKey, true)
  }

  const loadSafety = useCallback(async () => {
    const [s, b, d] = await Promise.all([
      api.backup.list(),
      api.versions.recentBatches(),
      api.versions.deletedCards()
    ])
    setSnapshots(s)
    setBatches(b)
    setDeletedCards(d)
  }, [api])

  useEffect(() => {
    loadSafety()
  }, [loadSafety])

  useEffect(() => {
    api.hotkeys.get().then((h) => setHotkey(h.quickCapture))
    api.goal.get().then(setGoal)
  }, [api])

  useEffect(() => {
    if (!recording) return
    const onKey = async (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopPropagation()
      if (e.key === 'Escape') {
        setRecording(false)
        return
      }
      if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return
      let key = e.key
      if (/^[a-zA-Z]$/.test(key)) key = key.toUpperCase()
      else if (!/^(\d|F([1-9]|1[0-9]|2[0-4]))$/.test(key)) return
      const parts: string[] = []
      if (e.ctrlKey) parts.push('Control')
      if (e.altKey) parts.push('Alt')
      if (e.shiftKey) parts.push('Shift')
      if (e.metaKey) parts.push('Meta')
      parts.push(key)
      const r = await api.hotkeys.update(parts.join('+'))
      setRecording(false)
      if (r.ok) {
        setHotkey(r.hotkey)
        toast('快捷键已更新')
      } else {
        toast(r.message || '设置失败', 'error')
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [recording, api, toast])

  useEffect(() => {
    setParams(config?.scheduler ?? null)
  }, [config])

  /* ---------------- 数据目录 ---------------- */
  const loadDirInfo = useCallback(async () => {
    try {
      setDirInfo(await api.settings.dataDir())
    } catch {
      /* 读不到占用就只显示路径，不打扰用户 */
    }
  }, [api])

  useEffect(() => {
    loadDirInfo()
  }, [loadDirInfo])

  const changeDir = async () => {
    if (changingDir) return
    setChangingDir(true)
    try {
      const r = await api.settings.changeDataDir()
      if (r.canceled) return
      if (!r.ok) {
        toast(r.message || '更改数据目录失败', 'error')
        return
      }
      toast(r.message || (r.restarting ? '已切换，正在重启…' : '已切换，重启后生效'))
      await loadDirInfo()
    } catch (e: any) {
      toast(e?.message || '更改数据目录失败', 'error')
    } finally {
      setChangingDir(false)
    }
  }

  /* ---------------- 运行日志 ---------------- */
  const openLogs = async () => {
    setLogOpen(true)
    setLogLoading(true)
    try {
      setLogText(await api.logs.tail(300))
    } catch (e: any) {
      setLogText(`读取日志失败：${e?.message || String(e)}`)
    } finally {
      setLogLoading(false)
    }
  }

  /* ---------------- 模型接口 ---------------- */
  const loadLlm = useCallback(async () => {
    const [st, ps] = await Promise.all([api.llm.status(), api.llm.presets()])
    setLlmStatus(st)
    setSavedKey(st.apiKey || '')
    setPresets(ps)
    const preset = ps.find((p) => p.id === st.provider) || ps[0]
    setLlmForm((f) => ({
      // 表单基线取盘上的配置；密钥只认用户这次新填的，绝不回填
      enabled: st.enabled,
      provider: st.provider || preset?.id || 'deepseek',
      baseUrl: st.baseUrl || preset?.baseUrl || '',
      model: st.model || preset?.model || '',
      apiKey: '',
      temperature: f.temperature
    }))
  }, [api])

  useEffect(() => {
    loadLlm().catch(() => toast('读取模型配置失败', 'error'))
  }, [loadLlm, toast])

  useEffect(() => {
    const t = config?.llm?.temperature
    if (typeof t === 'number') setLlmForm((f) => ({ ...f, temperature: t }))
  }, [config?.llm?.temperature])

  /** 选中服务商：自动带出 Base URL 与模型名；custom 这类空值不覆盖用户已填的 */
  const pickPreset = (id: string) => {
    const p = presets.find((x) => x.id === id)
    setLlmForm((f) => ({
      ...f,
      provider: id,
      baseUrl: p?.baseUrl || f.baseUrl,
      model: p?.model || f.model
    }))
    setTestResult(null)
  }

  const saveLlm = async () => {
    if (savingLlm) return
    setSavingLlm(true)
    try {
      // 主进程只有看到 apiKey 字段才当成「显式修改」；留空就必须连字段都不要带，
      // 否则会被当成把密钥清空
      const patch: Omit<LlmConfig, 'apiKey'> & { apiKey?: string } = {
        enabled: llmForm.enabled,
        provider: llmForm.provider,
        baseUrl: llmForm.baseUrl.trim(),
        model: llmForm.model.trim(),
        temperature: Math.min(1, Math.max(0, Number(llmForm.temperature) || 0))
      }
      if (llmForm.apiKey.trim()) patch.apiKey = llmForm.apiKey.trim()
      await onConfigChange({ llm: patch as LlmConfig })
      setLlmForm((f) => ({ ...f, apiKey: '' }))
      const st = await api.llm.status()
      setLlmStatus(st)
      setSavedKey(st.apiKey || '')
      setTestResult(null)
      toast('模型设置已保存')
    } catch (e: any) {
      toast(e?.message || '保存失败', 'error')
    } finally {
      setSavingLlm(false)
    }
  }

  const testLlm = async () => {
    if (testingLlm) return
    setTestingLlm(true)
    setTestResult(null)
    try {
      const r = await api.llm.test()
      setTestResult(
        r.ok
          ? { ok: true, text: `连接成功 · ${r.latencyMs}ms · ${r.model || llmForm.model || '未知模型'}` }
          : { ok: false, text: r.error || '连接失败' }
      )
    } catch (e: any) {
      setTestResult({ ok: false, text: e?.message || '测试失败' })
    } finally {
      setTestingLlm(false)
    }
  }

  const keyPlaceholder = llmStatus?.hasKey ? '已保存，留空则不修改' : '粘贴 API Key'

  /* ---------------- 考一遍 · AI 出题 ---------------- */
  const loadExamStats = useCallback(async () => {
    try {
      setExamStats(await api.exam.stats())
    } catch {
      /* 统计失败不影响设置页其它功能 */
    }
  }, [api])

  useEffect(() => {
    loadExamStats()
  }, [loadExamStats])

  useEffect(() => {
    const off = api.exam.onBuildProgress((p) => {
      setExamProgress(p)
      if (p.stage !== 'running') {
        setExamBuilding(false)
        loadExamStats()
        if (p.stage === 'done') {
          toast(`补全结束：AI ${p.ai} 张 · 跳过 ${p.skipped} · 失败 ${p.failed}`)
        } else {
          toast('已停止补全', 'info')
        }
      }
    })
    return off
  }, [api, loadExamStats, toast])

  const examCfg: ExamConfig = config?.exam ?? { webSearch: true, verify: true }
  const patchExam = (patch: Partial<ExamConfig>) => {
    onConfigChange({ exam: { ...examCfg, ...patch } }).catch(() => toast('保存失败', 'error'))
  }

  const startExamBuild = async (force: boolean) => {
    if (examBuilding) return
    if (!llmStatus?.configured) {
      toast('先在上方配置并保存模型接口，再来补全题库', 'error')
      return
    }
    setExamBuilding(true)
    setExamProgress(null)
    try {
      const r = await api.exam.buildAll({ force })
      if (r.error) toast(r.error, 'error')
    } catch (e: any) {
      toast(e?.message || '补全失败', 'error')
    } finally {
      setExamBuilding(false)
      loadExamStats()
    }
  }

  const stopExamBuild = async () => {
    try {
      await api.exam.cancel()
    } catch {
      toast('停止失败', 'error')
    }
  }

  const examPct = examProgress?.total ? Math.round((examProgress.done / examProgress.total) * 100) : 0
  const examTodo = examStats ? examStats.missing + examStats.stale : 0


  const logBody = logText.trim()
  // tailLog 读不到文件时返回「读取日志失败：…」，对用户来说就是还没有日志
  const logMissing = !logBody || logBody.startsWith('读取日志失败')

  return (
    <>


      <Panel title="外观">
        <div className="setting-row">
          <div className="setting-label">
            <span className="t">主题</span>
          </div>
          <Segmented
            value={config?.theme ?? 'system'}
            onChange={async (v) => {
              if (v === 'wallpaper') {
                if (!config?.wallpaper) {
                  // 还没有壁纸就先去选一张，选完自动切到自定义
                  const next = await api.wallpaper.pick()
                  if (next) {
                    await onConfigChange({})
                    toast('壁纸已应用')
                  }
                  return
                }
                await onConfigChange({ theme: 'wallpaper' })
                return
              }
              await onConfigChange({ theme: v as 'system' | 'dark' | 'light' })
            }}
            options={[
              { value: 'system', label: '跟随系统' },
              { value: 'dark', label: '深色' },
              { value: 'light', label: '浅色' },
              { value: 'wallpaper', label: '自定义' }
            ]}
          />
        </div>

        {config?.theme === 'wallpaper' && (
          <>
            <div className="divider" />
            <div className="setting-row">
              <div className="setting-label">
                <span className="t">壁纸</span>
                <span className="d">支持 png / jpg / webp / bmp，建议用宽屏横图</span>
              </div>
              <div className="row" style={{ gap: 8 }}>
                <Btn
                  onClick={async () => {
                    const next = await api.wallpaper.pick()
                    if (next) {
                      await onConfigChange({})
                      toast('壁纸已更换')
                    }
                  }}
                >
                  <ImageIcon size={14} strokeWidth={1.5} />
                  换一张
                </Btn>
                <Btn
                  onClick={async () => {
                    await api.wallpaper.clear()
                    await onConfigChange({})
                    toast('已清除壁纸')
                  }}
                >
                  清除
                </Btn>
              </div>
            </div>
            <div className="wallpaper-preview">
              <WallpaperThumb />
            </div>
          </>
        )}
        <div className="divider" />
        <div className="setting-row">
          <div className="setting-label">
            <span className="t">批量生成卡片时的默认背面</span>
          </div>
          <Segmented
            value={config?.batchBack ?? 'empty'}
            onChange={(v) => onConfigChange({ batchBack: v })}
            options={[
              { value: 'empty', label: '留空' },
              { value: 'example', label: '例句' }
            ]}
          />
        </div>
      </Panel>

      <Panel title="数据">
        <div className="setting-row" style={{ alignItems: 'flex-start' }}>
          <div className="setting-label">
            <span className="t">数据目录</span>
            <span className="d">数据库、图片、日志都放在这里</span>
          </div>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
            <Btn onClick={() => api.settings.openDataDir()}>
              <FolderOpen size={14} strokeWidth={1.5} />
              打开目录
            </Btn>
            <Btn onClick={changeDir} disabled={changingDir}>
              {changingDir ? <Loader2 size={14} strokeWidth={1.5} /> : <FolderInput size={14} strokeWidth={1.5} />}
              更改目录
            </Btn>
            <Btn
              onClick={async () => {
                const ok = await copyText(dirInfo?.dir || config?.dataDir || '')
                toast(ok ? '路径已复制' : '复制失败，请手动选中路径复制', ok ? 'info' : 'error')
              }}
            >
              <Copy size={14} strokeWidth={1.5} />
              复制路径
            </Btn>
          </div>
        </div>
        <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 4 }}>
          <span className="mono" style={{ wordBreak: 'break-all' }}>
            {dirInfo?.dir || config?.dataDir || '—'}
          </span>
          <span style={{ fontSize: 12, color: 'var(--muted)' }}>
            占用 {fmtBytes(dirInfo?.bytes ?? 0)} · {dirInfo?.files ?? 0} 个文件
          </span>
        </div>
        <div className="form-hint">
          更改目录会把现有数据复制到新目录，原目录保留；复制完成后按提示重启生效。
        </div>

        <div className="divider" />
        <div className="setting-row">
          <div className="setting-label">
            <span className="t">运行日志</span>
            <span className="d">按天保存在数据目录 logs 下，保留最近 14 天</span>
          </div>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
            <Btn onClick={() => api.logs.open()}>
              <FileClock size={14} strokeWidth={1.5} />
              打开日志文件夹
            </Btn>
            <Btn onClick={openLogs} disabled={logLoading}>
              {logLoading ? <Loader2 size={14} strokeWidth={1.5} /> : <ScrollText size={14} strokeWidth={1.5} />}
              查看最近日志
            </Btn>
          </div>
        </div>

        <div className="divider" />
        <div className="setting-row">
          <div className="setting-label">
            <span className="t">导出备份</span>
            <span className="d">把数据库和配置文件打包成 zip</span>
          </div>
          <Btn
            onClick={async () => {
              const p = await api.settings.backup()
              if (p) toast(`备份已导出：${p}`)
            }}
          >
            <Save size={14} strokeWidth={1.5} />
            导出备份
          </Btn>
        </div>
      </Panel>

      {/* 一行说完：左边「每日目标」，右边填数字。不再堆解释文案 */}
      <Panel>
        <div className="setting-row">
          <div className="setting-label">
            <span className="t">每日目标</span>
          </div>
          <input
            className="field"
            style={{ width: 120 }}
            type="number"
            min={1}
            value={goal?.fixed ?? 25}
            onChange={async (e) => setGoal(await api.goal.set({ fixed: Number(e.target.value) }))}
          />
        </div>
      </Panel>

      <Panel title="快捷键">
        <div className="setting-row">
          <div className="setting-label">
            <span className="t">唤出收集浮窗</span>
            <span className="d">点右侧按钮后按下组合键，Esc 取消</span>
          </div>
          <div className="row" style={{ gap: 8 }}>
            <button
              className={`kbd-input ${recording ? 'recording' : ''}`}
              onClick={() => setRecording(true)}
            >
              {recording ? '按下组合键…' : prettyAccel(hotkey)}
            </button>
            <Btn
              onClick={async () => {
                const r = await api.hotkeys.update('Control+Alt+M')
                if (r.ok) {
                  setHotkey(r.hotkey)
                  toast('已恢复默认')
                } else {
                  toast(r.message || '恢复失败', 'error')
                }
              }}
            >
              恢复默认
            </Btn>
          </div>
        </div>
        <div className="divider" />
        <div className="setting-label" style={{ marginBottom: 6 }}>
          <span className="d">点右侧按钮后按下想要的按键，Esc 取消</span>
        </div>
        <div className="kbd-list">
          {SHORTCUT_LABELS.map((row) => (
            <div key={row.key} className="kbd-row">
              <span className="kbd-where">
                {row.where} · {row.label}
              </span>
              <span className="kbd-keys">
                <button
                  className={`chip ${recordingKey === row.key ? 'active' : ''}`}
                  onClick={() => startRecordShortcut(row.key)}
                >
                  {recordingKey === row.key ? '按下新键…' : prettyAccel(shortcuts[row.key])}
                </button>
                {shortcuts[row.key] !== SHORTCUT_DEFAULTS[row.key] && (
                  <button
                    className="icon-btn"
                    title="恢复默认"
                    onClick={async () => {
                      const next = { ...shortcuts, [row.key]: SHORTCUT_DEFAULTS[row.key] }
                      setShortcuts(next)
                      await onConfigChange({ shortcuts: next })
                      toast('已恢复默认键位')
                    }}
                  >
                    <Undo2 size={13} strokeWidth={1.5} />
                  </button>
                )}
              </span>
            </div>
          ))}
        </div>
      </Panel>

      <Panel
        title="数据安全"
        actions={
          <Btn
            onClick={async () => {
              const s = await api.backup.create('手动快照')
              await loadSafety()
              toast(`已创建快照 #${s.id}（${(s.bytes / 1024).toFixed(0)} KB）`)
            }}
          >
            <HardDriveDownload size={14} strokeWidth={1.5} />
            立即快照
          </Btn>
        }
      >
        <div className="setting-row">
          <div className="setting-label">
            <span className="t">自动快照</span>
            <span className="d">每小时一次，保留 30 天；恢复前会先备份当前数据库</span>
          </div>
          <span className="row" style={{ gap: 6, color: 'var(--muted)', fontSize: 12 }}>
            <ShieldCheck size={14} strokeWidth={1.5} />
            SHA-1 校验
          </span>
        </div>

        <div className="divider" />
        <div className="panel-title" style={{ marginBottom: 4 }}>快照</div>
        {snapshots.length === 0 ? (
          <Empty text="还没有快照" />
        ) : (
          <div className="list">
            {snapshots.slice(0, 6).map((s) => (
              <div key={s.id} className="list-row">
                <div className="thumb">
                  <History size={16} strokeWidth={1.5} />
                </div>
                <div className="list-main">
                  <div className="list-title">
                    #{s.id} · {new Date(s.created_at).toLocaleString('zh-CN')}
                    <span className="tag" style={{ marginLeft: 8 }}>
                      {s.kind}
                    </span>
                  </div>
                  <div className="list-sub">
                    {(s.bytes / 1024).toFixed(0)} KB · {s.sha1.slice(0, 10)}…{s.note ? ` · ${s.note}` : ''}
                  </div>
                </div>
                <div className="list-actions">
                  {verifyState[s.id] !== undefined && (
                    <span className={`tag ${verifyState[s.id] ? 'primary' : ''}`}>
                      {verifyState[s.id] ? '校验通过' : '校验失败'}
                    </span>
                  )}
                  <Btn
                    variant="ghost"
                    onClick={async () => {
                      const r = await api.backup.verify(s.id)
                      setVerifyState((v) => ({ ...v, [s.id]: r.ok }))
                    }}
                  >
                    校验
                  </Btn>
                  <Btn
                    onClick={async () => {
                      const ok = window.confirm(`用快照 #${s.id} 覆盖当前数据库？当前数据会先自动备份。`)
                      if (!ok) return
                      const r = await api.backup.restore(s.id)
                      await loadSafety()
                      await onRefresh()
                      toast(r.ok ? '已从快照恢复' : '恢复失败', r.ok ? 'info' : 'error')
                    }}
                  >
                    恢复
                  </Btn>
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="divider" />
        <div className="panel-title" style={{ marginBottom: 4 }}>最近批量操作（可整批撤销）</div>
        {batches.length === 0 ? (
          <Empty text="没有批量操作记录" />
        ) : (
          <div className="list">
            {batches.slice(0, 5).map((b) => (
              <div key={b.batch_id} className="list-row">
                <div className="thumb">
                  <Undo2 size={16} strokeWidth={1.5} />
                </div>
                <div className="list-main">
                  <div className="list-title">
                    {b.count} 张 · {new Date(b.at).toLocaleString('zh-CN')}
                  </div>
                  <div className="list-sub mono">{b.batch_id}</div>
                </div>
                <div className="list-actions">
                  <Btn
                    onClick={async () => {
                      const r = await api.versions.undoBatch(b.batch_id)
                      await loadSafety()
                      await onRefresh()
                      toast(`已撤销 ${r.restored} 张`)
                    }}
                  >
                    整批撤销
                  </Btn>
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="divider" />
        <div className="panel-title" style={{ marginBottom: 4 }}>已删除卡片（可在版本历史里找回）</div>
        {deletedCards.length === 0 ? (
          <Empty text="没有可找回的删除记录" />
        ) : (
          <div className="list">
            {deletedCards.slice(0, 5).map((d) => (
              <div key={d.cardId} className="list-row">
                <div className="thumb">
                  <History size={16} strokeWidth={1.5} />
                </div>
                <div className="list-main">
                  <div className="list-title">{d.front}</div>
                  <div className="list-sub">{new Date(d.at).toLocaleString('zh-CN')} 删除</div>
                </div>
                <div className="list-actions">
                  <Btn
                    onClick={async () => {
                      const ok = await api.versions.recoverCard(d.cardId)
                      await loadSafety()
                      await onRefresh()
                      toast(ok ? '已找回' : '找回失败', ok ? 'info' : 'error')
                    }}
                  >
                    找回
                  </Btn>
                </div>
              </div>
            ))}
          </div>
        )}
      </Panel>

      {/* 模型接口：给导入、制卡、导图这些 AI 功能配一个 OpenAI 兼容端点。放在最前面，首屏就能看到 */}
      <Panel
        title="模型接口"
        actions={
          <span className={llmStatus?.configured ? 'tag primary' : 'tag'}>
            {!llmStatus ? '读取中…' : llmStatus.configured ? `已配置（${llmStatus.model || '未填模型'}）` : '未配置'}
          </span>
        }
      >
        <div className="setting-row">
          <div className="setting-label">
            <span className="t">启用</span>
            <span className="d">关掉后所有 AI 功能都不再请求模型接口</span>
          </div>
          <Segmented
            value={llmForm.enabled ? 'on' : 'off'}
            onChange={(v) => setLlmForm((f) => ({ ...f, enabled: v === 'on' }))}
            options={[
              { value: 'on', label: '启用' },
              { value: 'off', label: '关闭' }
            ]}
          />
        </div>

        <div className="divider" />

        <div className="form-row" style={{ marginTop: 8 }}>
          <span className="form-label">服务商</span>
          <select
            className="field"
            value={llmForm.provider}
            onChange={(e) => pickPreset(e.target.value)}
            disabled={presets.length === 0}
          >
            {presets.length === 0 && <option value={llmForm.provider}>{llmForm.provider || '读取中…'}</option>}
            {presets.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
          <span className="form-hint">选中后自动填好 Base URL 与模型名，仍可手动改</span>
        </div>

        <div className="row-2" style={{ marginTop: 10 }}>
          <label className="form-row">
            <span className="form-label">Base URL</span>
            <input
              className="field"
              value={llmForm.baseUrl}
              placeholder="https://api.deepseek.com/v1"
              spellCheck={false}
              onChange={(e) => setLlmForm((f) => ({ ...f, baseUrl: e.target.value }))}
            />
          </label>
          <label className="form-row">
            <span className="form-label">模型名</span>
            <input
              className="field"
              value={llmForm.model}
              placeholder="deepseek-chat"
              spellCheck={false}
              onChange={(e) => setLlmForm((f) => ({ ...f, model: e.target.value }))}
            />
          </label>
        </div>

        <div className="form-row" style={{ marginTop: 10 }}>
          <span className="form-label">API Key</span>
          <div className="row" style={{ gap: 6 }}>
            <input
              className="field"
              type={showKey ? 'text' : 'password'}
              // 没在改的时候显示盘上那把（星号 = password 类型 + 占位），点眼睛看原文
              value={llmForm.apiKey || (showKey ? savedKey : savedKey ? '••••••••••••••••••••' : '')}
              placeholder={savedKey ? '已保存，留空则不修改' : '粘贴 API Key'}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setLlmForm((f) => ({ ...f, apiKey: e.target.value }))}
            />
            <button className="icon-btn" title={showKey ? '隐藏' : '显示'} onClick={() => setShowKey((v) => !v)}>
              {showKey ? <EyeOff size={15} strokeWidth={1.5} /> : <Eye size={15} strokeWidth={1.5} />}
            </button>
          </div>
          <span className="form-hint">只保存在本机（明文，随数据目录走），不会打进安装包；点眼睛可查看</span>
        </div>

        <div className="form-row" style={{ marginTop: 10, maxWidth: 200 }}>
          <span className="form-label">Temperature（0 ~ 1）</span>
          <input
            className="field"
            type="number"
            min={0}
            max={1}
            step={0.1}
            value={Number.isFinite(llmForm.temperature) ? llmForm.temperature : ''}
            onChange={(e) => setLlmForm((f) => ({ ...f, temperature: Number(e.target.value) }))}
          />
        </div>

        <div className="row" style={{ marginTop: 12, gap: 8, flexWrap: 'wrap' }}>
          <Btn onClick={testLlm} disabled={testingLlm || savingLlm}>
            {testingLlm ? <Loader2 size={14} strokeWidth={1.5} /> : <PlugZap size={14} strokeWidth={1.5} />}
            测试连接
          </Btn>
          <Btn variant="primary" onClick={saveLlm} disabled={savingLlm || testingLlm}>
            {savingLlm ? <Loader2 size={14} strokeWidth={1.5} /> : <Save size={14} strokeWidth={1.5} />}
            保存
          </Btn>
          {testResult && (
            <span style={{ fontSize: 12, color: testResult.ok ? 'var(--primary)' : 'var(--danger)' }}>
              {testResult.text}
            </span>
          )}
        </div>
        <div className="form-hint" style={{ marginTop: 6 }}>
          测试连接用的是<b>已保存</b>的配置：改完先点保存，再测试。
        </div>
      </Panel>

      {/* 考一遍 · AI 出题：把全库卡片逐张过一遍「联网检索 + AI 命题」 */}
      <Panel
        title="考一遍 · AI 出题"
        actions={
          <span className={examStats && examStats.percent >= 95 ? 'tag primary' : 'tag'}>
            {examStats ? `AI 覆盖 ${examStats.percent}%` : '统计中…'}
          </span>
        }
      >
        <div className="form-hint" style={{ marginTop: 0 }}>
          点「开始补全」会把每张卡依次过一遍 AI：先按关键词联网取术语与常见混淆点，再生成四选一，最后按需二次审题。选项顺序由本地随机打乱，正确项不会总在 A。
        </div>

        <div className="exam-stat-grid">
          <div className="exam-stat">
            <span className="n">{examStats?.total ?? '—'}</span>
            <span className="k">卡片总数</span>
          </div>
          <div className="exam-stat">
            <span className="n">{examStats?.ai ?? '—'}</span>
            <span className="k">AI 出题</span>
          </div>
          <div className="exam-stat">
            <span className="n">{examStats?.card ?? '—'}</span>
            <span className="k">卡片自带</span>
          </div>
          <div className="exam-stat">
            <span className="n">{examStats?.rule ?? '—'}</span>
            <span className="k">规则兜底</span>
          </div>
          <div className="exam-stat">
            <span className="n">{examTodo || '—'}</span>
            <span className="k">待补全</span>
          </div>
          <div className="exam-stat">
            <span className="n">{examStats?.percent ?? '—'}%</span>
            <span className="k">覆盖率</span>
          </div>
        </div>

        {(examBuilding || examProgress) && (
          <div className="exam-build">
            <div className="exam-bar">
              <i style={{ width: `${examPct}%` }} />
            </div>
            <div className="exam-build-meta">
              <span>
                {examBuilding ? '生成中' : examProgress?.stage === 'cancelled' ? '已停止' : '已完成'} ·{' '}
                {examProgress?.done ?? 0}/{examProgress?.total ?? 0} · AI {examProgress?.ai ?? 0} · 跳过{' '}
                {examProgress?.skipped ?? 0} · 失败 {examProgress?.failed ?? 0}
              </span>
              <span className="exam-build-cur">{examProgress?.current || ''}</span>
            </div>
          </div>
        )}

        <div className="row" style={{ marginTop: 12, gap: 8, flexWrap: 'wrap' }}>
          <Btn
            variant="primary"
            onClick={() => startExamBuild(false)}
            disabled={examBuilding || !llmStatus?.configured}
          >
            {examBuilding ? <Loader2 size={14} strokeWidth={1.5} /> : <PlugZap size={14} strokeWidth={1.5} />}
            开始补全
          </Btn>
          <Btn onClick={() => startExamBuild(true)} disabled={examBuilding || !llmStatus?.configured}>
            <RotateCcw size={14} strokeWidth={1.5} />
            全部重做
          </Btn>
          <Btn onClick={stopExamBuild} disabled={!examBuilding}>
            停止
          </Btn>
        </div>
        <div className="form-hint" style={{ marginTop: 6 }}>
          只补「还没有 AI 题」和「卡片改过、缓存过期」的卡；点「全部重做」才会连已有题目一起重写。背面为空的卡会跳过，补上答案后再来。
        </div>

        <div className="divider" />

        <div className="setting-row">
          <div className="setting-label">
            <span className="t">联网取参考</span>
            <span className="d">按卡片关键词检索百科与网页摘要，校准术语和常见混淆点；失败自动降级为纯卡片出题</span>
          </div>
          <Segmented
            value={examCfg.webSearch ? 'on' : 'off'}
            onChange={(v) => patchExam({ webSearch: v === 'on' })}
            options={[
              { value: 'on', label: '开' },
              { value: 'off', label: '关' }
            ]}
          />
        </div>

        <div className="setting-row">
          <div className="setting-label">
            <span className="t">审题自检</span>
            <span className="d">生成后再让模型核对一遍（唯一正确、数值一致、解析逐项），不通过就重写；会多花一次调用</span>
          </div>
          <Segmented
            value={examCfg.verify ? 'on' : 'off'}
            onChange={(v) => patchExam({ verify: v === 'on' })}
            options={[
              { value: 'on', label: '开' },
              { value: 'off', label: '关' }
            ]}
          />
        </div>
      </Panel>

            <Panel title="关于">
        <div className="setting-row">
          <div className="setting-label">
            <span className="t">开源许可</span>
            <span className="d">查看随应用分发的第三方组件清单与许可</span>
          </div>
          <Btn onClick={() => setLicOpen(true)}>
            <FileText size={14} strokeWidth={1.5} />
            查看清单
          </Btn>
        </div>
      </Panel>
      {logOpen && (
        <Modal title="最近运行日志" onClose={() => setLogOpen(false)} width={900}>
          {logLoading ? (
            <div className="form-hint">读取中…</div>
          ) : logMissing ? (
            <Empty text="还没有日志" hint="启动、导入、出错时会自动写入，先操作一下再来看" />
          ) : (
            <pre
              className="mono"
              style={{
                margin: 0,
                maxHeight: '58vh',
                overflow: 'auto',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-all',
                fontSize: 12,
                lineHeight: 1.6,
                color: 'var(--text)'
              }}
            >
              {logText}
            </pre>
          )}
          <div className="form-hint" style={{ marginTop: 10 }}>
            只显示最近 300 行；完整日志按天保存在数据目录的 logs 文件夹里。
          </div>
        </Modal>
      )}
      {licOpen && (
        <Modal title="第三方组件与许可" onClose={() => setLicOpen(false)} width={760}>
          <div className="form-hint">
            共 {(licenses as any).total} 个组件随应用分发。许可分布：
            {Object.entries((licenses as any).distribution).map(([k, v]) => ` ${k} × ${v}`).join(' ·')}
            。全部为宽松许可（MIT / ISC / Apache-2.0 / BSD），<b>不含 GPL / AGPL / LGPL / MPL 等传染性许可</b>。
            各组件原始 LICENSE 文本随应用一同分发。
          </div>
          {(licenses as any).groups.map((g: any) => (
            <div key={g.id} className="lic-group">
              <div className="lic-group-title">
                {g.label} · {g.packages.length} 个
              </div>
              {g.note && <div className="form-hint">{g.note}</div>}
              <table className="lic-table">
                <thead>
                  <tr>
                    <th>组件</th>
                    <th>版本</th>
                    <th>许可</th>
                  </tr>
                </thead>
                <tbody>
                  {g.packages.map((p: any) => (
                    <tr key={p.name}>
                      <td className="mono">{p.name}</td>
                      <td className="mono">{p.version}</td>
                      <td>{p.license}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
          <div className="form-hint" style={{ marginTop: 10 }}>
            另有 Electron（MIT）与 Chromium / Node.js 及其第三方组件（BSD-3-Clause 等），
            其完整声明位于程序目录下的 LICENSE.electron.txt 与 LICENSES.chromium.html。
          </div>
        </Modal>
      )}
    </>
  )
}
