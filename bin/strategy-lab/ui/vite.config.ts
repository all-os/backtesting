import { fileURLToPath, URL } from 'node:url'

import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import vueDevTools from 'vite-plugin-vue-devtools'

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    {
      name: 'shared-typography-theme',
      enforce: 'pre',
      transform(source, id) {
        if (!id.replaceAll('\\', '/').includes('/shared/theme/typography.css')) return

        // This Vite app does not use Tailwind, so expose the shared @theme tokens as CSS variables.
        return source.replace('@theme {', ':root {')
      },
    },
    vue(),
    vueDevTools(),
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: true,
      },
    },
  },
})
