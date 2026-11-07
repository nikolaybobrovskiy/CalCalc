import { createMemoryHistory, createRouter } from 'vue-router'
import { expect, it, vi } from 'vitest'
vi.mock('@/session', () => ({ session: { boot: async () => undefined, canAdmin: () => false } }))
import { routes } from './router'
it('redirects a non-admin or offline account away from /admin', async () => {
  const router = createRouter({ history: createMemoryHistory(), routes })
  await router.push('/admin')
  expect(router.currentRoute.value.path).toBe('/')
  expect(routes.some((route) => route.path === '/admin')).toBe(true)
})
