import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import { installTrialWorkspace } from './trial.js'
import { hydrateLargeStorage } from './lib/storage.js'
import { hydratePendingSyncQueue } from './lib/sync.js'

// A trial's storage namespace must be in place BEFORE App.jsx (and therefore
// Firebase) is evaluated, so every localStorage consumer in the app sees the
// same isolated workspace. Static imports are hoisted, so App is pulled in
// dynamically after the swap.
installTrialWorkspace()

// Recover large local data before App reads synchronous storage values.
Promise.all([hydrateLargeStorage(), hydratePendingSyncQueue()])
  .catch((error) => console.error('[Startup] Local recovery initialization failed:', error))
  .finally(() => import('./App.jsx').then(({ default: App }) => {
    createRoot(document.getElementById('root')).render(
      <StrictMode>
        <App />
      </StrictMode>,
    )
  }))
