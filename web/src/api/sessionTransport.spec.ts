import { afterEach, expect, it, vi } from 'vitest'
import { selectLocalAccount } from '@/data/db'
import { request } from './client'
const a = { id: '00000000-0000-4000-8000-000000000001', isLegacyOwner: false }
afterEach(() => vi.unstubAllGlobals())
it('pins data requests to the active identity and marks unsafe requests', async () => {
  await selectLocalAccount(a)
  const fetcher = vi.fn(async () => new Response('{}'))
  vi.stubGlobal('fetch', fetcher)
  await request('POST', '/api/sync/push', { ops: [] })
  const init = fetcher.mock.calls[0] as unknown as [string, RequestInit]
  expect(init[1].headers).toMatchObject({ 'X-CalCalc-User': a.id, 'X-CalCalc-Request': '1' })
  expect(init[1].credentials).toBe('same-origin')
})
it('rejects late data from the previous identity even if the HTTP response succeeded', async () => {
  await selectLocalAccount(a)
  let finish!: (response: Response) => void
  vi.stubGlobal('fetch', () => new Promise<Response>((resolve) => { finish = resolve }))
  const pending = request('GET', '/api/sync/pull').catch((error: unknown) => error)
  await selectLocalAccount({ ...a, id: '00000000-0000-4000-8000-000000000002' })
  finish(new Response('{}'))
  expect(await pending).toMatchObject({ kind: 'session', category: 'user_changed' })
})
