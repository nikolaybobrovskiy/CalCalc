// The sync engine: pull then push, the triggers of the spec, one sync at a time, retries with
// backoff, the version check, conflicts and rejected operations. The server is the in-memory
// FakeServer, which follows the design's sync rules.
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/client'
import type { FoodInput } from '@/api/types'
import { useToasts } from '@/composables/useToasts'
import { closeLocalDb, getLocalDb } from './db'
import {
  configureRepo,
  createEntry,
  createManufacturer,
  deleteEntry,
  findFoodByBarcode,
  getDay,
  getFood,
  listOutbox,
  OLDER_DAY_OFFLINE,
  searchFoods,
  updateEntry,
  updateFood,
} from './repo'
import { createSyncEngine, overwriteMessage, PUSH_LIMIT, rejectedMessage, type OverwriteEvent, type RejectedChange, type SyncEngine, type SyncTimers } from './sync'
import { formErrorsOf, rejectionOf } from './syncStatus'
import { FakeServer } from './testing/fakeServer'

const TODAY = '2026-11-03'
const FOOD = 'aaaaaaaa-0000-4000-8000-000000000001'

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

/** Timers the spec runs by hand, so retries and the 60 s timer are checked without waiting. */
function manualTimers(): SyncTimers & { timeouts: { ms: number; run: () => void }[]; intervals: { ms: number; run: () => void }[] } {
  const timeouts: { ms: number; run: () => void }[] = []
  const intervals: { ms: number; run: () => void }[] = []
  return {
    timeouts,
    intervals,
    setTimeout: (run, ms) => { timeouts.push({ ms, run }); return timeouts.length },
    clearTimeout: (handle) => { if (typeof handle === 'number' && timeouts[handle - 1]) timeouts[handle - 1].run = () => undefined },
    setInterval: (run, ms) => { intervals.push({ ms, run }); return intervals.length },
    clearInterval: () => undefined,
  }
}

