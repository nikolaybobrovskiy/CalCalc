import { afterEach, expect, it, vi } from 'vitest'

vi.mock('@/data/appSync', () => ({ appSync: { start: vi.fn(), stop: vi.fn(), idle: async () => undefined } }))
const secureRandom = crypto.getRandomValues.bind(crypto)
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

afterEach(() => {
  localStorage.removeItem('calcalc.sessionEvent')
  vi.unstubAllGlobals()
  vi.resetModules()
})

it('initializes and boots the session without secure-context randomUUID', async () => {
  vi.resetModules()
  vi.stubGlobal('crypto', { getRandomValues: secureRandom })
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 401 })))
  const { createSession } = await import('./session')
  const session = createSession(vi.fn())
  await session.boot()
  expect(session.state.ready).toBe(true)
  expect(session.state.user).toBeNull()
})

it('announces changes with fresh event UUIDs and a stable sender without randomUUID', async () => {
  vi.resetModules()
  vi.stubGlobal('crypto', { getRandomValues: secureRandom })
  const postMessage = vi.fn()
  const close = vi.fn()
  vi.stubGlobal('BroadcastChannel', class {
    postMessage = postMessage
    close = close
  })
  const { announceSessionChange } = await import('./session')
  announceSessionChange()
  const first = localStorage.getItem('calcalc.sessionEvent')
  announceSessionChange()
  const second = localStorage.getItem('calcalc.sessionEvent')
  expect(first).toMatch(uuid)
  expect(second).toMatch(uuid)
  expect(second).not.toBe(first)
  expect(postMessage).toHaveBeenCalledTimes(2)
  const sender = postMessage.mock.calls[0]![0].sender as string
  expect(sender).toMatch(uuid)
  expect(postMessage.mock.calls[1]![0]).toEqual({ sender })
  expect(close).toHaveBeenCalledTimes(2)
})
