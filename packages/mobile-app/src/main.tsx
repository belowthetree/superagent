import React from 'react'
import { createRoot } from 'react-dom/client'
import './styles.css'
import { App } from './App'
import { applyMobileTheme } from './theme'

// 首帧前同步写入默认主题 Token，避免无 Token 的 FOUC。
applyMobileTheme('system')

const rootEl = document.getElementById('root')
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  )
}
