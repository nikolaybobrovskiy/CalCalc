// Renaming a manufacturer (design item 76): a local write with an outbox operation under the same
// uid, the server's name rules, the new name in food search at once, and a server rejection kept
// as a rejected change that can be fixed or discarded.
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/client'
import { closeLocalDb } from './db'
import {
  configureRepo,
  createEntry,
  createManufacturer,
  getManufacturer,
  listOutbox,
  MANUFACTURER_NAME_TAKEN,
  renameManufacturer,
  searchFoods,
  searchManufacturers,
} from './repo'
import { createSyncEngine, type SyncEngine, type SyncTimers } from './sync'
import { FakeServer } from './testing/fakeServer'

const TODAY = '2026-11-04'
const MAKER = 'bbbbbbbb-0000-4000-8000-000000000001'

const timers: SyncTimers = {
  setTimeout: () => 0,
  clearTimeout: () => undefined,
  setInterval: () => 0,
  clearInterval: () => undefined,
}

async function errorsOf(promise: Promise<unknown>): Promise<Record<string, string[]>> {
  try {
    await promise
  } catch (e) {
    expect(e).toBeInstanceOf(ApiError)
    return (e as ApiError).fieldErrors
  }
  throw new Error('Expected a validation error.')
}

async function logKefir(manufacturerId: string): Promise<void> {
  await createEntry({
    id: 'cccccccc-0000-4000-8000-000000000001',
    date: TODAY,
    foodId: null,
    newFood: {
      name: 'Kefir 2.5%', manufacturerId, basis: 'Per100g', kcal: 53, protein: 2.9, fat: 2.5, carbs: 4,
      standardPortionGrams: null, isFavorite: false, source: 'Manual', portions: [], barcode: '4600605012345',
    },
    grams: 200,
    portionFraction: null,
  })
}

describe('manufacturer rename', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 10, 4, 9, 30))
    vi.stubGlobal('indexedDB', new IDBFactory())
    await closeLocalDb()
    configureRepo({ loadServerDay: async () => { throw new ApiError('unreachable', 'The server cannot be reached.') } })
  })

  afterEach(async () => {
    await closeLocalDb()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('renames on the device and queues UpsertManufacturer with the same uid, without a server', async () => {
    const maker = await createManufacturer('Prostokvashino')
    await logKefir(maker.id)

    const renamed = await renameManufacturer(maker.id, '  Простоквашино ')

    expect(renamed).toEqual({ id: maker.id, name: 'Простоквашино' })
    expect(await searchManufacturers('прост')).toEqual([renamed])
    expect(await searchManufacturers('prost')).toEqual([])
    expect((await searchFoods('kefir'))[0]).toMatchObject({ manufacturerId: maker.id, manufacturerName: 'Простоквашино' })
    const ops = (await listOutbox()).filter((o) => o.itemKey === `manufacturer:${maker.id}`)
    expect(ops.at(-1)).toMatchObject({ status: 'pending', name: 'Простоквашино', op: { type: 'UpsertManufacturer', manufacturer: { uid: maker.id, name: 'Простоквашино', isArchived: false } } })
  })

  it('rejects an empty name and changes nothing', async () => {
    const maker = await createManufacturer('Vkusvill')
    const before = await listOutbox()

    expect(await errorsOf(renameManufacturer(maker.id, '   '))).toEqual({ name: ['Required.'] })
    expect(await getManufacturer(maker.id)).toEqual({ id: maker.id, name: 'Vkusvill' })
    expect(await listOutbox()).toEqual(before)
  })

  it('rejects a name another manufacturer has, in any case and spacing', async () => {
    await createManufacturer('Grow Food')
    const maker = await createManufacturer('Vkusvill')

    expect(await errorsOf(renameManufacturer(maker.id, ' grow  FOOD'))).toEqual({ name: [MANUFACTURER_NAME_TAKEN] })
    expect(await getManufacturer(maker.id)).toEqual({ id: maker.id, name: 'Vkusvill' })
  })

  it('allows a change of case of its own name and writes nothing for the same name', async () => {
    const maker = await createManufacturer('vkusvill')
    const count = (await listOutbox()).length

    expect(await renameManufacturer(maker.id, 'vkusvill ')).toEqual({ id: maker.id, name: 'vkusvill' })
    expect(await listOutbox()).toHaveLength(count)
    expect(await renameManufacturer(maker.id, 'VkusVill')).toEqual({ id: maker.id, name: 'VkusVill' })
  })

  describe('sync', () => {
    let server: FakeServer
    let engine: SyncEngine

    beforeEach(() => {
      server = new FakeServer()
      engine = createSyncEngine({ transport: server.transport, timers, isOnline: () => true, onOverwritten: () => undefined, onRejected: () => undefined })
    })

    afterEach(() => engine.stop())

    it('sends the rename made offline under the same uid', async () => {
      server.addManufacturer(MAKER, 'Prostokvashino')
      await engine.syncNow()

      await renameManufacturer(MAKER, 'Простоквашино')
      await engine.syncNow()

      expect(server.manufacturers.get(MAKER)?.row.name).toBe('Простоквашино')
      expect(server.manufacturers.size).toBe(1)
      expect(await listOutbox()).toEqual([])
    })

    it('keeps a rename the server refused as a rejected change, and a discard brings back the server name', async () => {
      server.addManufacturer(MAKER, 'Prostokvashino')
      await engine.syncNow()
      server.rejectWhen = (op) => (op.type === 'UpsertManufacturer' ? { 'manufacturer.name': [MANUFACTURER_NAME_TAKEN] } : null)

      await renameManufacturer(MAKER, 'Простоквашино')
      await engine.syncNow()

      expect(engine.state.rejected).toEqual([expect.objectContaining({ itemKey: `manufacturer:${MAKER}`, name: 'Простоквашино', type: 'UpsertManufacturer', errors: { 'manufacturer.name': [MANUFACTURER_NAME_TAKEN] } })])
      expect(engine.state.marks[`manufacturer:${MAKER}`]).toBe('rejected')

      await engine.discardRejected(engine.state.rejected[0].opId)

      expect(engine.state.rejected).toEqual([])
      expect(await getManufacturer(MAKER)).toEqual({ id: MAKER, name: 'Prostokvashino' })
    })

    it('replaces a refused rename with a new one', async () => {
      server.addManufacturer(MAKER, 'Prostokvashino')
      await engine.syncNow()
      server.rejectWhen = () => ({ 'manufacturer.name': [MANUFACTURER_NAME_TAKEN] })
      await renameManufacturer(MAKER, 'Простоквашино')
      await engine.syncNow()

      server.rejectWhen = null
      await renameManufacturer(MAKER, 'Prostokvashino Dairy')
      await engine.syncNow()

      expect(engine.state.rejected).toEqual([])
      expect(server.manufacturers.get(MAKER)?.row.name).toBe('Prostokvashino Dairy')
    })
  })
})
