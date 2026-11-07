// Favourites belong to the signed-in user: toggling one on the device queues a `SetFavorite`
// operation for that user only and never a change of the shared food; a pull or a superseded
// change settles to the server's value for this user.
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/client'
import type { FoodInput } from '@/api/types'
import { closeLocalDb, getLocalDb } from './db'
import { configureRepo, createEntry, getFood, listOutbox, searchFoods, setFavorite, updateFood } from './repo'
import { createSyncEngine, type OverwriteEvent, type SyncEngine, type SyncTimers } from './sync'
import { FakeServer } from './testing/fakeServer'

const TODAY = '2026-11-03'
const KEFIR = 'aaaaaaaa-0000-4000-8000-000000000001'
const TVOROG = 'aaaaaaaa-0000-4000-8000-000000000002'

function foodInput(change: Partial<FoodInput> = {}): FoodInput {
  return {
    name: 'Buckwheat',
    manufacturerId: null,
    basis: 'Per100g',
    kcal: 110,
    protein: 4.2,
    fat: 1.1,
    carbs: 21.3,
    standardPortionGrams: null,
    isFavorite: false,
    source: 'Manual',
    portions: [],
    ...change,
  }
}

let ids = 0
function id(): string {
  ids++
  return `00000000-0000-4000-8000-${String(ids).padStart(12, '0')}`
}

const timers: SyncTimers = {
  setTimeout: () => 0,
  clearTimeout: () => undefined,
  setInterval: () => 0,
  clearInterval: () => undefined,
}

