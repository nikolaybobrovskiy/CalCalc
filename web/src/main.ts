import { createApp } from 'vue'
import App from './App.vue'
import { installSessionEvents, session } from './session'
import { router } from './router'
import './styles/base.css'

createApp(App).use(router).mount('#app')
installSessionEvents()
void session.boot()
