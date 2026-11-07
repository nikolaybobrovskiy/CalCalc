import 'fake-indexeddb/auto'
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import { beforeEach, expect, it, vi } from 'vitest'
import { openDB, wrap } from 'idb'
import * as storage from './db'
import type { LocalFood } from './db'

const a = { id: '00000000-0000-4000-8000-000000000001', isLegacyOwner: false }
const b = { id: '00000000-0000-4000-8000-000000000002', isLegacyOwner: false }
beforeEach(async () => {
  await storage.closeLocalDb()
  globalThis.indexedDB = new IDBFactory()
})
it('keeps pending outbox, shadows and cursor with their account through A → B → A', async () => {
  await storage.selectLocalAccount(a)
  const first = await storage.getLocalDb()
  await first.put('meta', { cursor: 42, entriesFrom: '2026-11-01' }, 'sync')
  await first.put('shadows', { itemKey: 'entry:breakfast', row: null })
  await first.put('outbox', { opId: 'breakfast', itemKey: 'entry:breakfast', name: 'Breakfast', op: { opId: 'breakfast', type: 'DeleteEntry', editedAt: '2026-11-06T09:00:00Z', entryId: 'breakfast', manufacturer: null, food: null, entry: null }, status: 'pending', errors: null })
  await storage.selectLocalAccount(b)
  const second = await storage.getLocalDb()
  expect(await second.count('outbox')).toBe(0)
  expect(await second.count('shadows')).toBe(0)
  expect(await second.get('meta', 'sync')).toBeUndefined()
  await storage.selectLocalAccount(a)
  const again = await storage.getLocalDb()
  expect(await again.count('outbox')).toBe(1)
  expect(await again.count('shadows')).toBe(1)
  expect((await again.get('meta', 'sync'))?.cursor).toBe(42)
})
it('migrates legacy data only to the designated owner once and retains the original for recovery', async () => {
  const legacy = await openDB(storage.DB_NAME, storage.DB_VERSION, { upgrade(db) {
    for (const store of storage.ALL_STORES) db.createObjectStore(store)
  } })
  await legacy.put('meta', { cursor: 17, entriesFrom: '2026-11-01' }, 'sync')
  await storage.selectLocalAccount(b)
  expect(await (await storage.getLocalDb()).get('meta', 'sync')).toBeUndefined()
  await storage.selectLocalAccount({ ...a, isLegacyOwner: true })
  const owned = await storage.getLocalDb()
  expect((await owned.get('meta', 'sync'))?.cursor).toBe(17)
  await owned.put('meta', { cursor: 18, entriesFrom: '2026-11-01' }, 'sync')
  await storage.selectLocalAccount({ ...a, isLegacyOwner: true })
  expect((await (await storage.getLocalDb()).get('meta', 'sync'))?.cursor).toBe(18)
  expect((await legacy.get('meta', 'sync')).cursor).toBe(17)
  legacy.close()
})

it('does not replay a delayed second-tab legacy snapshot after the first tab settles imported work', async () => {
  // A fresh production module models another tab's independent account/opening state.
  vi.resetModules()
  const secondTab = await import('./db')
  const legacy = await openDB(storage.DB_NAME, storage.DB_VERSION, { upgrade(db) {
    for (const store of storage.ALL_STORES) db.createObjectStore(store)
  } })
  const oldManufacturer = { uid: 'maker', name: 'Legacy', searchName: 'legacy', isArchived: false, editedAt: '2026-11-01T09:00:00Z' }
  const pending = { seq: 1, opId: 'breakfast', itemKey: 'entry:breakfast', name: 'Breakfast', op: { opId: 'breakfast', type: 'DeleteEntry', editedAt: '2026-11-06T09:00:00Z', entryId: 'breakfast', manufacturer: null, food: null, entry: null }, status: 'pending', errors: null }
  await legacy.put('manufacturers', oldManufacturer, 'maker')
  await legacy.put('meta', { cursor: 17, entriesFrom: '2026-11-01' }, 'sync')
  await legacy.put('outbox', pending, 1)
  await legacy.put('shadows', { itemKey: 'entry:breakfast', row: null }, 'entry:breakfast')

  let snapshotReady!: () => void
  let releaseSnapshot!: () => void
  const captured = new Promise<void>((resolve) => { snapshotReady = resolve })
  const released = new Promise<void>((resolve) => { releaseSnapshot = resolve })
  const originalGetAll = IDBObjectStore.prototype.getAll
  let held = false
  const spy = vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementation(function (this: IDBObjectStore, ...args) {
    const request = originalGetAll.apply(this, args)
    if (!held && this.transaction.db.name === storage.DB_NAME && this.name === 'meta') {
      held = true
      // Delay only delivery of a real source read, not any IndexedDB transaction or data.
      // The source may finish naturally while this tab still holds its stale snapshot.
      const addListener = request.addEventListener.bind(request)
      vi.spyOn(request, 'addEventListener').mockImplementation((type, listener, options) => {
        if (type !== 'success' || !listener) return addListener(type, listener, options)
        addListener(type, (event) => {
          snapshotReady()
          void released.then(() => {
            if (typeof listener === 'function') listener.call(request, event)
            else listener.handleEvent(event)
          })
        }, options)
      })
    }
    return request
  })
  const owner = { ...a, isLegacyOwner: true }
  const delayedImport = secondTab.selectLocalAccount(owner)
  try {
    await captured
    await storage.selectLocalAccount(owner)
    const target = await storage.getLocalDb()
    expect(target).not.toBe(await secondTab.getLocalDb())
    expect(await target.get('outbox', 1)).toMatchObject({ opId: 'breakfast' })
    const updatedManufacturer = { ...oldManufacturer, name: 'Synced', searchName: 'synced' }
    await storage.transact(async (tx) => {
      await tx.objectStore('outbox').delete(1)
      await tx.objectStore('shadows').delete('entry:breakfast')
      await tx.objectStore('manufacturers').put(updatedManufacturer)
      await tx.objectStore('meta').put({ cursor: 99, entriesFrom: '2026-11-06' }, 'sync')
    })
    releaseSnapshot()
    await delayedImport
    expect(await target.get('meta', 'sync')).toEqual({ cursor: 99, entriesFrom: '2026-11-06' })
    expect(await target.get('manufacturers', 'maker')).toEqual(updatedManufacturer)
    expect(await target.count('outbox')).toBe(0)
    expect(await target.count('shadows')).toBe(0)
    expect(await target.get('meta', 'legacyImported')).toBeDefined()
    expect(await legacy.get('manufacturers', 'maker')).toEqual(oldManufacturer)
    expect(await legacy.get('outbox', 1)).toEqual(pending)
    expect((await legacy.get('meta', 'sync')).cursor).toBe(17)
  } finally {
    releaseSnapshot()
    await delayedImport.catch(() => undefined)
    spy.mockRestore()
    vi.restoreAllMocks()
    await secondTab.closeLocalDb()
    legacy.close()
    vi.resetModules()
  }
})

