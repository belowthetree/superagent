import React from 'react'
import { createRoot } from 'react-dom/client'
import 'katex/dist/katex.min.css'
import './styles.css'
import { createClientKernel } from './client-kernel'
import { App } from './App'

const kernel = createClientKernel()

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
