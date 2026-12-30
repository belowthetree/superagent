import React from 'react'
import { createRoot } from 'react-dom/client'
import './styles.css'
import { THEME_PRESETS } from '@superagent/shared'
import { createClientKernel } from './client-kernel'
import { applyThemeToDocument } from './compositor/theme-engine'
import { App } from './App'

const kernel = createClientKernel()

// 首帧前同步写入默认主题 Token：外观 Token 不再在 styles.css 里维护副本，
// 由 `@superagent/shared` 的预设作为唯一真源。
applyThemeToDocument(THEME_PRESETS['flat-light'], { animate: false })

const rootEl = document.getElementById('root')
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <App rpc={kernel.rpc} />
    </React.StrictMode>
  )
}

window.addEventListener('beforeunload', () => {
  void kernel.dispose()
})