describe('sync engine', () => {
  let server: FakeServer
  let overwritten: OverwriteEvent[]
  let rejected: RejectedChange[]
  let timers: ReturnType<typeof manualTimers>
  let online: boolean
  let engine: SyncEngine

  function makeEngine(): SyncEngine {
    return createSyncEngine({
      transport: server.transport,
      timers,
      isOnline: () => online,
      onOverwritten: (event) => overwritten.push(event),
      onRejected: (change) => rejected.push(change),
    })
  }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 10, 3, 9, 30))
    vi.stubGlobal('indexedDB', new IDBFactory())
    await closeLocalDb()
    server = new FakeServer()
    configureRepo({ loadServerDay: async () => { throw new ApiError('unreachable', 'The server cannot be reached.') } })
    overwritten = []
    rejected = []
    timers = manualTimers()
    online = true
    engine = makeEngine()
  })

  afterEach(async () => {
    engine.stop()
    await closeLocalDb()
    vi.restoreAllMocks()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('pushes entries created, edited and deleted offline once the server is back, and the server ends up with the same data', async () => {
    server.addFood({ uid: FOOD, name: 'Buckwheat', kcal: 110, protein: 4.2, fat: 1.1, carbs: 21.3 })
    await engine.syncNow()
    expect((await searchFoods('buck', 20)).map((f) => f.id)).toEqual([FOOD])

    server.offline = true
    const fromFood = await createEntry({ id: id(), date: TODAY, foodId: FOOD, newFood: null, grams: 180, portionFraction: null })
    const fromNewFood = await createEntry({ id: id(), date: TODAY, foodId: null, newFood: foodInput({ name: 'Greek yogurt', kcal: 66, protein: 9, fat: 2, carbs: 4 }), grams: 150, portionFraction: null })
    const quick = await createEntry({ id: id(), date: TODAY, foodId: null, newFood: null, grams: null, portionFraction: null, quick: { kcal: 420, protein: 20, fat: null, carbs: 50, note: 'Lunch at work' } })
    await updateEntry(fromFood.data.id, { date: TODAY, grams: 200, portionFraction: null })
    await deleteEntry(quick.data.id)

    await engine.syncNow()
    expect(engine.state.pending).toBe(6)
    expect(engine.state.lastError).toBe('The server cannot be reached.')

    server.offline = false
    await engine.syncNow()

    expect(engine.state.pending).toBe(0)
    expect(engine.state.lastError).toBeNull()
    const local = (await getDay(TODAY)).entries.map((e) => [e.id, e.foodName, e.grams, e.kcal])
    const onServer = [...server.entries.values()].map((e) => [e.row.id, e.row.foodName, e.row.grams, e.row.kcal])
    expect(local).toEqual([[fromFood.data.id, 'Buckwheat', 200, 220], [fromNewFood.data.id, 'Greek yogurt', 150, 99]])
    expect(onServer).toEqual(local)
    expect(server.tombstones.has(quick.data.id)).toBe(true)
    expect(server.foods.get(fromNewFood.data.foodId!)?.row).toMatchObject({ name: 'Greek yogurt', kcal: 66 })
  })

  it('sends a food and manufacturer created offline before the entry that uses them', async () => {
    server.offline = true
    const maker = await createManufacturer('Grow Food')
    const { data } = await createEntry({ id: id(), date: TODAY, foodId: null, newFood: foodInput({ name: 'Chicken bowl', manufacturerId: maker.id, basis: 'PerPortion', kcal: 520, protein: 35, fat: 18, carbs: 50 }), grams: null, portionFraction: 1 })

    server.offline = false
    await engine.syncNow()

    const sent = server.pushes[0].map((op) => op.type)
    expect(sent).toEqual(['UpsertManufacturer', 'UpsertFood', 'UpsertEntry'])
    expect(server.entries.get(data.id)?.row).toMatchObject({ foodUid: data.foodId, kcal: 520 })
    expect(server.foods.get(data.foodId!)?.row.manufacturerUid).toBe(maker.id)
    expect(engine.state.pending).toBe(0)
  })

  it('keeps the newer change from another device and says so in a toast', async () => {
    const { show, toasts, dismiss } = useToasts()
    for (const t of [...toasts]) dismiss(t.id)
    engine.stop()
    engine = createSyncEngine({ transport: server.transport, timers, isOnline: () => online, onOverwritten: (e) => show(overwriteMessage(e)) })
    server.addFood({ uid: FOOD, name: 'Buckwheat', kcal: 110, protein: 4.2, fat: 1.1, carbs: 21.3 })
    await engine.syncNow()
    const { data } = await createEntry({ id: id(), date: TODAY, foodId: FOOD, newFood: null, grams: 100, portionFraction: null })
    await engine.syncNow()

    server.offline = true
    vi.setSystemTime(new Date(2026, 10, 3, 10, 0))
    await updateEntry(data.id, { date: TODAY, grams: 150, portionFraction: null })
    // The other device changed it later (its edit time is after this device's).
    const later = new Date(2026, 10, 3, 10, 5).toISOString()
    server.editEntry(data.id, { grams: 250, kcal: 275 }, later)

    server.offline = false
    await engine.syncNow()

    expect(toasts.map((t) => t.message)).toEqual(['Your change to Buckwheat was replaced by a newer one from another device'])
    expect((await getDay(TODAY)).entries.map((e) => [e.grams, e.kcal])).toEqual([[250, 275]])
    expect(engine.state.pending).toBe(0)
  })

  it('lets a delete on another device win over an edit made here, and says so', async () => {
    const { data } = await createEntry({ id: id(), date: TODAY, foodId: null, newFood: null, grams: null, portionFraction: null, quick: { kcal: 300, protein: null, fat: null, carbs: null, note: 'Snack' } })
    await engine.syncNow()

    server.offline = true
    await updateEntry(data.id, { date: TODAY, grams: null, portionFraction: null, quick: { kcal: 350, protein: null, fat: null, carbs: null, note: 'Snack' } })
    server.deleteEntry(data.id)

    server.offline = false
    await engine.syncNow()

    expect(overwritten).toEqual([{ kind: 'deleted', name: 'Snack' }])
    expect(overwriteMessage(overwritten[0])).toBe('Your change to Snack was dropped: it was deleted on another device')
    expect((await getDay(TODAY)).entries).toEqual([])
    expect(engine.state.pending).toBe(0)
  })

  it('keeps an older change from another device out when this device changed the entry later', async () => {
    const { data } = await createEntry({ id: id(), date: TODAY, foodId: null, newFood: null, grams: null, portionFraction: null, quick: { kcal: 300, protein: null, fat: null, carbs: null, note: null } })
    await engine.syncNow()
    server.editEntry(data.id, { kcal: 280 }, new Date(2026, 10, 3, 9, 40).toISOString())
    vi.setSystemTime(new Date(2026, 10, 3, 9, 50))
    await updateEntry(data.id, { date: TODAY, grams: null, portionFraction: null, quick: { kcal: 320, protein: null, fat: null, carbs: null, note: null } })

    // The pull brings the other device's 280 while this device's 320 waits in the outbox.
    await engine.syncNow()

    expect(overwritten).toEqual([])
    expect((await getDay(TODAY)).entries.map((e) => e.kcal)).toEqual([320])
    expect(server.entries.get(data.id)?.row.kcal).toBe(320)
  })

  it('takes the newer copy when a push answer was lost and another device changed the entry before the retry', async () => {
    const { data } = await createEntry({ id: id(), date: TODAY, foodId: null, newFood: null, grams: null, portionFraction: null, quick: { kcal: 300, protein: null, fat: null, carbs: null, note: 'Snack' } })
    await engine.syncNow()

    vi.setSystemTime(new Date(2026, 10, 3, 9, 40))
    await updateEntry(data.id, { date: TODAY, grams: null, portionFraction: null, quick: { kcal: 350, protein: null, fat: null, carbs: null, note: 'Snack' } })
    server.loseNextPushAnswer = true
    await engine.syncNow()
    expect(engine.state.pending).toBe(1)

    // The server stored 350; another device then changed it to 400 before this device tried again.
    server.editEntry(data.id, { kcal: 400 }, new Date(2026, 10, 3, 9, 45).toISOString())
    await engine.syncNow()

    expect(engine.state.pending).toBe(0)
    expect((await getDay(TODAY)).entries.map((e) => e.kcal)).toEqual([400])
    expect(overwritten).toEqual([{ kind: 'replaced', name: 'Snack' }])
  })

  it('takes the other copy after a lost push answer even when both changes have the same edit time', async () => {
    const { data } = await createEntry({ id: id(), date: TODAY, foodId: null, newFood: null, grams: null, portionFraction: null, quick: { kcal: 300, protein: null, fat: null, carbs: null, note: 'Snack' } })
    await engine.syncNow()

    vi.setSystemTime(new Date(2026, 10, 3, 9, 40))
    await updateEntry(data.id, { date: TODAY, grams: null, portionFraction: null, quick: { kcal: 350, protein: null, fat: null, carbs: null, note: 'Snack' } })
    server.loseNextPushAnswer = true
    await engine.syncNow()

    // Same edit time, later arrival: the server keeps the other device's 400.
    server.editEntry(data.id, { kcal: 400 }, new Date(2026, 10, 3, 9, 40).toISOString())
    await engine.syncNow()

    expect((await getDay(TODAY)).entries.map((e) => e.kcal)).toEqual([400])
    expect(engine.state.pending).toBe(0)
  })

  it('takes the other copy when the retry after a lost answer first failed to reach the server', async () => {
    const { data } = await createEntry({ id: id(), date: TODAY, foodId: null, newFood: null, grams: null, portionFraction: null, quick: { kcal: 300, protein: null, fat: null, carbs: null, note: 'Snack' } })
    await engine.syncNow()

    vi.setSystemTime(new Date(2026, 10, 3, 9, 40))
    await updateEntry(data.id, { date: TODAY, grams: null, portionFraction: null, quick: { kcal: 350, protein: null, fat: null, carbs: null, note: 'Snack' } })
    server.loseNextPushAnswer = true
    await engine.syncNow()
    server.editEntry(data.id, { kcal: 400 }, new Date(2026, 10, 3, 9, 45).toISOString())
    // This sync pulls the 400 but its push does not get through.
    server.failNextPush = true
    await engine.syncNow()
    expect(engine.state.pending).toBe(1)

    await engine.syncNow()

    expect((await getDay(TODAY)).entries.map((e) => e.kcal)).toEqual([400])
    expect(engine.state.pending).toBe(0)
  })

  it('says so when the other copy after a lost push answer has the same edit time', async () => {
    const { data } = await createEntry({ id: id(), date: TODAY, foodId: null, newFood: null, grams: null, portionFraction: null, quick: { kcal: 300, protein: null, fat: null, carbs: null, note: 'Snack' } })
    await engine.syncNow()

    vi.setSystemTime(new Date(2026, 10, 3, 9, 40))
    await updateEntry(data.id, { date: TODAY, grams: null, portionFraction: null, quick: { kcal: 350, protein: null, fat: null, carbs: null, note: 'Snack' } })
    server.loseNextPushAnswer = true
    await engine.syncNow()
    server.editEntry(data.id, { kcal: 400 }, new Date(2026, 10, 3, 9, 40).toISOString())

    await engine.syncNow()

    expect((await getDay(TODAY)).entries.map((e) => e.kcal)).toEqual([400])
    expect(overwritten).toEqual([{ kind: 'replaced', name: 'Snack' }])
  })

  it('gives no overwrite toast when the server sends back the device\'s own changes', async () => {
    server.offline = true
    const maker = await createManufacturer('Grow Food')
    await createEntry({ id: id(), date: TODAY, foodId: null, newFood: foodInput({ name: 'Chicken bowl', manufacturerId: maker.id, basis: 'PerPortion', kcal: 520, protein: 35, fat: 18, carbs: 50, standardPortionGrams: 350, portions: [{ id: null, name: 'Half', grams: 175 }] }), grams: 175, portionFraction: null })
    await createEntry({ id: id(), date: TODAY, foodId: null, newFood: null, grams: null, portionFraction: null, quick: { kcal: 420, protein: 20, fat: null, carbs: 50, note: 'Lunch at work' } })

    server.offline = false
    await engine.syncNow()

    expect(engine.state.pending).toBe(0)
    expect(overwritten).toEqual([])
  })

  it('takes the other copy after a lost push answer when the pull after the replayed answer failed and nothing waits', async () => {
    const { data } = await createEntry({ id: id(), date: TODAY, foodId: null, newFood: null, grams: null, portionFraction: null, quick: { kcal: 300, protein: null, fat: null, carbs: null, note: 'Snack' } })
    await engine.syncNow()

    vi.setSystemTime(new Date(2026, 10, 3, 9, 40))
    await updateEntry(data.id, { date: TODAY, grams: null, portionFraction: null, quick: { kcal: 350, protein: null, fat: null, carbs: null, note: 'Snack' } })
    server.loseNextPushAnswer = true
    await engine.syncNow()
    server.editEntry(data.id, { kcal: 400 }, new Date(2026, 10, 3, 9, 45).toISOString())
    // This sync pulls the 400, gets the stored answer for the 350, and then the pull after the push fails.
    const pull = server.transport.pull
    const pushesBefore = server.pushes.length
    let failOnce = true
    server.transport.pull = async (...args) => {
      if (failOnce && server.pushes.length > pushesBefore) {
        failOnce = false
        throw new ApiError('unreachable', 'The server cannot be reached.')
      }
      return pull(...args)
    }
    await engine.syncNow()
    expect(engine.state.pending).toBe(0)
    expect(engine.state.lastError).toBe('The server cannot be reached.')

    await engine.syncNow()

    expect((await getDay(TODAY)).entries.map((e) => e.kcal)).toEqual([400])
    expect(engine.state.lastError).toBeNull()
  })

  it('keeps the delete from another device after a lost push answer, and says so', async () => {
    const { data } = await createEntry({ id: id(), date: TODAY, foodId: null, newFood: null, grams: null, portionFraction: null, quick: { kcal: 300, protein: null, fat: null, carbs: null, note: 'Snack' } })
    await engine.syncNow()

    await updateEntry(data.id, { date: TODAY, grams: null, portionFraction: null, quick: { kcal: 350, protein: null, fat: null, carbs: null, note: 'Snack' } })
    server.loseNextPushAnswer = true
    await engine.syncNow()
    server.deleteEntry(data.id)
    await engine.syncNow()

    expect((await getDay(TODAY)).entries).toEqual([])
    expect(overwritten).toEqual([{ kind: 'deleted', name: 'Snack' }])
    // Kept as a tombstone: the id can't be logged again.
    const again = await createEntry({ id: data.id, date: TODAY, foodId: null, newFood: null, grams: null, portionFraction: null, quick: { kcal: 300, protein: null, fat: null, carbs: null, note: 'Snack' } }).catch((e: unknown) => e)
    expect((again as ApiError).status).toBe(409)
  })

  it('drops its losing change when the newer one moved the entry to a day before the window', async () => {
    const { data } = await createEntry({ id: id(), date: TODAY, foodId: null, newFood: null, grams: null, portionFraction: null, quick: { kcal: 300, protein: null, fat: null, carbs: null, note: 'Snack' } })
    await engine.syncNow()

    server.offline = true
    await updateEntry(data.id, { date: TODAY, grams: null, portionFraction: null, quick: { kcal: 350, protein: null, fat: null, carbs: null, note: 'Snack' } })
    server.editEntry(data.id, { date: '2026-09-20' }, new Date(2026, 10, 3, 9, 50).toISOString())

    server.offline = false
    await engine.syncNow()

    expect(overwritten).toEqual([{ kind: 'replaced', name: 'Snack' }])
    expect((await getDay(TODAY)).entries).toEqual([])
    expect(engine.state.pending).toBe(0)
  })

  it('says so after a lost push answer when the pull after the replayed answer failed and the recheck runs later', async () => {
    const { data } = await createEntry({ id: id(), date: TODAY, foodId: null, newFood: null, grams: null, portionFraction: null, quick: { kcal: 300, protein: null, fat: null, carbs: null, note: 'Snack' } })
    await engine.syncNow()

    vi.setSystemTime(new Date(2026, 10, 3, 9, 40))
    await updateEntry(data.id, { date: TODAY, grams: null, portionFraction: null, quick: { kcal: 350, protein: null, fat: null, carbs: null, note: 'Snack' } })
    server.loseNextPushAnswer = true
    await engine.syncNow()
    server.editEntry(data.id, { kcal: 400 }, new Date(2026, 10, 3, 9, 45).toISOString())
    const pull = server.transport.pull
    const pushesBefore = server.pushes.length
    let failOnce = true
    server.transport.pull = async (...args) => {
      if (failOnce && server.pushes.length > pushesBefore) {
        failOnce = false
        throw new ApiError('unreachable', 'The server cannot be reached.')
      }
      return pull(...args)
    }
    await engine.syncNow()
    expect(overwritten).toEqual([])

    await engine.syncNow()

    expect(overwritten).toEqual([{ kind: 'replaced', name: 'Snack' }])
    expect((await getDay(TODAY)).entries.map((e) => e.kcal)).toEqual([400])
    // Said once: a later sync says nothing more.
    await engine.syncNow()
    expect(overwritten).toHaveLength(1)
  })

  it('says so after a lost push answer when a later push batch fails', async () => {
    const { data } = await createEntry({ id: id(), date: TODAY, foodId: null, newFood: null, grams: null, portionFraction: null, quick: { kcal: 300, protein: null, fat: null, carbs: null, note: 'Snack' } })
    await engine.syncNow()

    vi.setSystemTime(new Date(2026, 10, 3, 9, 40))
    await updateEntry(data.id, { date: TODAY, grams: null, portionFraction: null, quick: { kcal: 350, protein: null, fat: null, carbs: null, note: 'Snack' } })
    server.loseNextPushAnswer = true
    await engine.syncNow()
    server.editEntry(data.id, { kcal: 400 }, new Date(2026, 10, 3, 9, 45).toISOString())
    // A full batch waits after the edit, so the push needs two requests.
    for (let i = 0; i < PUSH_LIMIT; i++) {
      await createEntry({ id: id(), date: TODAY, foodId: null, newFood: null, grams: null, portionFraction: null, quick: { kcal: 150, protein: null, fat: null, carbs: null, note: 'Tea' } })
    }
    // The first batch (with the replayed answer for the 350) goes through; the second one fails.
    const push = server.transport.push
    let pushes = 0
    server.transport.push = async (ops) => {
      pushes++
      if (pushes === 2) throw new ApiError('unreachable', 'The server cannot be reached.')
      return push(ops)
    }
    await engine.syncNow()
    expect(engine.state.lastError).toBe('The server cannot be reached.')
    expect(overwritten).toEqual([])

    await engine.syncNow()

    expect(engine.state.lastError).toBeNull()
    expect(engine.state.pending).toBe(0)
    expect(overwritten).toEqual([{ kind: 'replaced', name: 'Snack' }])
    expect((await getDay(TODAY)).entries.find((e) => e.id === data.id)?.kcal).toBe(400)
  })

  it('says it once when a change kept from a failed push is changed again here and that change loses too', async () => {
    const { data } = await createEntry({ id: id(), date: TODAY, foodId: null, newFood: null, grams: null, portionFraction: null, quick: { kcal: 300, protein: null, fat: null, carbs: null, note: 'Snack' } })
    await engine.syncNow()

    vi.setSystemTime(new Date(2026, 10, 3, 9, 40))
    await updateEntry(data.id, { date: TODAY, grams: null, portionFraction: null, quick: { kcal: 350, protein: null, fat: null, carbs: null, note: 'Snack' } })
    for (let i = 0; i < PUSH_LIMIT; i++) {
      await createEntry({ id: id(), date: TODAY, foodId: null, newFood: null, grams: null, portionFraction: null, quick: { kcal: 150, protein: null, fat: null, carbs: null, note: 'Tea' } })
    }
    // The first batch (with the 350) goes through; the second one fails.
    const push = server.transport.push
    let pushes = 0
    server.transport.push = async (ops) => {
      pushes++
      if (pushes === 2) throw new ApiError('unreachable', 'The server cannot be reached.')
      return push(ops)
    }
    await engine.syncNow()
    expect(engine.state.lastError).toBe('The server cannot be reached.')

    // Changed here again, and then later on another device.
    vi.setSystemTime(new Date(2026, 10, 3, 9, 50))
    await updateEntry(data.id, { date: TODAY, grams: null, portionFraction: null, quick: { kcal: 400, protein: null, fat: null, carbs: null, note: 'Snack' } })
    server.editEntry(data.id, { kcal: 450 }, new Date(2026, 10, 3, 9, 55).toISOString())

    await engine.syncNow()

    expect(engine.state.lastError).toBeNull()
    expect(engine.state.pending).toBe(0)
    expect(overwritten).toEqual([{ kind: 'replaced', name: 'Snack' }])
    expect((await getDay(TODAY)).entries.find((e) => e.id === data.id)?.kcal).toBe(450)
  })

  it('says it once when a change kept from an earlier batch is changed again and loses in a later batch of the same push', async () => {
    const { data } = await createEntry({ id: id(), date: TODAY, foodId: null, newFood: null, grams: null, portionFraction: null, quick: { kcal: 300, protein: null, fat: null, carbs: null, note: 'Snack' } })
    await engine.syncNow()

    vi.setSystemTime(new Date(2026, 10, 3, 9, 40))
    await updateEntry(data.id, { date: TODAY, grams: null, portionFraction: null, quick: { kcal: 350, protein: null, fat: null, carbs: null, note: 'Snack' } })
    for (let i = 0; i < 2 * PUSH_LIMIT; i++) {
      await createEntry({ id: id(), date: TODAY, foodId: null, newFood: null, grams: null, portionFraction: null, quick: { kcal: 150, protein: null, fat: null, carbs: null, note: 'Tea' } })
    }
    // While the second batch is on its way, the entry is changed here again, and then later on
    // another device; the third batch carries the 400, which loses.
    const push = server.transport.push
    let pushes = 0
    server.transport.push = async (ops) => {
      pushes++
      if (pushes === 2) {
        vi.setSystemTime(new Date(2026, 10, 3, 9, 50))
        await updateEntry(data.id, { date: TODAY, grams: null, portionFraction: null, quick: { kcal: 400, protein: null, fat: null, carbs: null, note: 'Snack' } })
        server.editEntry(data.id, { kcal: 450 }, new Date(2026, 10, 3, 9, 55).toISOString())
      }
      return push(ops)
    }

    await engine.syncNow()

    expect(pushes).toBe(3)
    expect(engine.state.pending).toBe(0)
    expect(overwritten).toEqual([{ kind: 'replaced', name: 'Snack' }])
    expect((await getDay(TODAY)).entries.find((e) => e.id === data.id)?.kcal).toBe(450)
  })

  it('keeps the applied change of an item for the checked pull even while a later change of it waits', async () => {
    const { data } = await createEntry({ id: id(), date: TODAY, foodId: null, newFood: null, grams: null, portionFraction: null, quick: { kcal: 300, protein: null, fat: null, carbs: null, note: 'Snack' } })
    await engine.syncNow()

    await updateEntry(data.id, { date: TODAY, grams: null, portionFraction: null, quick: { kcal: 350, protein: null, fat: null, carbs: null, note: 'Snack' } })
    for (let i = 0; i < PUSH_LIMIT - 1; i++) {
      await createEntry({ id: id(), date: TODAY, foodId: null, newFood: null, grams: null, portionFraction: null, quick: { kcal: 150, protein: null, fat: null, carbs: null, note: 'Tea' } })
    }
    await updateEntry(data.id, { date: TODAY, grams: null, portionFraction: null, quick: { kcal: 400, protein: null, fat: null, carbs: null, note: 'Snack' } })
    // The first batch (with the 350) goes through; the second one (with the 400) fails.
    const push = server.transport.push
    let pushes = 0
    server.transport.push = async (ops) => {
      pushes++
      if (pushes === 2) throw new ApiError('unreachable', 'The server cannot be reached.')
      return push(ops)
    }
    await engine.syncNow()

    const meta = await (await getLocalDb()).get('meta', 'sync')
    expect(meta?.recheckWatch?.find((c) => c.itemKey === `entry:${data.id}`)?.op.entry?.quick?.kcal).toBe(350)
  })

  describe('days before the window', () => {
    it('moves an entry of an older day into the window on the server, and the next pull brings it in', async () => {
      const older = id()
      server.addEntry({ id: older, date: '2026-09-20', kcal: 300, foodName: 'Snack', note: 'Snack' })
      configureRepo({ ...server.olderEndpoints, isOnline: () => online })
      await engine.syncNow()
      expect((await getDay('2026-09-20')).entries.map((e) => e.id)).toEqual([older])
      expect((await getDay(TODAY)).entries).toEqual([])

      await updateEntry(older, { date: TODAY, grams: null, portionFraction: null, quick: { kcal: 320, protein: null, fat: null, carbs: null, note: 'Snack' } })
      expect(await listOutbox()).toEqual([])
      await engine.syncNow()

      expect((await getDay(TODAY)).entries.map((e) => [e.id, e.kcal])).toEqual([[older, 320]])
      expect(server.entries.get(older)?.row).toMatchObject({ date: TODAY, kcal: 320 })
      expect((await getDay('2026-09-20')).entries).toEqual([])
      expect(overwritten).toEqual([])
    })

    it('refuses to change an entry of an older day while offline and changes nothing', async () => {
      const older = id()
      server.addEntry({ id: older, date: '2026-09-20', kcal: 300, foodName: 'Snack', note: 'Snack' })
      configureRepo({ ...server.olderEndpoints, isOnline: () => online })
      await engine.syncNow()
      await getDay('2026-09-20')

      online = false
      server.offline = true
      const refused = await updateEntry(older, { date: TODAY, grams: null, portionFraction: null, quick: { kcal: 320, protein: null, fat: null, carbs: null, note: 'Snack' } }).catch((e: unknown) => e) as ApiError

      expect(refused.message).toBe(OLDER_DAY_OFFLINE)
      expect(await listOutbox()).toEqual([])
      expect((await getDay(TODAY)).entries).toEqual([])
      expect(server.entries.get(older)?.row.kcal).toBe(300)
    })

    /** Syncs an entry dated 2026-10-05, then moves the clock to the next morning, offline: the day is now before the window, but no sync has run. */
    async function agingEntry(): Promise<string> {
      const aging = id()
      server.addEntry({ id: aging, date: '2026-10-05', kcal: 300, foodName: 'Snack', note: 'Snack' })
      configureRepo({ ...server.olderEndpoints, isOnline: () => online })
      await engine.syncNow()
      expect((await getDay('2026-10-05')).entries.map((e) => e.id)).toEqual([aging])
      vi.setSystemTime(new Date(2026, 10, 4, 8, 0))
      online = false
      server.offline = true
      expect(await (await getLocalDb()).get('entries', aging)).toBeDefined()
      return aging
    }

    it('refuses to change an entry that left the window offline before a sync dropped it, and drops the copy', async () => {
      const aging = await agingEntry()

      const edit = await updateEntry(aging, { date: '2026-11-04', grams: null, portionFraction: null, quick: { kcal: 320, protein: null, fat: null, carbs: null, note: 'Snack' } }).catch((e: unknown) => e) as ApiError

      expect(edit.message).toBe(OLDER_DAY_OFFLINE)
      expect(await listOutbox()).toEqual([])
      expect(await (await getLocalDb()).get('entries', aging)).toBeUndefined()
      expect(server.entries.get(aging)?.row).toMatchObject({ date: '2026-10-05', kcal: 300 })
    })

    it('refuses to delete an entry that left the window offline before a sync dropped it, and drops the copy', async () => {
      const aging = await agingEntry()

      const remove = await deleteEntry(aging).catch((e: unknown) => e) as ApiError

      expect(remove.message).toBe(OLDER_DAY_OFFLINE)
      expect(await listOutbox()).toEqual([])
      expect(await (await getLocalDb()).get('entries', aging)).toBeUndefined()
      expect(server.entries.get(aging)?.row).toMatchObject({ date: '2026-10-05', kcal: 300 })
      expect(server.tombstones.has(aging)).toBe(false)
    })
  })

  it('keeps a rejected change on the device, lists it, and does not send it again', async () => {
    server.addFood({ uid: FOOD, name: 'Buckwheat', kcal: 110, protein: 4.2, fat: 1.1, carbs: 21.3 })
    await engine.syncNow()
    const food = await getFood(FOOD)
    await updateFood(FOOD, { ...foodInput({ kcal: 120 }), portions: food.portions })
    server.rejectWhen = (op) => (op.type === 'UpsertFood' ? { 'food.kcal': ['At most 950 kcal per 100 g.'] } : null)

    await engine.syncNow()

    expect(rejected).toEqual([{ opId: expect.any(String), itemKey: `food:${FOOD}`, name: 'Buckwheat', type: 'UpsertFood', date: null, kind: null, errors: { 'food.kcal': ['At most 950 kcal per 100 g.'] } }])
    expect(rejectedMessage(rejected[0])).toBe('Your change to Buckwheat was not accepted: At most 950 kcal per 100 g.')
    expect(engine.state.rejected).toHaveLength(1)
    expect(engine.state.pending).toBe(0)
    expect((await getFood(FOOD)).kcal).toBe(120)

    await engine.syncNow()
    expect(server.pushes).toHaveLength(1)

    // Fixing the food (a new valid change) clears the rejection once it is applied.
    server.rejectWhen = null
    await updateFood(FOOD, { ...foodInput({ kcal: 115 }), portions: food.portions })
    await engine.syncNow()
    expect(engine.state.rejected).toEqual([])
    expect((await listOutbox())).toEqual([])
    expect(server.foods.get(FOOD)?.row.kcal).toBe(115)
  })

  it('discards a rejected change and brings back the server copy', async () => {
    server.addFood({ uid: FOOD, name: 'Buckwheat', kcal: 110, protein: 4.2, fat: 1.1, carbs: 21.3 })
    await engine.syncNow()
    const food = await getFood(FOOD)
    await updateFood(FOOD, { ...foodInput({ name: 'Buckwheat groats', kcal: 120 }), portions: food.portions })
    server.rejectWhen = () => ({ 'food.name': ['Required.'] })
    await engine.syncNow()

    await engine.discardRejected(engine.state.rejected[0].opId)

    expect(engine.state.rejected).toEqual([])
    expect(await getFood(FOOD)).toMatchObject({ name: 'Buckwheat', kcal: 110 })
  })

  describe('barcodes', () => {
    it('pushes a food\'s barcode and pulls one set on another device', async () => {
      const { data } = await createEntry({ id: id(), date: TODAY, foodId: null, newFood: foodInput({ name: 'Kefir 2.5%', barcode: '4600605012345' }), grams: 200, portionFraction: null })
      await engine.syncNow()
      expect(server.foods.get(data.foodId!)?.row.barcode).toBe('4600605012345')

      server.addFood({ uid: FOOD, name: 'Milk 3.2%', barcode: '4607001771234' })
      await engine.syncNow()

      expect((await getFood(FOOD)).barcode).toBe('4607001771234')
      expect(await findFoodByBarcode('4607001771234')).toMatchObject({ id: FOOD, name: 'Milk 3.2%' })
      expect(overwritten).toEqual([])
    })

    it('keeps a food.barcode rejection for Fix, with the error on the barcode field', async () => {
      server.addFood({ uid: FOOD, name: 'Milk 3.2%' })
      await engine.syncNow()
      await updateFood(FOOD, foodInput({ name: 'Milk 3.2%', barcode: '4600605012345' }))
      server.rejectWhen = (op) => (op.type === 'UpsertFood' ? { 'food.barcode': ['Kefir 2.5% · Danone already has this barcode'] } : null)

      await engine.syncNow()

      const change = rejectionOf(engine.state, `food:${FOOD}`)
      expect(formErrorsOf(change)).toEqual({ barcode: ['Kefir 2.5% · Danone already has this barcode'] })

      // Clearing the barcode and saving queues the fix, which is sent and applied.
      server.rejectWhen = null
      await updateFood(FOOD, foodInput({ name: 'Milk 3.2%', barcode: null }))
      await engine.syncNow()
      expect(engine.state.rejected).toEqual([])
      expect(server.foods.get(FOOD)?.row.barcode).toBeNull()
    })
  })

  describe('status for the screens', () => {
    it('follows the browser going offline and online', async () => {
      engine.start()
      await engine.idle()
      expect(engine.state.online).toBe(true)

      online = false
      window.dispatchEvent(new Event('offline'))
      expect(engine.state.online).toBe(false)

      online = true
      window.dispatchEvent(new Event('online'))
      expect(engine.state.online).toBe(true)
      await engine.idle()
    })

    it('marks the items with changes waiting, and a rejected change over a waiting one', async () => {
      server.addFood({ uid: FOOD, name: 'Buckwheat', kcal: 110, protein: 4.2, fat: 1.1, carbs: 21.3 })
      await engine.syncNow()
      engine.start()
      await engine.idle()
      online = false
      server.offline = true
      const { data } = await createEntry({ id: id(), date: TODAY, foodId: FOOD, newFood: null, grams: 180, portionFraction: null })
      await engine.idle()

      // A write while offline counts at once, without a sync.
      expect(engine.state.pending).toBe(1)
      expect(engine.state.marks).toEqual({ [`entry:${data.id}`]: 'pending' })

      const food = await getFood(FOOD)
      await updateFood(FOOD, { ...foodInput({ kcal: 120 }), portions: food.portions })
      online = true
      server.offline = false
      server.rejectWhen = (op) => (op.type === 'UpsertFood' ? { 'food.kcal': ['At most 950 kcal per 100 g.'] } : null)
      await engine.syncNow()

      expect(engine.state.marks).toEqual({ [`food:${FOOD}`]: 'rejected' })
      expect(engine.state.rejected.map((r) => r.itemKey)).toEqual([`food:${FOOD}`])
    })

    it('replaces a rejected change with the fixed one at once, and sends the fix', async () => {
      server.addFood({ uid: FOOD, name: 'Buckwheat', kcal: 110, protein: 4.2, fat: 1.1, carbs: 21.3 })
      await engine.syncNow()
      const food = await getFood(FOOD)
      await updateFood(FOOD, { ...foodInput({ kcal: 120 }), portions: food.portions })
      server.rejectWhen = (op) => (op.food?.kcal === 120 ? { 'food.kcal': ['Check the kcal.'] } : null)
      await engine.syncNow()
      expect(engine.state.rejected).toHaveLength(1)

      online = false
      server.offline = true
      engine.start()
      await engine.idle()
      await updateFood(FOOD, { ...foodInput({ kcal: 115 }), portions: food.portions })
      await engine.idle()

      expect(engine.state.rejected).toEqual([])
      expect(engine.state.marks).toEqual({ [`food:${FOOD}`]: 'pending' })
      expect((await listOutbox()).map((r) => [r.status, r.op.food?.kcal])).toEqual([['pending', 115]])

      online = true
      server.offline = false
      await engine.syncNow()
      expect(engine.state.marks).toEqual({})
      expect(server.foods.get(FOOD)?.row.kcal).toBe(115)
    })

    it('discards a rejected new entry: it leaves the day and nothing is sent', async () => {
      server.addFood({ uid: FOOD, name: 'Buckwheat', kcal: 110, protein: 4.2, fat: 1.1, carbs: 21.3 })
      await engine.syncNow()
      const { data } = await createEntry({ id: id(), date: TODAY, foodId: FOOD, newFood: null, grams: 180, portionFraction: null })
      server.rejectWhen = (op) => (op.type === 'UpsertEntry' ? { 'entry.foodUid': ['The food is archived.'] } : null)
      await engine.syncNow()
      expect(engine.state.rejected).toEqual([expect.objectContaining({ itemKey: `entry:${data.id}`, date: TODAY, kind: 'Food' })])

      await engine.discardRejected(engine.state.rejected[0].opId)
      await engine.syncNow()

      expect((await getDay(TODAY)).entries).toEqual([])
      expect(engine.state.marks).toEqual({})
      expect(server.entries.has(data.id)).toBe(false)
    })
  })

  describe('30-day window', () => {
    it('recomputes cumulative balance offline from the last pull plus unsynced journal changes', async () => {
      const goal = {
        startDate: '2026-09-28', weeklyKcal: 12500,
        days: { monday: 1800, tuesday: 1900, wednesday: 0, thursday: 1800, friday: 2000, saturday: 2500, sunday: 2500 },
      }
      const pull = server.transport.pull
      server.transport.pull = async (...args) => ({ ...await pull(...args), goal, kcalBeforeWindow: 1000.2 })
      server.addEntry({ id: id(), date: '2026-10-05', kcal: 123.4 })
      server.addEntry({ id: id(), date: '2026-11-04', kcal: 700 })
      await engine.syncNow()
      online = false
      await closeLocalDb()
      const quick = { kcal: 250.5, protein: null, fat: null, carbs: null, note: null }
      const entry = id()
      await createEntry({ id: entry, date: TODAY, foodId: null, newFood: null, grams: null, portionFraction: null, quick })
      expect((await getDay(TODAY)).calorieGoal).toEqual({
        startDate: goal.startDate, weeklyKcal: 12500, daysElapsed: 37, dayKcal: 1900,
        plannedKcal: 66200, actualKcal: 1374.1, deltaKcal: -64825.9,
      })
      expect((await getDay('2026-11-02')).calorieGoal?.actualKcal).toBe(1123.6)
      await updateEntry(entry, { date: TODAY, grams: null, portionFraction: null, quick: { ...quick, kcal: 10 } })
      expect((await getDay(TODAY)).calorieGoal?.actualKcal).toBe(1133.6)
      // Backdating across the cutoff must not make an unsent entry disappear from the total.
      await updateEntry(entry, { date: '2026-10-04', grams: null, portionFraction: null, quick: { ...quick, kcal: 10 } })
      expect((await getDay(TODAY)).calorieGoal?.actualKcal).toBe(1133.6)
      await deleteEntry(entry)
      vi.setSystemTime(new Date(2026, 10, 4, 9))
      expect((await getDay('2026-11-04')).calorieGoal).toMatchObject({ dayKcal: 0, actualKcal: 1823.6 })
      expect(server.pulls).toHaveLength(1)
    })

    it('replaces the goal on idle pulls, excludes earlier entries and clears disabled plans', async () => {
      const goal = {
        startDate: '2026-11-02', weeklyKcal: 12500,
        days: { monday: 1800, tuesday: 1900, wednesday: 0, thursday: 1800, friday: 2000, saturday: 2500, sunday: 2500 },
      }
      const pull = server.transport.pull
      server.transport.pull = async (...args) => ({ ...await pull(...args), goal, kcalBeforeWindow: 0 })
      server.addEntry({ id: id(), date: '2026-11-01', kcal: 550 })
      server.addEntry({ id: id(), date: '2026-11-02', kcal: 200 })
      await engine.syncNow()
      expect((await getDay('2026-11-01')).calorieGoal).toBeNull()
      expect((await getDay(TODAY)).calorieGoal).toMatchObject({ actualKcal: 200, plannedKcal: 3700 })
      goal.days.monday = 1500
      await engine.syncNow()
      expect((await getDay(TODAY)).calorieGoal?.plannedKcal).toBe(3400)
      server.transport.pull = async (...args) => ({ ...await pull(...args), goal: null, kcalBeforeWindow: 0 })
      await engine.syncNow()
      expect((await getDay(TODAY)).calorieGoal).toBeNull()
    })

    it('pulls entries from 29 days back, keeps older ones out, and drops a day once it leaves the window', async () => {
      server.addEntry({ id: id(), date: TODAY, kcal: 500 })
      const edge = id()
      server.addEntry({ id: edge, date: '2026-10-05', kcal: 400 })
      const older = id()
      server.addEntry({ id: older, date: '2026-10-04', kcal: 300 })

      await engine.syncNow()

      expect(server.pulls[0]).toEqual({ since: 0, entriesFrom: '2026-10-05', limit: 500 })
      expect((await getDay(TODAY)).entries.map((e) => e.kcal)).toEqual([500])
      expect((await getDay('2026-10-05')).entries.map((e) => e.kcal)).toEqual([400])
      const offline = await getDay('2026-10-04').catch((e: unknown) => e) as ApiError
      expect(offline.message).toBe('Not available offline')

      vi.setSystemTime(new Date(2026, 10, 4, 8, 0))
      await engine.syncNow()

      expect(server.pulls.at(-1)?.entriesFrom).toBe('2026-10-06')
      expect((await getDay('2026-10-05').catch((e: unknown) => e) as ApiError).message).toBe('Not available offline')
    })

    it('reads pages until the server has no more', async () => {
      for (let i = 0; i < 1203; i++) {
        server.addEntry({ id: id(), date: TODAY, kcal: 10 })
      }

      await engine.syncNow()

      expect(server.pulls.map((p) => p.since)).toEqual([0, 500, 1000])
      expect((await getDay(TODAY)).totals.kcal).toBe(12030)
    })
  })

  it('replaces its copy when the server was restored from an older backup', async () => {
    server.addEntry({ id: id(), date: TODAY, kcal: 500 })
    await engine.syncNow()
    const gone = id()
    server.addEntry({ id: gone, date: TODAY, kcal: 250 })
    await engine.syncNow()
    expect((await getDay(TODAY)).entries).toHaveLength(2)

    // The restored server never had the second entry, and its counter is behind the device's cursor.
    server.entries.delete(gone)
    server.restoreBackup()
    await engine.syncNow()

    expect((await getDay(TODAY)).entries.map((e) => e.kcal)).toEqual([500])
  })

  it('takes over the existing manufacturer when the server merges one created offline', async () => {
    const existing = 'bbbbbbbb-0000-4000-8000-000000000001'
    server.addManufacturer(existing, 'Danone')
    server.offline = true
    const maker = await createManufacturer('danone')
    const { data } = await createEntry({ id: id(), date: TODAY, foodId: null, newFood: foodInput({ name: 'Greek yogurt', manufacturerId: maker.id }), grams: 150, portionFraction: null })

    server.offline = false
    await engine.syncNow()

    expect((await getFood(data.foodId!)).manufacturerId).toBe(existing)
    expect(server.foods.get(data.foodId!)?.row.manufacturerUid).toBe(existing)
    expect((await searchFoods('danone', 20)).map((f) => f.manufacturerName)).toEqual(['Danone'])
  })

  describe('scheduling', () => {
    it('runs one sync at a time and runs once more when asked during a sync', async () => {
      let inFlight = 0
      let most = 0
      const pull = server.transport.pull
      server.transport.pull = async (...args) => {
        inFlight++
        most = Math.max(most, inFlight)
        try {
          return await pull(...args)
        } finally {
          inFlight--
        }
      }

      await Promise.all([engine.syncNow(), engine.syncNow(), engine.syncNow()])

      expect(most).toBe(1)
      expect(server.pulls).toHaveLength(2)
    })

    it('retries with a growing delay while the server is unreachable, and starts over after a success', async () => {
      await createEntry({ id: id(), date: TODAY, foodId: null, newFood: null, grams: null, portionFraction: null, quick: { kcal: 200, protein: null, fat: null, carbs: null, note: null } })
      server.offline = true

      await engine.syncNow()
      expect(timers.timeouts.map((t) => t.ms)).toEqual([2000])
      timers.timeouts[0].run()
      await engine.idle()
      expect(timers.timeouts.map((t) => t.ms)).toEqual([2000, 4000])
      timers.timeouts[1].run()
      await engine.idle()
      expect(timers.timeouts.map((t) => t.ms)).toEqual([2000, 4000, 8000])

      server.offline = false
      timers.timeouts[2].run()
      await engine.idle()
      expect(engine.state.pending).toBe(0)

      server.offline = true
      await engine.syncNow()
      expect(timers.timeouts.at(-1)?.ms).toBe(2000)
    })

    it('stops on an API version mismatch, keeps the outbox and does not retry', async () => {
      await createEntry({ id: id(), date: TODAY, foodId: null, newFood: null, grams: null, portionFraction: null, quick: { kcal: 200, protein: null, fat: null, carbs: null, note: null } })
      server.versionMismatch = true

      await engine.syncNow()

      expect(engine.state.lastError).toBe('This app version does not match the server; the page reloads.')
      expect(timers.timeouts).toEqual([])
      expect(await listOutbox()).toHaveLength(1)
      await engine.syncNow()
      expect(server.pulls).toHaveLength(0)
    })

    it('syncs on start, on the online event, when the page becomes visible and after a local write', async () => {
      engine.start()
      await engine.idle()
      expect(server.pulls).toHaveLength(1)

      window.dispatchEvent(new Event('online'))
      await engine.idle()
      expect(server.pulls).toHaveLength(2)

      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
      document.dispatchEvent(new Event('visibilitychange'))
      await engine.idle()
      expect(server.pulls).toHaveLength(3)

      await createEntry({ id: id(), date: TODAY, foodId: null, newFood: null, grams: null, portionFraction: null, quick: { kcal: 200, protein: null, fat: null, carbs: null, note: null } })
      await engine.idle()
      expect(server.pushes).toHaveLength(1)

      // Offline, a write waits for the online event.
      online = false
      await createEntry({ id: id(), date: TODAY, foodId: null, newFood: null, grams: null, portionFraction: null, quick: { kcal: 100, protein: null, fat: null, carbs: null, note: null } })
      await engine.idle()
      expect(server.pushes).toHaveLength(1)
    })

    it('syncs every 60 s while online with changes waiting, and not otherwise', async () => {
      engine.start()
      await engine.idle()
      const every = timers.intervals.find((i) => i.ms === 60_000)!
      const pullsBefore = server.pulls.length

      every.run()
      await engine.idle()
      expect(server.pulls).toHaveLength(pullsBefore)

      server.offline = true
      await createEntry({ id: id(), date: TODAY, foodId: null, newFood: null, grams: null, portionFraction: null, quick: { kcal: 200, protein: null, fat: null, carbs: null, note: null } })
      await engine.idle()
      server.offline = false
      const pullsWithPending = server.pulls.length
      every.run()
      await engine.idle()
      expect(server.pulls.length).toBe(pullsWithPending + 2)
      expect(engine.state.pending).toBe(0)
    })
  })
})
