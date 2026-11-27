import {
  AlertTriangle,
  BookOpen,
  Copy,
  FileUp,
  Home,
  Inbox,
  LibraryBig,
  Minus,
  Network,
  Search,
  Settings,
  Star,
  Square,
  X
} from 'lucide-react'
import type { View } from '../App'

export function TitleBar(props: { title: string; maximized: boolean }) {
  const api = window.api
  return (
    <div className="titlebar">
      <div className="titlebar-title">{props.title}</div>
      <div className="win-controls">
        <button className="win-btn" onClick={() => api.win.minimize()} title="最小化">
          <Minus size={15} strokeWidth={1.5} />
        </button>
        <button className="win-btn" onClick={() => api.win.maximize()} title="最大化">
          {props.maximized ? <Copy size={13} strokeWidth={1.5} /> : <Square size={13} strokeWidth={1.5} />}
        </button>
        <button className="win-btn close" onClick={() => api.win.close()} title="关闭">
          <X size={15} strokeWidth={1.5} />
        </button>
      </div>
    </div>
  )
}

const NAV_ITEMS: { key: View; label: string; icon: typeof Home }[] = [
  { key: 'home', label: '首页', icon: Home },
  { key: 'decks', label: '牌组', icon: LibraryBig },
  { key: 'favorites', label: '收藏', icon: Star },
  { key: 'inbox', label: '校验', icon: Inbox },
  { key: 'errors', label: '错题', icon: AlertTriangle },
  { key: 'import', label: '导入', icon: FileUp },
  { key: 'reader', label: '阅读', icon: BookOpen },
  { key: 'words', label: '查词', icon: Search },
  { key: 'mindmap', label: '导图', icon: Network }
]

export function SideNav(props: {
  view: View
  inboxCount?: number
  onChange: (v: View) => void
}) {
  return (
    <nav className="nav">
      {NAV_ITEMS.map((item) => {
        const Icon = item.icon
        return (
          <button
            key={item.key}
            className={`nav-item ${props.view === item.key ? 'active' : ''}`}
            onClick={() => props.onChange(item.key)}
          >
            <span className="nav-icon-wrap">
              <Icon size={22} strokeWidth={1.5} />
              {item.key === 'inbox' && (props.inboxCount ?? 0) > 0 && (
                <span className="nav-badge">{props.inboxCount}</span>
              )}
            </span>
            <span className="nav-label">{item.label}</span>
          </button>
        )
      })}
      <div className="nav-spacer" />
      <div className="nav-bottom">
        <button
          className={`nav-item ${props.view === 'settings' ? 'active' : ''}`}
          onClick={() => props.onChange('settings')}
        >
          <span className="nav-icon-wrap">
            <Settings size={22} strokeWidth={1.5} />
          </span>
          <span className="nav-label">设置</span>
        </button>
      </div>
    </nav>
  )
}
