import { createApp } from 'vue'
import App from './App.vue'
import { initCalCalcCore } from './core'
import { installSessionEvents, session } from './session'
import { router } from './router'
import './styles/base.css'
import './styles/themes/peach.css'
import './styles/themes/terminal.css'
import './styles/themes/violet-oled.css'
import './styles/themes/ocean.css'
import './styles/themes/paper.css'
import './styles/themes/sunset-card.css'
import { initializeTheme } from './theme'
import { initializeLocale } from './locale'

initializeTheme()
initializeLocale()

void initCalCalcCore().then(() => {
  createApp(App).use(router).mount('#app')
  installSessionEvents()
  void session.boot()
})
