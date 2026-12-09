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
    plugins: [react()],
    server: {
      proxy: {
        '/api/v1': apiProxyTarget,
        '/socket.io': { target: apiProxyTarget, ws: true },
      },
    },
  }
})
