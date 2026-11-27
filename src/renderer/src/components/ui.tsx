import React from 'react'
import { Search, X } from 'lucide-react'

export function Panel(props: {
  title?: React.ReactNode
  actions?: React.ReactNode
  children: React.ReactNode
  style?: React.CSSProperties
  className?: string
}) {
  return (
    <section className={`panel ${props.className || ''}`} style={props.style}>
      {(props.title || props.actions) && (
        <div className="panel-head">
          <div className="panel-title">{props.title}</div>
          {props.actions && <div className="panel-actions">{props.actions}</div>}
        </div>
      )}
      {props.children}
    </section>
  )
}

export function Btn(props: {
  children: React.ReactNode
  onClick?: (e: React.MouseEvent) => void
  variant?: 'default' | 'primary' | 'ghost' | 'danger'
  disabled?: boolean
  title?: string
  style?: React.CSSProperties
}) {
  const cls = ['btn', props.variant && props.variant !== 'default' ? props.variant : ''].join(' ')
  return (
    <button
      className={cls}
      onClick={props.onClick}
      disabled={props.disabled}
      title={props.title}
      style={props.style}
    >
      {props.children}
    </button>
  )
}

export function IconBtn(props: {
  children: React.ReactNode
  onClick?: (e: React.MouseEvent) => void
  title?: string
}) {
  return (
    <button className="icon-btn" onClick={props.onClick} title={props.title}>
      {props.children}
    </button>
  )
}

export function SearchBox(props: {
  value: string
  onChange: (v: string) => void
  placeholder?: string
  onKeyDown?: (e: React.KeyboardEvent) => void
}) {
  return (
    <div className="search">
      <Search size={17} strokeWidth={1.5} />
      <input
        value={props.value}
        placeholder={props.placeholder || '搜索…'}
        onChange={(e) => props.onChange(e.target.value)}
        onKeyDown={props.onKeyDown}
      />
      {props.value && (
        <button className="icon-btn" style={{ width: 22, height: 22 }} onClick={() => props.onChange('')}>
          <X size={14} strokeWidth={1.5} />
        </button>
      )}
    </div>
  )
}

export function Modal(props: {
  title: string
  children: React.ReactNode
  footer?: React.ReactNode
  onClose: () => void
  width?: number
}) {
  return (
    <div className="modal-mask" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <div className="modal" style={props.width ? { width: props.width } : undefined}>
        <div className="modal-title">{props.title}</div>
        {/* 内容区独立滚动：清单、快照这类长内容不会把弹窗撑出屏幕 */}
        <div className="modal-body">{props.children}</div>
        {props.footer && <div className="modal-foot">{props.footer}</div>}
      </div>
    </div>
  )
}

export function Empty(props: { text: string; hint?: string; action?: React.ReactNode }) {
  return (
    <div className="empty">
      <div>{props.text}</div>
      {props.hint && <div style={{ fontSize: 12 }}>{props.hint}</div>}
      {props.action}
    </div>
  )
}

export function Segmented<T extends string>(props: {
  value: T
  options: { value: T; label: string }[]
  onChange: (v: T) => void
}) {
  return (
    <div className="segmented">
      {props.options.map((o) => (
        <button
          key={o.value}
          className={o.value === props.value ? 'active' : ''}
          onClick={() => props.onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

export interface ToastItem {
  id: number
  text: string
  type: 'info' | 'error'
}

export function ToastStack(props: { items: ToastItem[] }) {
  return (
    <div className="toast-stack">
      {props.items.map((t) => (
        <div key={t.id} className={`toast ${t.type === 'error' ? 'error' : ''}`}>
          {t.text}
        </div>
      ))}
    </div>
  )
}
