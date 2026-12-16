import { createApp } from 'vue'
import { createPinia } from 'pinia'
import ui from '@nuxt/ui/vue-plugin'
import App from './App.vue'
import './assets/main.css'
import './assets/chart.css'

createApp(App).use(createPinia()).use(ui).mount('#app')
