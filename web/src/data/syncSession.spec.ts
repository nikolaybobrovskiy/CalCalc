import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { expect, it, vi } from 'vitest'
import { closeLocalDb, getLocalDb } from './db'
import { createSyncEngine } from './sync'
import type { SyncPullView } from '@/api/types'
it('stop prevents a late pull from applying data or sending the next push', async () => {
  await closeLocalDb()
  globalThis.indexedDB = new IDBFactory()
  let finish!: (page: SyncPullView) => void
  const push = vi.fn()
  const pull = vi.fn(() => new Promise<SyncPullView>((resolve) => { finish = resolve }))
  const engine = createSyncEngine({ transport: { pull, push } })
  const running = engine.syncNow()
  await vi.waitFor(() => expect(pull).toHaveBeenCalledOnce())
  engine.stop()
  finish({ cursor: 91, reset: false, hasMore: false, foods: [], manufacturers: [], entries: [], deletedEntries: [], entriesOutsideWindow: [] })
  await running
  expect(await (await getLocalDb()).get('meta', 'sync')).toBeUndefined()
  expect(push).not.toHaveBeenCalled()
  await closeLocalDb()
})
