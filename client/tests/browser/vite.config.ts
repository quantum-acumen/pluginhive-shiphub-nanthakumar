import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { generateKeyPairSync } from 'node:crypto'

const { publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 3072,
  publicKeyEncoding: { format: 'der', type: 'spki' },
  privateKeyEncoding: { format: 'der', type: 'pkcs8' },
})

export default defineConfig({
  envDir: false,
  define: { 'import.meta.env.VITE_API_BASE_URL': '""' },
  plugins: [
    react(),
    {
      name: 'shiphub-test-login-key',
      transformIndexHtml: () => [{
        tag: 'meta',
        attrs: { name: 'shiphub-login-key', content: publicKey.toString('base64') },
      }],
    },
  ],
})
