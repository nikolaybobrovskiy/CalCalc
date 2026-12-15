import { createRouter, createWebHistory, type RouteRecordRaw } from 'vue-router'
import DayView from './views/DayView.vue'
import { session } from './session'

declare module 'vue-router' {
  interface RouteMeta {
    /** The screen edits one item: another item gets a new screen (see ScreenView). */
    oneItem?: boolean
  }
}

export const routes: RouteRecordRaw[] = [
  { path: '/', name: 'today', component: DayView },
  { path: '/day/:date', name: 'day', component: DayView },
  { path: '/add', name: 'add', component: () => import('./views/AddView.vue') },
  { path: '/quick/:id?', name: 'quick', component: () => import('./views/QuickEntryView.vue'), meta: { oneItem: true } },
  { path: '/food/:id', name: 'food', component: () => import('./views/FoodEditView.vue'), meta: { oneItem: true } },
  { path: '/entry/:id', name: 'entry', component: () => import('./views/EntryEditView.vue'), meta: { oneItem: true } },
  { path: '/goal', name: 'goal', component: () => import('./views/CalorieGoalView.vue') },
  { path: '/admin', name: 'admin', component: () => import('./views/AdminView.vue'), beforeEnter: async () => {
    await session.boot()
    return session.canAdmin() ? true : '/'
  } },
  { path: '/:pathMatch(.*)*', redirect: '/' },
]

export const router = createRouter({
  history: createWebHistory(),
  routes,
})
