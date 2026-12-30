import { fileURLToPath, URL } from 'node:url'

import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import ui from '@nuxt/ui/vite'
import vueDevTools from 'vite-plugin-vue-devtools'

const userServiceUrl = process.env.INDICATOR_USER_URL ?? 'http://127.0.0.1:3002'
const indicatorsServiceUrl = process.env.INDICATORS_URL ?? 'http://127.0.0.1:3003'

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    vue(),
    ui({ router: false })
  ],
  server: {
    proxy: {
      '/api/agent': 'http://127.0.0.1:3001',
      '/api/user': userServiceUrl,
      '/api/indicator-lab/indicators': indicatorsServiceUrl,
      '/api': 'http://127.0.0.1:4174',
    },
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
})
