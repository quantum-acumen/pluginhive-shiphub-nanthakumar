import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { AuthProvider } from './auth/AuthProvider'
import ErrorBoundary from './components/common/ErrorBoundary'

createRoot(document.getElementById('root')!, {
  onCaughtError: () => console.error('A ShipHub component could not render.'),
}).render(
  <StrictMode>
    <ErrorBoundary title="ShipHub could not load." reload>
      <AuthProvider>
        <App />
      </AuthProvider>
    </ErrorBoundary>
  </StrictMode>,
)
