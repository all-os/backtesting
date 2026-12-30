import { createApp } from 'vue'
import { createPinia } from 'pinia'
import ui from '@nuxt/ui/vue-plugin'
import '@xyflow/vue/dist/style.css'
import '@xyflow/vue/dist/base.css'
import '../../../shared/theme/typography.css'
import './style.css'
import App from './App.vue'

const app = createApp(App)

app.use(createPinia())
app.use(ui, { router: false })

app.mount('#app')
