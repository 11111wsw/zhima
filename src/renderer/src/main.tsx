import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import QuickCapture from './views/QuickCapture'
import './app.css'

const isQuick = window.location.hash.includes('quick=1')

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>{isQuick ? <QuickCapture /> : <App />}</React.StrictMode>
)
