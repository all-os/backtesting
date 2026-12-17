import { createApp } from 'vue'
import { createPinia } from 'pinia'
import ui from '@nuxt/ui/vue-plugin'
import { applyUiColors } from '../../shared/theme/colors'
import App from './App.vue'
import './assets/main.css'
import './assets/chart.css'

applyUiColors()

createApp(App).use(createPinia()).use(ui).mount('#app')
