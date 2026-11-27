import { app, BrowserWindow, dialog, globalShortcut, nativeTheme, shell } from 'electron'
import { join } from 'path'
import fs from 'fs'
import { registerIpc } from './ipc'
import { registerIpc2 } from './ipc2'
import { getDb, closeDb } from './db'
import { DATA_DIR, ensureDirs, readConfig } from './config'
import { startAutoSnapshots, stopAutoSnapshots, recoverFromLatestSnapshot } from './backup'
import { initQuickHotkey, setQuickHandler } from './hotkeys'
import { logLine, openLogFile } from './logger'

/** 应用标识：任务管理器 / 通知中心 / 单实例锁都读它 */
const APP_NAME = '知脉'
const APP_ID = 'com.zhimai.desktop'

app.setName(APP_NAME)
if (process.platform === 'win32') app.setAppUserModelId(APP_ID)

// 数据目录在 config 里解析（可在设置里换盘），这里只是把 Electron 自己的缓存也放进去
app.setPath('userData', DATA_DIR)
// 便携数据目录被换掉时，Chromium 的缓存目录跟着走
try {
  app.setPath('sessionData', join(DATA_DIR, 'session'))
} catch {
  /* 老版本 Electron 没有这个 API */
}
app.commandLine.appendSwitch('disable-features', 'HardwareMediaKeyHandling')

// 打包后的 知脉.exe 不接受命令行参数，所以 GPU 相关的兜底必须写在代码里：
// 机器没有可用显卡时，Chromium 会反复拉起 GPU 进程并崩溃，最后 FATAL 把整个程序带走。
// 光 appendSwitch('disable-gpu') 不够——它只关硬件加速，GPU 进程照样会起、照样崩。
// in-process-gpu 让 GPU 工作并入主进程，不再单独 fork，才不会拖垮界面。
if (!process.argv.includes('--enable-gpu')) {
  app.commandLine.appendSwitch('in-process-gpu')
  app.commandLine.appendSwitch('disable-gpu')
  app.commandLine.appendSwitch('disable-gpu-compositing')
  app.commandLine.appendSwitch('disable-software-rasterizer')
  app.disableHardwareAcceleration()
}

let mainWindow: BrowserWindow | null = null
let quickWindow: BrowserWindow | null = null
let quitting = false

function writeCrash(tag: string, err: unknown): void {
  const text = err instanceof Error ? `${err.message}\n${err.stack || ''}` : String(err)
  logLine('error', `${tag}: ${text}`)
}
process.on('uncaughtException', (err) => {
  console.error('[main] uncaughtException', err)
  writeCrash('uncaughtException', err)
})
process.on('unhandledRejection', (err) => {
  console.error('[main] unhandledRejection', err)
  writeCrash('unhandledRejection', err)
})

/**
 * 单实例：拿不到锁就立刻退出，并把已有窗口顶到前面。
 *
 * 旧实现拿不到锁会先删 lockfile 再试一次，仍失败还继续以独立实例运行——
 * 结果是用户双击两次就有两个进程同时写同一个 sqlite，轻则 SQLITE_BUSY，
 * 重则删除安装目录时提示「文件夹正在使用」。这里不再有任何「继续运行」的分支。
 */
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
  process.exit(0)
}

app.on('second-instance', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  }
  if (quickWindow && !quickWindow.isDestroyed() && quickWindow.isVisible()) {
    quickWindow.focus()
  }
})

const preloadPath = (): string => join(__dirname, '../preload/index.js')

function loadRenderer(win: BrowserWindow, hash: string): void {
  if (process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(`${process.env['ELECTRON_RENDERER_URL']}#${hash}`)
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'), { hash })
  }
}

/** 固定窗口尺寸：不给拖边、不给最大化，所有页面按 1240×698 排版 */
const WIN_W = 1240
const WIN_H = 752

