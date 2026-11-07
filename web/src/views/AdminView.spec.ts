import { mount, flushPromises } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
vi.mock('@/session', () => ({ session: { canAdmin: () => true, state: { user: { id: 'admin' } }, invalidate: vi.fn() }, announceSessionChange: vi.fn() }))
import AdminView from './AdminView.vue'
afterEach(() => vi.unstubAllGlobals())
it('edits account name, role and enabled state, and resets its password separately', async () => {
  let user = { id: 'bob', username: 'bob', isAdmin: false, isEnabled: true, isLegacyOwner: false }
  const fetcher = vi.fn(async (path: string, init: RequestInit) => {
    if (init.method === 'PUT') { user = { ...user, ...JSON.parse(init.body as string) }; return new Response(JSON.stringify(user)) }
    if (path.endsWith('/password')) return new Response(null, { status: 204 })
    return new Response(JSON.stringify([user]))
  })
  vi.stubGlobal('fetch', fetcher)
  const wrapper = mount(AdminView, { global: { stubs: ['RouterLink'] } })
  await flushPromises()
  await wrapper.get('#username-bob').setValue('robert')
  await wrapper.get('#admin-bob').setValue(true)
  await wrapper.get('#enabled-bob').setValue(false)
  await wrapper.get('form[data-edit="bob"]').trigger('submit')
  await flushPromises()
  const put = fetcher.mock.calls.find(([, init]) => init.method === 'PUT')!
  expect(put[0]).toBe('/api/admin/users/bob')
  expect(JSON.parse(put[1].body as string)).toEqual({ username: 'robert', isAdmin: true, isEnabled: false })
  expect(wrapper.text()).toContain('Disabled')
  await wrapper.get('#password-bob').setValue('another long password')
  await wrapper.get('form[data-password="bob"]').trigger('submit')
  await flushPromises()
  const reset = fetcher.mock.calls.find(([path]) => path.endsWith('/password'))!
  expect(JSON.parse(reset[1].body as string)).toEqual({ password: 'another long password' })
  expect((wrapper.get('#password-bob').element as HTMLInputElement).value).toBe('')
  wrapper.unmount()
})
it('creates an account with an explicit admin flag, clears password and reloads users', async () => {
  const created = { id: 'bob', username: 'bob', isAdmin: false, isEnabled: true, isLegacyOwner: false }
  let users: typeof created[] = []
  const fetcher = vi.fn(async (_path: string, init: RequestInit) => {
    if (init.method === 'POST') { users = [created]; return new Response(JSON.stringify(created), { status: 201 }) }
    return new Response(JSON.stringify(users))
  })
  vi.stubGlobal('fetch', fetcher)
  const wrapper = mount(AdminView, { global: { stubs: ['RouterLink'] } })
  await flushPromises()
  await wrapper.get('#create-username').setValue('bob')
  await wrapper.get('#create-password').setValue('a long test password')
  await wrapper.get('form[data-create]').trigger('submit')
  await flushPromises()
  const post = fetcher.mock.calls.find(([, init]) => init.method === 'POST')!
  expect(JSON.parse(post[1].body as string)).toEqual({ username: 'bob', password: 'a long test password', isAdmin: false })
  expect(wrapper.text()).toContain('bob')
  expect((wrapper.get('#create-password').element as HTMLInputElement).value).toBe('')
  expect(fetcher.mock.calls.filter(([, init]) => init.method === 'GET')).toHaveLength(2)
  wrapper.unmount()
})
it('shows server field validation failures', async () => {
  vi.stubGlobal('fetch', async (_path: string, init: RequestInit) => init.method === 'GET'
    ? new Response('[]')
    : new Response(JSON.stringify({ title: 'Validation failed', errors: { username: ['Username is already in use.'] } }), { status: 400 }))
  const wrapper = mount(AdminView, { global: { stubs: ['RouterLink'] } })
  await flushPromises()
  await wrapper.get('#create-username').setValue('bob')
  await wrapper.get('#create-password').setValue('a long test password')
  await wrapper.get('form[data-create]').trigger('submit')
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toContain('Username is already in use.')
  wrapper.unmount()
})
