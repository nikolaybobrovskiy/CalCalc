import { createApp } from 'vue'
import App from './App.vue'
import { appSync } from './data/appSync'
import { router } from './router'
import './styles/base.css'

createApp(App).use(router).mount('#app')
appSync.start()