function createWindow(): void {
  ensureDirs()
  const cfg = readConfig()
  nativeTheme.themeSource = cfg.theme === 'wallpaper' ? 'system' : (cfg.theme as any)

  mainWindow = new BrowserWindow({
    width: WIN_W,
    height: WIN_H,
    // 小窗尺寸固定（拖边框拖不动），但允许最大化 / F11 全屏，铺满屏幕时排版自适应。
    minWidth: 1100,
    minHeight: 620,
    resizable: false,
    maximizable: true,
    fullscreenable: true,
    show: false,
    frame: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#191C21' : '#FFFFFF',
    title: APP_NAME,
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false
    }
  })

  // 全屏时按 Esc 退出（无边框窗口默认不会自己处理）；F11 由渲染层统一处理，避免双触发
  mainWindow.webContents.on('before-input-event', (_e, input) => {
    if (input.type !== 'keyDown' || !mainWindow) return
    if (input.key === 'Escape' && mainWindow.isFullScreen()) {
      mainWindow.setFullScreen(false)
    }
  })

  mainWindow.on('ready-to-show', () => mainWindow?.show())

  mainWindow.webContents.on('did-fail-load', (_e, code, desc) => {
    logLine('warn', `did-fail-load ${code} ${desc}`)
  })
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    logLine('error', `render-process-gone ${JSON.stringify(details)}`)
  })

  mainWindow.on('closed', () => {
    mainWindow = null
    // 关主窗口 = 退出整个应用。
    // 之前快捷收集窗是个独立的 alwaysOnTop 窗口，主窗口关掉后它还活着，
    // window-all-closed 不触发、进程就一直挂在后台（用户看到的「残留很多后台」
    // 以及删安装目录时的「文件夹正在使用」都是它）。
    if (quickWindow && !quickWindow.isDestroyed()) quickWindow.destroy()
    quickWindow = null
    app.quit()
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })

  mainWindow.webContents.on('will-navigate', (event, url) => {
    const dev = process.env['ELECTRON_RENDERER_URL']
    if (dev && url.startsWith(dev)) return
    if (url.startsWith('file://')) return
    event.preventDefault()
  })

  loadRenderer(mainWindow, `theme=${cfg.theme}`)

  nativeTheme.on('updated', () => {
    mainWindow?.webContents.send('theme:changed', nativeTheme.shouldUseDarkColors ? 'dark' : 'light')
  })
}

/**
 * 全局快捷键唤出的快捷收集窗。
 *
 * 关键：不再监听 blur 自动隐藏——用户按热键唤出后要切窗口去复制一段原文再粘贴回来，
 * 一切走焦点窗口就消失，等于这个功能没法用。现在只认三件事：Esc、点右上角关闭、再按一次热键。
 */
function createQuickWindow(): BrowserWindow {
  const cfg = readConfig()
  const win = new BrowserWindow({
    width: 720,
    height: 560,
    show: false,
    frame: false,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    fullscreenable: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1D2027' : '#F1F2F5',
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false
    }
  })
  win.on('closed', () => {
    quickWindow = null
  })
  loadRenderer(win, `quick=1&theme=${cfg.theme}`)
  return win
}

function showQuick(): void {
  if (!quickWindow || quickWindow.isDestroyed()) {
    quickWindow = createQuickWindow()
    quickWindow.once('ready-to-show', () => {
      quickWindow?.show()
      quickWindow?.focus()
    })
    return
  }
  const win = quickWindow
  win.show()
  win.focus()
  win.webContents.send('quick:focus')
}

function toggleQuick(): void {
  if (quickWindow && !quickWindow.isDestroyed() && quickWindow.isVisible()) {
    quickWindow.hide()
    return
  }
  showQuick()
}

/** 退出前把两个窗口和数据库都收干净，避免任务管理器里留一堆 Electron 子进程 */
function shutdown(): void {
  if (quitting) return
  quitting = true
  try {
    stopAutoSnapshots()
  } catch {
    /* ignore */
  }
  try {
    globalShortcut.unregisterAll()
  } catch {
    /* ignore */
  }
  try {
    quickWindow?.destroy()
    quickWindow = null
  } catch {
    /* ignore */
  }
  try {
    closeDb()
  } catch {
    /* ignore */
  }
  logLine('info', 'bye')
}

app.whenReady().then(() => {
  logLine('info', `ready v${app.getVersion()} data=${DATA_DIR}`)
  ensureDirs()
  try {
    getDb()
  } catch (err) {
    logLine('error', `数据库打开失败 ${String(err)}`)
    const r = recoverFromLatestSnapshot()
    if (r.ok) {
      dialog.showMessageBox({
        type: 'warning',
        title: '数据已自动恢复',
        message: '数据库文件损坏，已用最近的快照恢复。',
        detail: `恢复自：${r.from}\n损坏文件已保留：${r.broken}`
      })
    } else {
      dialog.showErrorBox(
        '数据库无法打开',
        `${r.message || '未知错误'}\n\n数据目录：${DATA_DIR}\n可以手动把 snapshots 目录里的快照复制成 db.sqlite 再启动。`
      )
      app.exit(1)
      return
    }
  }
  registerIpc(() => mainWindow)
  registerIpc2({
    toggle: toggleQuick,
    hide: () => quickWindow?.hide(),
    show: showQuick
  })
  createWindow()
  startAutoSnapshots()

  setQuickHandler(toggleQuick)
  const hk = initQuickHotkey()
  if (!hk.ok) logLine('warn', `hotkey: ${hk.message || '注册失败'}`)

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// 主窗口关掉就等于退出：快捷收集窗、离屏缩略图窗都必须一起销毁。
app.on('before-quit', shutdown)
app.on('will-quit', shutdown)
app.on('window-all-closed', () => {
  shutdown()
  app.quit()
})

export { openLogFile }