describe('per-user favourites on the device', () => {
  let server: FakeServer
  let overwritten: OverwriteEvent[]
  let engine: SyncEngine

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 10, 3, 9, 30))
    vi.stubGlobal('indexedDB', new IDBFactory())
    await closeLocalDb()
    server = new FakeServer()
    configureRepo({ loadServerDay: async () => { throw new ApiError('unreachable', 'The server cannot be reached.') } })
    overwritten = []
    engine = createSyncEngine({ transport: server.transport, timers, isOnline: () => true, onOverwritten: (e) => overwritten.push(e) })
  })

  afterEach(async () => {
    engine.stop()
    await closeLocalDb()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  async function pulledFoods(): Promise<void> {
    server.addFood({ uid: KEFIR, name: 'Kefir 2.5%', kcal: 52, protein: 3, fat: 2.5, carbs: 4 })
    server.addFood({ uid: TVOROG, name: 'Tvorog 5%', kcal: 121, protein: 17, fat: 5, carbs: 3 })
    await engine.syncNow()
  }

  it('queues a SetFavorite for the food and leaves the shared food unchanged', async () => {
    await pulledFoods()
    const before = (await (await getLocalDb()).get('foods', KEFIR))!

    await setFavorite(KEFIR, true)

    const outbox = await listOutbox()
    expect(outbox.map((r) => [r.op.type, r.itemKey])).toEqual([['SetFavorite', `favorite:${KEFIR}`]])
    expect(outbox[0].op).toMatchObject({ favorite: { foodUid: KEFIR, isFavorite: true }, food: null })
    const after = (await (await getLocalDb()).get('foods', KEFIR))!
    expect(after.isFavorite).toBe(true)
    expect(after.editedAt).toBe(before.editedAt)
    expect((await getFood(KEFIR)).isFavorite).toBe(true)
    expect((await searchFoods('', 20)).map((f) => f.id)).toEqual([KEFIR, TVOROG])
  })

  it('sends only the favourite to the server, which ends with the flag and an untouched food', async () => {
    await pulledFoods()
    const stored = server.foods.get(KEFIR)!.editedAt

    await setFavorite(KEFIR, true)
    await engine.syncNow()

    expect(engine.state.pending).toBe(0)
    expect(server.pushes.flat().map((op) => op.type)).toEqual(['SetFavorite'])
    expect(server.foods.get(KEFIR)!.row.isFavorite).toBe(true)
    expect(server.foods.get(KEFIR)!.editedAt).toBe(stored)
    expect(server.foods.get(TVOROG)!.row.isFavorite).toBe(false)
  })

  it('does not carry the favourite flag in a food change, and queues the flag separately', async () => {
    await pulledFoods()

    await updateFood(KEFIR, foodInput({ name: 'Kefir 2.5%', kcal: 53, protein: 3, fat: 2.5, carbs: 4, isFavorite: true }))

    const outbox = await listOutbox()
    expect(outbox.map((r) => r.op.type)).toEqual(['UpsertFood', 'SetFavorite'])
    expect(Object.keys(outbox[0].op.food!)).not.toContain('isFavorite')
    expect(outbox[1].op.favorite).toEqual({ foodUid: KEFIR, isFavorite: true })
  })

  it('sends only the food when only the nutrition changed, and only the flag when only the flag changed', async () => {
    await pulledFoods()
    await updateFood(TVOROG, foodInput({ name: 'Tvorog 5%', kcal: 120, protein: 17, fat: 5, carbs: 3 }))
    expect((await listOutbox()).map((r) => r.op.type)).toEqual(['UpsertFood'])

    await updateFood(TVOROG, foodInput({ name: 'Tvorog 5%', kcal: 120, protein: 17, fat: 5, carbs: 3, isFavorite: true }))
    expect((await listOutbox()).map((r) => r.op.type)).toEqual(['UpsertFood', 'SetFavorite'])
  })

  it('queues a favourite for a new food logged as a favourite, after the food and before the entry', async () => {
    await createEntry({ id: id(), date: TODAY, foodId: null, newFood: foodInput({ name: 'Syrniki', isFavorite: true }), grams: 120, portionFraction: null })

    const outbox = await listOutbox()
    expect(outbox.map((r) => r.op.type)).toEqual(['UpsertFood', 'SetFavorite', 'UpsertEntry'])
    expect(Object.keys(outbox[0].op.food!)).not.toContain('isFavorite')
    await engine.syncNow()
    const uid = outbox[0].op.food!.uid
    expect(server.foods.get(uid)!.row).toMatchObject({ isFavorite: true, useCount: 1 })
  })

  it('keeps the device flag while its change waits, even when a pull brings the older server flag', async () => {
    await pulledFoods()
    server.setFavoriteElsewhere(KEFIR, true, '2026-11-01T10:00:00.000Z')
    await setFavorite(KEFIR, false)
    // Another device flagged it before this change; the pull before the push must not undo the local change.
    server.setFavoriteElsewhere(TVOROG, true, '2026-11-01T11:00:00.000Z')

    await engine.syncNow()

    expect(server.foods.get(KEFIR)!.row.isFavorite).toBe(false)
    expect((await getFood(KEFIR)).isFavorite).toBe(false)
    expect((await getFood(TVOROG)).isFavorite).toBe(true)
    expect(overwritten).toEqual([])
  })

  it('takes the newer flag of another device when this device change was older', async () => {
    await pulledFoods()
    await setFavorite(KEFIR, true)
    server.setFavoriteElsewhere(KEFIR, false, '2026-11-04T12:00:00.000Z')

    await engine.syncNow()

    expect(server.foods.get(KEFIR)!.row.isFavorite).toBe(false)
    expect((await getFood(KEFIR)).isFavorite).toBe(false)
    expect(engine.state.pending).toBe(0)
    expect(overwritten).toEqual([{ kind: 'replaced', name: 'Kefir 2.5%' }])
  })

  it('keeps a later toggle made while the first one waited: the last flag wins on the device and server', async () => {
    await pulledFoods()
    await setFavorite(KEFIR, true)
    await setFavorite(KEFIR, false)
    await setFavorite(KEFIR, true)

    await engine.syncNow()

    expect((await listOutbox())).toEqual([])
    expect(server.foods.get(KEFIR)!.row.isFavorite).toBe(true)
    expect((await getFood(KEFIR)).isFavorite).toBe(true)
  })

  it('shows a rejected favourite and goes back to the server flag when it is discarded', async () => {
    await pulledFoods()
    server.rejectWhen = (op) => (op.type === 'SetFavorite' ? { 'favorite.foodUid': ['The food does not exist.'] } : null)
    await setFavorite(KEFIR, true)

    await engine.syncNow()
    expect(engine.state.rejected.map((r) => [r.type, r.name])).toEqual([['SetFavorite', 'Kefir 2.5%']])

    await engine.discardRejected(engine.state.rejected[0].opId)
    expect((await getFood(KEFIR)).isFavorite).toBe(false)
    expect(await listOutbox()).toEqual([])
  })

  it('does not drop a food that waits only for a favourite change when the server starts over', async () => {
    await pulledFoods()
    server.offline = true
    await setFavorite(KEFIR, true)
    server.offline = false
    server.restoreBackup()

    await engine.syncNow()

    expect((await getFood(KEFIR)).isFavorite).toBe(true)
    expect(server.foods.get(KEFIR)!.row.isFavorite).toBe(true)
  })

  it('drops a food that only a discarded favourite change kept when the restored server no longer has it', async () => {
    await pulledFoods()
    server.offline = true
    await setFavorite(KEFIR, true)
    server.offline = false
    // The restored backup holds one food fewer, so its change numbers are below the device's cursor.
    server.foods.delete(KEFIR)
    server.restoreBackup()
    server.rejectWhen = (op) => (op.type === 'SetFavorite' ? { 'favorite.foodUid': ['The food does not exist.'] } : null)

    await engine.syncNow()
    expect(engine.state.rejected.map((r) => r.type)).toEqual(['SetFavorite'])
    await engine.discardRejected(engine.state.rejected[0].opId)

    await expect(getFood(KEFIR)).rejects.toMatchObject({ status: 404 })
    expect((await searchFoods('kefir', 20)).map((f) => f.id)).toEqual([])
    expect(await listOutbox()).toEqual([])
  })

  it('keeps a food that a waiting entry still needs when its discarded favourite change finds the server without it', async () => {
    await pulledFoods()
    server.offline = true
    await setFavorite(KEFIR, true)
    await createEntry({ id: id(), date: TODAY, foodId: KEFIR, newFood: null, grams: 200, portionFraction: null })
    server.offline = false
    server.foods.delete(KEFIR)
    server.restoreBackup()
    server.rejectWhen = (op) => (op.type === 'SetFavorite' ? { 'favorite.foodUid': ['The food does not exist.'] } : null)

    await engine.syncNow()
    const favourite = engine.state.rejected.find((r) => r.type === 'SetFavorite')!
    await engine.discardRejected(favourite.opId)

    expect((await getFood(KEFIR)).name).toBe('Kefir 2.5%')
  })
})
