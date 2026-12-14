import react from '@vitejs/plugin-react'
import { resolve } from 'node:path'
import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ mode }) => {
  const clientEnv = loadEnv(mode, process.cwd(), '')
  const workspaceEnv = loadEnv(mode, resolve(process.cwd(), '..'), '')
  const env = { ...workspaceEnv, ...clientEnv }
  const apiProxyTarget =
    env.API_PROXY_TARGET || `http://localhost:${env.PORT || '4000'}`

  return {
    plugins: [
      react(),
      {
        name: 'shiphub-login-key',
        apply: 'serve',
        async transformIndexHtml() {
          // Vite serves the HTML in development, so forward the API's public key in that response.
          const response = await fetch(new URL('/', apiProxyTarget), {
            method: 'HEAD',
            redirect: 'error',
            signal: AbortSignal.timeout(5000),
          }).catch(() => null)
          const key = response?.ok && response.headers.get('X-ShipHub-Login-Key')
          if (!key) return []
          return [{ tag: 'meta', attrs: { name: 'shiphub-login-key', content: key } }]
        },
      },
    ],
    server: {
      proxy: {
        '/api/v1': apiProxyTarget,
        '/socket.io': { target: apiProxyTarget, ws: true },
      },
    },
  }
})
