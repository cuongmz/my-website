import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const allowedHosts = new Set(['localhost', '127.0.0.1'])
  if (env.APP_URL) allowedHosts.add(new URL(env.APP_URL).hostname)

  return {
    base: env.VITE_BASE_PATH || '/',
    plugins: [react()],
    server: {
      allowedHosts: [...allowedHosts],
      proxy: {
        '/api': 'http://127.0.0.1:8787',
      },
    },
  }
})
