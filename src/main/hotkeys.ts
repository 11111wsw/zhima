import { globalShortcut } from 'electron'
import { readConfig, writeConfig } from './config'

export const DEFAULT_QUICK_HOTKEY = 'Control+Alt+M'

let currentAccel = ''
let handler: (() => void) | null = null

export function setQuickHandler(fn: () => void): void {
  handler = fn
}

/** 只接受带修饰键的组合，避免把 F5 这种系统键抢走 */
export function isReasonableAccel(accel: string): boolean {
  if (!accel) return false
  const parts = accel.split('+')
  const hasModifier = parts.some((p) => ['Control', 'Alt', 'Shift', 'Meta', 'CommandOrControl'].includes(p))
  const key = parts[parts.length - 1]
  if (!hasModifier) return false
  return /^([A-Z0-9]|F([1-9]|1[0-9]|2[0-4]))$/.test(key)
}

/** 换绑全局热键：占用了就回滚到旧值，并如实告诉用户 */
export function applyQuickHotkey(accel: string): { ok: boolean; hotkey: string; message?: string } {
  const next = (accel || '').trim()
  if (!isReasonableAccel(next)) {
    return { ok: false, hotkey: currentAccel, message: '需要至少一个修饰键（Ctrl / Alt / Shift）+ 字母或数字' }
  }
  if (currentAccel) globalShortcut.unregister(currentAccel)
  let ok = false
  try {
    ok = globalShortcut.register(next, () => handler?.())
  } catch {
    ok = false
  }
  if (!ok) {
    if (currentAccel) {
      try {
        globalShortcut.register(currentAccel, () => handler?.())
      } catch {
        /* 旧键也注册不回来时只能放弃 */
      }
    }
    return { ok: false, hotkey: currentAccel, message: '这个组合已被其它程序占用，换一个试试' }
  }
  currentAccel = next
  const cfg = readConfig()
  writeConfig({ hotkeys: { ...(cfg.hotkeys || {}), quickCapture: next } })
  return { ok: true, hotkey: next }
}

export function initQuickHotkey(): { ok: boolean; hotkey: string; message?: string } {
  const cfg = readConfig()
  const accel = cfg.hotkeys?.quickCapture || DEFAULT_QUICK_HOTKEY
  return applyQuickHotkey(accel)
}

export function currentQuickHotkey(): string {
  return currentAccel || DEFAULT_QUICK_HOTKEY
}
