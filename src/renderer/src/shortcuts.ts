/**
 * 可配置快捷键：把「动作」映射到键位，存进 config.shortcuts。
 * 统一用 accel 字符串（如 'Z' / 'Space' / 'ArrowLeft' / 'Ctrl+D'）。
 */

export type ShortcutKey =
  | 'reveal'
  | 'rateAgain'
  | 'rateHard'
  | 'rateGood'
  | 'rateEasy'
  | 'prevCard'
  | 'nextCard'
  | 'examNext'
  | 'triageKeep'
  | 'triageTrash'
  | 'triageEdit'
  | 'triageSource'
  | 'triageLater'
  | 'triageUndo'

export const SHORTCUT_DEFAULTS: Record<ShortcutKey, string> = {
  reveal: 'Space',
  rateAgain: 'Z',
  rateHard: 'X',
  rateGood: 'C',
  rateEasy: 'V',
  prevCard: 'ArrowLeft',
  nextCard: 'ArrowRight',
  examNext: 'Enter',
  triageKeep: 'Space',
  triageTrash: 'X',
  triageEdit: 'E',
  triageSource: 'S',
  triageLater: 'D',
  triageUndo: 'U'
}

export const SHORTCUT_LABELS: { key: ShortcutKey; where: string; label: string }[] = [
  { key: 'reveal', where: '复习', label: '揭晓答案' },
  { key: 'rateAgain', where: '复习', label: '评分：忘记' },
  { key: 'rateHard', where: '复习', label: '评分：困难' },
  { key: 'rateGood', where: '复习', label: '评分：一般' },
  { key: 'rateEasy', where: '复习', label: '评分：简单' },
  { key: 'prevCard', where: '复习', label: '上一张' },
  { key: 'nextCard', where: '复习', label: '下一张' },
  { key: 'examNext', where: '考一遍', label: '下一题' },
  { key: 'triageKeep', where: '过审台', label: '保留' },
  { key: 'triageTrash', where: '过审台', label: '删除' },
  { key: 'triageEdit', where: '过审台', label: '编辑' },
  { key: 'triageSource', where: '过审台', label: '看原文' },
  { key: 'triageLater', where: '过审台', label: '稍后' },
  { key: 'triageUndo', where: '过审台', label: '撤销' }
]

export function resolveShortcuts(raw?: Record<string, string> | null): Record<ShortcutKey, string> {
  return { ...SHORTCUT_DEFAULTS, ...(raw || {}) } as Record<ShortcutKey, string>
}

/** 判断一次按键是否命中某个 accel */
export function matchAccel(e: KeyboardEvent, accel: string): boolean {
  const a = (accel || '').trim()
  if (!a) return false
  const parts = a.split('+').map((x) => x.trim().toLowerCase())
  const key = parts[parts.length - 1]
  const needCtrl = parts.includes('ctrl') || parts.includes('control')
  const needAlt = parts.includes('alt')
  const needShift = parts.includes('shift')
  if (needCtrl !== (e.ctrlKey || e.metaKey)) return false
  if (needAlt !== e.altKey) return false
  if (needShift !== e.shiftKey) return false

  if (key === 'space') return e.code === 'Space'
  if (key === 'arrowleft') return e.key === 'ArrowLeft'
  if (key === 'arrowright') return e.key === 'ArrowRight'
  if (key === 'arrowup') return e.key === 'ArrowUp'
  if (key === 'arrowdown') return e.key === 'ArrowDown'
  if (key === 'enter') return e.key === 'Enter'
  if (key === 'esc' || key === 'escape') return e.key === 'Escape'
  return e.key.toLowerCase() === key
}

/** 录制：把 KeyboardEvent 转成 accel 字符串 */
export function accelFromEvent(e: KeyboardEvent): string | null {
  const mods: string[] = []
  if (e.ctrlKey || e.metaKey) mods.push('Ctrl')
  if (e.altKey) mods.push('Alt')
  if (e.shiftKey) mods.push('Shift')
  const k = e.key
  if (['Control', 'Alt', 'Shift', 'Meta'].includes(k)) return null
  let name = k
  if (e.code === 'Space') name = 'Space'
  else if (k.length === 1) name = k.toUpperCase()
  else name = k
  return [...mods, name].join('+')
}

/** 显示用：把 accel 变成好看的标签 */
export function prettyAccel(accel: string): string {
  if (!accel) return '未设置'
  return accel
    .replace(/Space/g, '空格')
    .replace(/ArrowLeft/g, '←')
    .replace(/ArrowRight/g, '→')
    .replace(/ArrowUp/g, '↑')
    .replace(/ArrowDown/g, '↓')
    .replace(/Enter/g, 'Enter')
    .replace(/Escape/g, 'Esc')
}
