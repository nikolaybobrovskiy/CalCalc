// The device's own copy: reads (day, totals, search) and writes (entries, foods, manufacturers)
// work without the server, and every write leaves an operation in the outbox for the next sync.
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { openDB } from 'idb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/client'
import type { FoodInput } from '@/api/types'
import { closeLocalDb, DB_NAME, DB_VERSION, getLocalDb, localAccountId } from './db'
import {
  archiveFood,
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
  searchManufacturers,
  setFavorite,
  updateEntry,
  updateFood,
  windowStart,
} from './repo'

const TODAY = '2026-11-03'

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

/** Creates a food through an entry (the add screen's create form) and returns the food's id. */
async function logNewFood(input: FoodInput, grams: number | null = 100, portionFraction: number | null = null, date = TODAY): Promise<string> {
  const { data } = await createEntry({ id: id(), date, foodId: null, newFood: input, grams, portionFraction })
  return data.foodId!
}

describe('local repository', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 10, 3, 9, 30))
    vi.stubGlobal('indexedDB', new IDBFactory())
    await closeLocalDb()
    configureRepo({ loadServerDay: async () => { throw new ApiError('unreachable', 'The server cannot be reached.') } })
  })

  afterEach(async () => {
    await closeLocalDb()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('logs an entry from a food with the snapshot and totals of the nutrition rules', async () => {
    // 400 kcal per 200 g portion → 200 kcal per 100 g; half a portion → 100 g → 200 kcal.
    const foodId = await logNewFood(foodInput({ name: 'Syrniki', basis: 'PerPortion', kcal: 400, protein: 20, fat: 18, carbs: 40, standardPortionGrams: 200 }), null, 1)
    const { status, data } = await createEntry({ id: id(), date: TODAY, foodId, newFood: null, grams: null, portionFraction: 0.5 })

    expect(status).toBe(201)
    expect(data).toMatchObject({ grams: 100, portionFraction: 0.5, kcalPer100g: 200, kcal: 200, protein: 10, fat: 9, carbs: 20, foodName: 'Syrniki' })
    const ops = await listOutbox()
    expect(ops.map((o) => o.op.type)).toEqual(['UpsertFood', 'UpsertEntry', 'UpsertEntry'])
    expect(ops[2].op.entry).toMatchObject({ foodUid: foodId, grams: 100, portionFraction: 0.5, kcalPer100g: 200, proteinPer100g: 10, kcalPerPortion: null })
  })

  it('sums the day from stored entry totals at 1 decimal', async () => {
    // Buckwheat 110 kcal/100 g × 180 g = 198.0; 100 kcal per 300 g portion → 33.3/100 g → 1 portion = 99.9.
    await logNewFood(foodInput(), 180)
    await logNewFood(foodInput({ name: 'Soup', basis: 'PerPortion', kcal: 100, protein: 3, fat: 2, carbs: 10, standardPortionGrams: 300 }), null, 1)
    await createEntry({ id: id(), date: TODAY, foodId: null, newFood: null, grams: null, portionFraction: null, quick: { kcal: 250.5, protein: 10.1, fat: null, carbs: 30.2, note: 'Lunch at work' } })

    const day = await getDay(TODAY)

    expect(day.entries.map((e) => e.kcal)).toEqual([198, 99.9, 250.5])
    // Protein 7.6 + 3.0 + 10.1, fat 2.0 + 2.1 + 0, carbs 38.3 + 9.9 + 30.2: no float noise in the sums.
    expect(day.totals).toEqual({ kcal: 548.4, protein: 20.7, fat: 4.1, carbs: 78.4 })
    expect(day.entries[2]).toMatchObject({ kind: 'Quick', foodName: 'Lunch at work', note: 'Lunch at work', foodId: null })
  })

  it('logs a portion-only food by fraction and refuses grams for it', async () => {
    const foodId = await logNewFood(foodInput({ name: 'Delivery bowl', basis: 'PerPortion', kcal: 650, protein: 30, fat: 25, carbs: 70 }), null, 1)

    const half = await createEntry({ id: id(), date: TODAY, foodId, newFood: null, grams: null, portionFraction: 0.5 })
    const error = await createEntry({ id: id(), date: TODAY, foodId, newFood: null, grams: 150, portionFraction: null }).catch((e: unknown) => e)

    expect(half.data).toMatchObject({ grams: null, kcalPerPortion: 650, kcal: 325, protein: 15, fat: 12.5, carbs: 35 })
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).fieldErrors.grams).toEqual(['This food has no weight; enter the amount as a portion fraction.'])
  })

  it('checks a new food like the server and stores nothing when it is invalid', async () => {
    const error = await createEntry({ id: id(), date: TODAY, foodId: null, newFood: foodInput({ kcal: 1200, name: ' ' }), grams: 100, portionFraction: null }).catch((e: unknown) => e) as ApiError

    expect(error.kind).toBe('validation')
    expect(error.fieldErrors['newFood.name']).toEqual(['Required.'])
    expect(error.fieldErrors['newFood.kcal']).toEqual(['At most 950 kcal per 100 g.'])
    expect(await listOutbox()).toEqual([])
    expect(await searchFoods('', 20)).toEqual([])
  })

  it('returns the stored entry for a repeated id instead of logging it twice', async () => {
    const entryId = id()
    const foodId = await logNewFood(foodInput())
    const first = await createEntry({ id: entryId, date: TODAY, foodId, newFood: null, grams: 150, portionFraction: null })
    const again = await createEntry({ id: entryId, date: TODAY, foodId, newFood: null, grams: 150, portionFraction: null })

    expect(first.status).toBe(201)
    expect(again.status).toBe(200)
    expect((await getDay(TODAY)).entries).toHaveLength(2)
  })

  it('edits an amount from the entry snapshot, not from the current food', async () => {
    const foodId = await logNewFood(foodInput({ standardPortionGrams: 250 }))
    const { data: entry } = await createEntry({ id: id(), date: TODAY, foodId, newFood: null, grams: 100, portionFraction: null })
    const food = await getFood(foodId)
    await updateFood(foodId, { ...foodInput({ kcal: 300, standardPortionGrams: 200 }), portions: food.portions })

    const byGrams = await updateEntry(entry.id, { date: TODAY, grams: 150, portionFraction: null })
    const byFraction = await updateEntry(entry.id, { date: '2026-11-02', grams: null, portionFraction: 1.5 })

    expect(byGrams).toMatchObject({ grams: 150, kcal: 165, portionFraction: null })
    // 1.5 × the food's current 200 g portion = 300 g, at the entry's own 110 kcal/100 g.
    expect(byFraction).toMatchObject({ date: '2026-11-02', grams: 300, portionFraction: 1.5, kcal: 330 })
    expect((await getDay('2026-11-02')).entries.map((e) => e.id)).toEqual([entry.id])
  })

  it('deletes an entry and keeps the delete for sync; the id can not be logged again', async () => {
    const foodId = await logNewFood(foodInput())
    const entryId = id()
    await createEntry({ id: entryId, date: TODAY, foodId, newFood: null, grams: 80, portionFraction: null })

    await deleteEntry(entryId)
    const again = await createEntry({ id: entryId, date: TODAY, foodId, newFood: null, grams: 80, portionFraction: null }).catch((e: unknown) => e) as ApiError

    expect((await getDay(TODAY)).entries).toHaveLength(1)
    const ops = await listOutbox()
    expect(ops[ops.length - 1].op).toMatchObject({ type: 'DeleteEntry', entryId })
    expect(again.status).toBe(409)
  })

  it('creates a manufacturer once per normalised name and unarchives nothing it did not archive', async () => {
    const first = await createManufacturer('Grow Food')
    const second = await createManufacturer('  grow   FOOD ')

    expect(second.id).toBe(first.id)
    expect(await searchManufacturers('grow')).toEqual([{ id: first.id, name: 'Grow Food' }])
    expect((await listOutbox()).filter((o) => o.op.type === 'UpsertManufacturer')).toHaveLength(1)
  })

  it('keeps portion ids on a food edit and adds new ones', async () => {
    const foodId = await logNewFood(foodInput({ portions: [{ id: null, name: 'slice', grams: 30 }] }))
    const before = await getFood(foodId)
    const slice = before.portions[0]

    const after = await updateFood(foodId, foodInput({ portions: [slice, { id: null, name: 'bowl', grams: 250 }] }))

    expect(after.portions[0].id).toBe(slice.id)
    expect(after.portions[1].id).toMatch(/^[0-9a-f-]{36}$/)
    const op = (await listOutbox()).at(-1)!.op
    expect(op.food!.portions.map((p) => p.name)).toEqual(['slice', 'bowl'])
  })

  it('refuses a new entry for an archived food, and the archived food leaves search', async () => {
    const foodId = await logNewFood(foodInput())
    await archiveFood(foodId)

    const error = await createEntry({ id: id(), date: TODAY, foodId, newFood: null, grams: 100, portionFraction: null }).catch((e: unknown) => e) as ApiError

    expect(error.fieldErrors.foodId).toEqual(['The food is archived.'])
    expect(await searchFoods('buck', 20)).toEqual([])
    expect((await listOutbox()).at(-1)!.op.food).toMatchObject({ uid: foodId, isArchived: true })
  })

  describe('search ranking offline', () => {
    it('puts favourites first, then names that start with the query, then use count, last use and name', async () => {
      const danone = await createManufacturer('Danone')
      const plain = await logNewFood(foodInput({ name: 'Yogurt plain' }))
      const greek = await logNewFood(foodInput({ name: 'Greek yogurt', manufacturerId: danone.id }))
      const drink = await logNewFood(foodInput({ name: 'Yogurt drink' }))
      const berry = await logNewFood(foodInput({ name: 'Berry yogurt' }))
      // Use counts: plain 3, drink 2; berry is a favourite.
      for (let i = 0; i < 2; i++) {
        await createEntry({ id: id(), date: TODAY, foodId: plain, newFood: null, grams: 150, portionFraction: null })
      }
      await createEntry({ id: id(), date: TODAY, foodId: drink, newFood: null, grams: 150, portionFraction: null })
      await setFavorite(berry, true)

      const results = await searchFoods('yogurt', 20)

      expect(results.map((r) => r.name)).toEqual(['Berry yogurt', 'Yogurt plain', 'Yogurt drink', 'Greek yogurt'])
      expect(results[3]).toMatchObject({ id: greek, manufacturerName: 'Danone' })
    })

    it('breaks an equal use count by the latest use, then by name', async () => {
      const first = await logNewFood(foodInput({ name: 'Apple red' }))
      vi.setSystemTime(new Date(2026, 10, 3, 10, 0))
      await logNewFood(foodInput({ name: 'Apple green' }))
      vi.setSystemTime(new Date(2026, 10, 3, 11, 0))
      await createEntry({ id: id(), date: TODAY, foodId: first, newFood: null, grams: 120, portionFraction: null })
      await logNewFood(foodInput({ name: 'Apple yellow' }))
      await logNewFood(foodInput({ name: 'Apple blue' }))

      const results = await searchFoods('apple', 20)

      // red: 2 uses; green, yellow, blue: 1 use each, green used earliest; yellow and blue at the same time, by name.
      expect(results.map((r) => r.name)).toEqual(['Apple red', 'Apple blue', 'Apple yellow', 'Apple green'])
    })

    it('matches the manufacturer name, Cyrillic text in any case, ё as е, and text such as 20% literally', async () => {
      const growFood = await createManufacturer('Grow Food')
      await logNewFood(foodInput({ name: 'Ёжик в тумане' }))
      await logNewFood(foodInput({ name: 'Bowl with chicken', manufacturerId: growFood.id }))
      await logNewFood(foodInput({ name: 'Cottage cheese 20%' }))
      await logNewFood(foodInput({ name: 'Cottage cheese 2' }))

      expect((await searchFoods('ЕЖИК', 20)).map((r) => r.name)).toEqual(['Ёжик в тумане'])
      expect((await searchFoods('grow', 20)).map((r) => r.name)).toEqual(['Bowl with chicken'])
      expect((await searchFoods('20%', 20)).map((r) => r.name)).toEqual(['Cottage cheese 20%'])
    })

    it('lists favourites and recently used foods for an empty query, within the limit', async () => {
      await logNewFood(foodInput({ name: 'Oats' }))
      vi.setSystemTime(new Date(2026, 10, 3, 10, 0))
      await logNewFood(foodInput({ name: 'Rice' }))
      const tea = await logNewFood(foodInput({ name: 'Tea' }))
      await setFavorite(tea, true)

      expect((await searchFoods('', 2)).map((r) => r.name)).toEqual(['Tea', 'Rice'])
    })
  })

  describe('30-day window', () => {
    it('starts 29 days before today, so today makes the 30th day', () => {
      expect(windowStart('2026-11-03')).toBe('2026-10-05')
    })

    it('shows an older day from the server when online and "Not available offline" otherwise', async () => {
      const loadServerDay = vi.fn(async (date: string) => ({
        date,
        totals: { kcal: 300, protein: 0, fat: 0, carbs: 0 },
        entries: [{
          id: '11111111-1111-4111-8111-111111111111', date, kind: 'Quick' as const, foodId: null, foodUid: null, foodName: 'Quick entry', note: null,
          manufacturerName: null, grams: null, portionFraction: null, kcal: 300, protein: 0, fat: 0, carbs: 0,
          kcalPerPortion: null, proteinPerPortion: null, fatPerPortion: null, carbsPerPortion: null,
          kcalPer100g: null, proteinPer100g: null, fatPer100g: null, carbsPer100g: null,
        }],
      }))
      configureRepo({ loadServerDay })

      const older = await getDay('2026-10-04')
      expect(loadServerDay).toHaveBeenCalledWith('2026-10-04', undefined)
      expect(older.entries.map((e) => e.kcal)).toEqual([300])

      // A day in the window never asks the server.
      await getDay('2026-10-05')
      expect(loadServerDay).toHaveBeenCalledTimes(1)

      configureRepo({ loadServerDay: async () => { throw new ApiError('unreachable', 'The server cannot be reached.') } })
      const offline = await getDay('2026-10-04').catch((e: unknown) => e) as ApiError
      expect(offline.kind).toBe('unreachable')
      expect(offline.message).toBe('Not available offline')
    })

    const olderId = '22222222-2222-4222-8222-222222222222'
    function olderEntry(date: string, grams = 100) {
      return {
        id: olderId, date, kind: 'Food' as const, foodId: 7, foodUid: 'aaaaaaaa-0000-4000-8000-000000000007', foodName: 'Buckwheat', note: null,
        manufacturerName: 'Mistral', grams, portionFraction: null, kcal: (110 * grams) / 100, protein: (4.2 * grams) / 100, fat: (1.1 * grams) / 100, carbs: (21.3 * grams) / 100,
        kcalPerPortion: null, proteinPerPortion: null, fatPerPortion: null, carbsPerPortion: null,
        kcalPer100g: 110, proteinPer100g: 4.2, fatPer100g: 1.1, carbsPer100g: 21.3,
      }
    }

    it('reads an older day from the server and leaves none of its entries in the store', async () => {
      configureRepo({ loadServerDay: async (date: string) => ({ date, totals: { kcal: 110, protein: 4.2, fat: 1.1, carbs: 21.3 }, entries: [olderEntry(date)] }) })

      const day = await getDay('2026-09-20')

      expect(day.entries.map((e) => [e.id, e.foodId, e.manufacturerName, e.kcal])).toEqual([[olderId, 'aaaaaaaa-0000-4000-8000-000000000007', 'Mistral', 110]])
      expect(day.totals.kcal).toBe(110)
      const db = await getLocalDb()
      expect(await db.getAll('entries')).toEqual([])
      expect(await listOutbox()).toEqual([])
    })

    it('refuses to change or delete an entry of an older day while offline, with a clear message', async () => {
      const updateServerEntry = vi.fn()
      const deleteServerEntry = vi.fn()
      configureRepo({ isOnline: () => false, updateServerEntry, deleteServerEntry })

      const edit = await updateEntry(olderId, { date: '2026-09-20', grams: 200, portionFraction: null }).catch((e: unknown) => e) as ApiError
      const remove = await deleteEntry(olderId).catch((e: unknown) => e) as ApiError

      expect(edit.message).toBe(OLDER_DAY_OFFLINE)
      expect(remove.message).toBe(OLDER_DAY_OFFLINE)
      expect(updateServerEntry).not.toHaveBeenCalled()
      expect(deleteServerEntry).not.toHaveBeenCalled()
      expect(await listOutbox()).toEqual([])
    })

    it('changes and deletes an entry of an older day on the server when online, not through the outbox', async () => {
      const updateServerEntry = vi.fn(async (_id: string, body: { date: string; grams: number | null }) => olderEntry(body.date, body.grams ?? 100))
      const deleteServerEntry = vi.fn(async () => undefined)
      configureRepo({ isOnline: () => true, updateServerEntry, deleteServerEntry })

      const view = await updateEntry(olderId, { date: '2026-09-20', grams: 200, portionFraction: null })
      await deleteEntry(olderId)

      expect(updateServerEntry).toHaveBeenCalledWith(olderId, { date: '2026-09-20', grams: 200, portionFraction: null }, undefined)
      expect(deleteServerEntry).toHaveBeenCalledWith(olderId, undefined)
      expect([view.id, view.foodId, view.kcal]).toEqual([olderId, 'aaaaaaaa-0000-4000-8000-000000000007', 220])
      expect(await listOutbox()).toEqual([])
      const db = await getLocalDb()
      expect(await db.getAll('entries')).toEqual([])
    })
  })

  it('opens one database with the stores of the design', async () => {
    const db = await getLocalDb()
    expect([...db.objectStoreNames].sort()).toEqual(['entries', 'foods', 'manufacturers', 'meta', 'outbox', 'shadows'])
  })

  describe('barcodes', () => {
    const KEFIR_CODE = '4600605012345'

    it('finds a food by its barcode from the device copy, offline', async () => {
      configureRepo({ isOnline: () => false })
      const fetchMock = vi.fn()
      vi.stubGlobal('fetch', fetchMock)
      const foodId = await logNewFood(foodInput({ name: 'Kefir 2.5%', barcode: '4600 6050 12345' }))

      const found = await findFoodByBarcode(KEFIR_CODE)

      expect(found).toMatchObject({ id: foodId, name: 'Kefir 2.5%', barcode: KEFIR_CODE })
      expect(fetchMock).not.toHaveBeenCalled()
      const ops = await listOutbox()
      expect(ops[0].op.food?.barcode).toBe(KEFIR_CODE)
      configureRepo({ isOnline: () => navigator.onLine })
    })

    it('skips an archived food', async () => {
      const foodId = await logNewFood(foodInput({ name: 'Kefir 2.5%', barcode: KEFIR_CODE }))
      await archiveFood(foodId)

      expect(await findFoodByBarcode(KEFIR_CODE)).toBeNull()
    })

    it('refuses a second food with the same barcode and names the first', async () => {
      const danone = await createManufacturer('Danone')
      await logNewFood(foodInput({ name: 'Kefir 2.5%', manufacturerId: danone.id, barcode: KEFIR_CODE }))

      const error = await createEntry({ id: id(), date: TODAY, foodId: null, newFood: foodInput({ name: 'Kefir 1%', barcode: KEFIR_CODE }), grams: 200, portionFraction: null })
        .catch((e: unknown) => e)

      expect(error).toBeInstanceOf(ApiError)
      expect((error as ApiError).fieldErrors['newFood.barcode']).toEqual(['Kefir 2.5% · Danone already has this barcode'])
      expect((await searchFoods('Kefir 1%')).length).toBe(0)
    })

    it('allows the barcode on a new food once the old one is archived', async () => {
      const oldId = await logNewFood(foodInput({ name: 'Kefir 2.5%', barcode: KEFIR_CODE }))
      await archiveFood(oldId)

      const newId = await logNewFood(foodInput({ name: 'Kefir 2.5% new recipe', barcode: KEFIR_CODE }))

      expect((await findFoodByBarcode(KEFIR_CODE))?.id).toBe(newId)
    })

    it('checks the barcode on a food edit, clears it with an empty value, and refuses a wrong check digit', async () => {
      const kefir = await logNewFood(foodInput({ name: 'Kefir 2.5%', barcode: KEFIR_CODE }))
      const milk = await logNewFood(foodInput({ name: 'Milk 3.2%' }))

      const taken = await updateFood(milk, foodInput({ name: 'Milk 3.2%', barcode: KEFIR_CODE })).catch((e: unknown) => e)
      expect((taken as ApiError).fieldErrors.barcode).toEqual(['Kefir 2.5% already has this barcode'])

      const wrong = await updateFood(milk, foodInput({ name: 'Milk 3.2%', barcode: '4600605012346' })).catch((e: unknown) => e)
      expect((wrong as ApiError).fieldErrors.barcode).toEqual(["Barcode check digit doesn't match: check the digits"])

      await updateFood(kefir, foodInput({ name: 'Kefir 2.5%', barcode: null }))
      expect(await findFoodByBarcode(KEFIR_CODE)).toBeNull()
      await updateFood(milk, foodInput({ name: 'Milk 3.2%', barcode: '036000291452' }))
      expect((await getFood(milk)).barcode).toBe('0036000291452')
    })

    it('lists the barcode match first in the device search, before a favourite', async () => {
      // The favourite's name holds the typed digits too, so both match the query.
      const favourite = await logNewFood(foodInput({ name: 'Yoghurt 4600605012345 batch', isFavorite: true }))
      const kefir = await logNewFood(foodInput({ name: 'Kefir 2.5%', barcode: KEFIR_CODE }))

      const results = await searchFoods(KEFIR_CODE)
      expect(results.map((r) => r.id)).toEqual([kefir, favourite])

      const upcE = await logNewFood(foodInput({ name: 'Gum', barcode: '0042100005264' }))
      expect((await searchFoods('04252614')).map((r) => r.id)).toEqual([upcE])
    })

    it('keeps existing foods when the store is upgraded to the barcode index', async () => {
      await closeLocalDb()
      vi.stubGlobal('indexedDB', new IDBFactory())
      // A device copy as version 1 of the app left it: no barcode index, foods without the field.
      const v1 = await openDB(`${DB_NAME}.user.${localAccountId()}`, 1, {
        upgrade(db) {
          db.createObjectStore('manufacturers', { keyPath: 'uid' }).createIndex('searchName', 'searchName')
          db.createObjectStore('foods', { keyPath: 'uid' }).createIndex('manufacturerUid', 'manufacturerUid')
          db.createObjectStore('entries', { keyPath: 'id' }).createIndex('date', 'date')
          const outbox = db.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true })
          outbox.createIndex('itemKey', 'itemKey')
          outbox.createIndex('opId', 'opId', { unique: true })
          db.createObjectStore('shadows', { keyPath: 'itemKey' })
          db.createObjectStore('meta')
        },
      })
      await v1.put('foods', {
        uid: 'a0000000-0000-4000-8000-000000000001', name: 'Buckwheat', searchName: 'buckwheat', manufacturerUid: null, isFavorite: false,
        basis: 'Per100g', kcal: 110, protein: 4.2, fat: 1.1, carbs: 21.3, standardPortionGrams: null, source: 'Manual', useCount: 3,
        lastUsedAt: null, isArchived: false, editedAt: '2026-11-01T08:00:00Z', portions: [],
      })
      v1.close()

      const db = await getLocalDb()

      expect(db.version).toBe(DB_VERSION)
      expect([...db.transaction('foods').store.indexNames]).toContain('barcode')
      const [food] = await searchFoods('buck')
      expect(food).toMatchObject({ name: 'Buckwheat', kcal: 110, barcode: null })
      expect(await findFoodByBarcode(KEFIR_CODE)).toBeNull()
    })
  })
})
