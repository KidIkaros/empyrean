import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import './vendor/sakuga-core.js'
import App from './App.tsx'
import { installSakuga } from './lib/sakuga'

installSakuga()
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