it('rolls back an interrupted copy with its marker and retries from the retained legacy backup', async () => {
  const legacy = await openDB(storage.DB_NAME, storage.DB_VERSION, { upgrade(db) {
    for (const store of storage.ALL_STORES) db.createObjectStore(store)
  } })
  const manufacturer = { uid: 'maker', name: 'Legacy', searchName: 'legacy', isArchived: false, editedAt: '2026-11-01T09:00:00Z' }
  await legacy.put('manufacturers', manufacturer, 'maker')
  await legacy.put('meta', { cursor: 17, entriesFrom: '2026-11-01' }, 'sync')
  const originalPut = IDBObjectStore.prototype.put
  const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
    const request = originalPut.apply(this, args)
    if (this.transaction.db.name !== storage.DB_NAME && this.name === 'meta' && args[1] === 'legacyImported') {
      // The copy requests have succeeded, but nothing may survive an abort before commit.
      void wrap(this.transaction).done.catch(() => undefined)
      this.transaction.abort()
    }
    return request
  })
  try {
    const owner = { ...a, isLegacyOwner: true }
    await expect(storage.selectLocalAccount(owner)).rejects.toMatchObject({ name: 'AbortError' })
    const target = await storage.getLocalDb()
    expect(await target.get('meta', 'legacyImported')).toBeUndefined()
    expect(await target.get('meta', 'sync')).toBeUndefined()
    expect(await target.count('manufacturers')).toBe(0)
    spy.mockRestore()
    await storage.selectLocalAccount(owner)
    const retried = await storage.getLocalDb()
    expect(await retried.get('meta', 'legacyImported')).toBeDefined()
    expect((await retried.get('meta', 'sync'))?.cursor).toBe(17)
    expect(await retried.get('manufacturers', 'maker')).toEqual(manufacturer)
    expect(await legacy.get('manufacturers', 'maker')).toEqual(manufacturer)
    expect((await legacy.get('meta', 'sync')).cursor).toBe(17)
  } finally {
    spy.mockRestore()
    legacy.close()
  }
})

it('keeps favourites and usage counters of the same shared food apart per account on the device', async () => {
  const kefir: LocalFood = { uid: 'aaaaaaaa-0000-4000-8000-000000000001', name: 'Kefir 2.5%', searchName: 'kefir 2.5%', manufacturerUid: null, isFavorite: true, basis: 'Per100g' as const, kcal: 52, protein: 3, fat: 2.5, carbs: 4, standardPortionGrams: null, source: 'Manual' as const, useCount: 7, lastUsedAt: '2026-11-05T08:00:00.000Z', isArchived: false, editedAt: '2026-11-01T09:00:00.000Z', portions: [], barcode: null }
  await storage.selectLocalAccount(a)
  await (await storage.getLocalDb()).put('foods', kefir)
  await storage.selectLocalAccount(b)
  const other = await storage.getLocalDb()
  expect(await other.get('foods', kefir.uid)).toBeUndefined()
  await other.put('foods', { ...kefir, isFavorite: false, useCount: 0, lastUsedAt: null })
  await storage.selectLocalAccount(a)
  const mine = (await (await storage.getLocalDb()).get('foods', kefir.uid))!
  expect([mine.isFavorite, mine.useCount, mine.lastUsedAt]).toEqual([true, 7, '2026-11-05T08:00:00.000Z'])
})
