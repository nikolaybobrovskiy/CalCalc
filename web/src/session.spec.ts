import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeLocalDb, localAccountId } from '@/data/db'
vi.mock('@/data/appSync', () => ({ appSync: { start: vi.fn(), stop: vi.fn(), idle: async () => undefined } }))
import { appSync } from '@/data/appSync'
import { createSession } from './session'
const user = { id: '00000000-0000-4000-8000-000000000001', username: 'alice', isAdmin: true, isEnabled: true, isLegacyOwner: false }
beforeEach(async () => {
  await closeLocalDb()
  globalThis.indexedDB = new IDBFactory()
  localStorage.clear()
  vi.clearAllMocks()
})
afterEach(() => vi.unstubAllGlobals())
it('gates local data and sync until the server verifies the session', async () => {
  let finish!: (value: Response) => void
  vi.stubGlobal('fetch', () => new Promise<Response>((resolve) => { finish = resolve }))
  const session = createSession(vi.fn())
  const boot = session.boot()
  expect(session.state.ready).toBe(false)
  expect(appSync.start).not.toHaveBeenCalled()
  finish(new Response(JSON.stringify(user)))
  await boot
  expect(session.state.user).toEqual(user)
  expect(session.state.ready).toBe(true)
  expect(localAccountId()).toBe(user.id)
  expect(appSync.start).toHaveBeenCalledOnce()
})
it('never falls back to cached identity on 401', async () => {
  localStorage.setItem('calcalc.account', JSON.stringify(user))
  vi.stubGlobal('fetch', async () => new Response('{}', { status: 401 }))
  const session = createSession(vi.fn())
  await session.boot()
  expect(session.state.user).toBeNull()
  expect(localAccountId()).toBeNull()
  expect(appSync.start).not.toHaveBeenCalled()
  expect(localStorage.getItem('calcalc.account')).toBeNull()
})
it('allows a previously verified offline account without granting cached admin authorization', async () => {
  localStorage.setItem('calcalc.account', JSON.stringify(user))
  vi.stubGlobal('fetch', async () => { throw new TypeError('offline') })
  const session = createSession(vi.fn())
  await session.boot()
  expect(session.state.user?.id).toBe(user.id)
  expect(session.state.offline).toBe(true)
  expect(session.canAdmin()).toBe(false)
  expect(appSync.start).not.toHaveBeenCalled()
})
it('hides data synchronously on cross-tab change, stops work, then reloads', async () => {
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify(user)))
  const reload = vi.fn()
  const session = createSession(reload)
  await session.boot()
  const changed = session.invalidate()
  expect(session.state.user).toBeNull()
  expect(session.state.ready).toBe(false)
  expect(localAccountId()).toBeNull()
  expect(localStorage.getItem('calcalc.account')).toBeNull()
  await changed
  expect(appSync.stop).toHaveBeenCalled()
  expect(reload).toHaveBeenCalledOnce()
})
