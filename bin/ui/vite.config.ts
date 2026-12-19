import { fileURLToPath, URL } from 'node:url'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import ui from '@nuxt/ui/vite'
import vueDevTools from 'vite-plugin-vue-devtools'

function getAgentSessionToken(): string | undefined {
  const userId = process.getuid?.()
  if (userId !== undefined) {
    try {
      const runtimeDirectory = process.env.XDG_RUNTIME_DIR ?? '/tmp'
      const token = readFileSync(
        join(runtimeDirectory, `backtesting-agent-${userId}`, 'session-token'),
        'utf8',
      ).trim()
      if (token) return token
    } catch {
      // Fall back to an explicitly configured development token below.
    }
  }
  const configuredToken = process.env.AGENT_SESSION_TOKEN?.trim()
  return configuredToken || undefined
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    vue(),
    ui({ router: false }),
   // vueDevTools(),
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      '@backtest-chart': fileURLToPath(
        new URL('../engine/src/indicators/catalog.ts', import.meta.url),
      ),
      '@open-charts/visual': fileURLToPath(
        new URL('../open-charts/visual/index.js', import.meta.url),
      ),
      'open-charts/style.css': fileURLToPath(
        new URL('../open-charts/styles/chart.css', import.meta.url),
      ),
      '@aggregator': fileURLToPath(new URL('../engine/src/aggregator', import.meta.url)),
      'open-charts': fileURLToPath(new URL('../open-charts/src/index.ts', import.meta.url)),
    },
  },
  server: {
    proxy: {
      '/master': {
        target: process.env.MASTER_URL ?? 'http://127.0.0.1:3000',
        changeOrigin: true,
        ws: true,
      },
      '/workspace': {
        target: process.env.WORKSPACE_URL ?? 'http://127.0.0.1:3101',
        changeOrigin: true,
      },
      '/agent': {
        target: process.env.AGENT_URL ?? 'http://127.0.0.1:3200',
        changeOrigin: true,
        configure(proxy) {
          proxy.on('proxyReq', (proxyRequest) => {
            const token = getAgentSessionToken()
            if (token) {
              proxyRequest.setHeader('authorization', `Bearer ${token}`)
            } else {
              proxyRequest.removeHeader('authorization')
            }
          })
        },
      },
    },
    fs: {
      allow: [fileURLToPath(new URL('..', import.meta.url))],
    },
  },
})
