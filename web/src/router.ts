import { createRouter, createWebHistory } from 'vue-router'
import DayView from './views/DayView.vue'

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', name: 'today', component: DayView },
    { path: '/day/:date', name: 'day', component: DayView },
    { path: '/add', name: 'add', component: () => import('./views/AddView.vue') },
    { path: '/quick/:id?', name: 'quick', component: () => import('./views/QuickEntryView.vue') },
    { path: '/food/:id', name: 'food', component: () => import('./views/FoodEditView.vue') },
    { path: '/entry/:id', name: 'entry', component: () => import('./views/EntryEditView.vue') },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
})
