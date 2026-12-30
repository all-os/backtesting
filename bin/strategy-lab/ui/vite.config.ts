import { fileURLToPath, URL } from 'node:url'

import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import ui from '@nuxt/ui/vite'
import vueDevTools from 'vite-plugin-vue-devtools'

const indicatorsServiceUrl = process.env.INDICATORS_URL ?? 'http://127.0.0.1:3003'

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    {
      name: 'shared-typography-theme',
      enforce: 'pre',
      transform(source, id) {
        if (!id.replaceAll('\\', '/').includes('/shared/theme/typography.css')) return

        // Keep shared typography tokens available as CSS variables for custom and portal-rendered UI.
        return source.replace('@theme {', ':root {')
      },
    },
    vue(),
    ui({ router: false }),
    vueDevTools(),
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    proxy: {
      '/api/indicator-lab/indicators': {
        target: indicatorsServiceUrl,
        changeOrigin: true,
      },
      '/api': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: true,
      },
    },
  },
})
