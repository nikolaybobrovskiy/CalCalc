// Voice entry on the add screen (design item 77): the server's answer from the history state goes
// into the add form as is. One matched item opens the amount form with the food and amount filled;
// several open the list with "ml counted as g", "not in your foods", Change food, Remove and Save
// all. Saving goes through the device's store and outbox for the viewed day; Cancel saves nothing.
// The real data layer runs on fake IndexedDB.
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { h, type Component } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { ApiError } from '@/api/client'
import type { EntryTextItem, EntryTextView, FoodInput } from '@/api/types'
import { SEARCH_DEBOUNCE_MS } from '@/composables/useFoodSearch'
import { closeLocalDb, localAccountId, selectLocalAccount } from '@/data/db'
import { archiveFood, configureRepo, createEntry, listOutbox } from '@/data/repo'
import AddView from './AddView.vue'

const api = vi.hoisted(() => ({ getHealth: vi.fn() }))
vi.mock('@/api/client', async (importOriginal) => ({ ...await importOriginal<typeof import('@/api/client')>(), ...api }))

const DATE = '2026-10-28'
const EARLIER = '2026-10-20'

const Stub: Component = { render: () => h('p', 'day screen') }
let router: Router
let wrapper: VueWrapper
let kefir: string
let curry: string
let bread: string
let seeded = 0

function food(name: string, change: Partial<FoodInput> = {}): FoodInput {
  return {
    name, manufacturerId: null, basis: 'Per100g', kcal: 53, protein: 2.9, fat: 2.5, carbs: 4,
    standardPortionGrams: null, isFavorite: false, source: 'Manual', portions: [], ...change,
  }
}

/** Creates a food on the device (with an entry on an earlier day) and returns its uid. */
async function seed(input: FoodInput): Promise<string> {
  seeded++
  const id = `cccccccc-0000-4000-8000-${String(seeded).padStart(12, '0')}`
  const entry = await createEntry({ id, date: EARLIER, foodId: null, newFood: input, grams: input.basis === 'Per100g' ? 100 : null, portionFraction: input.basis === 'PerPortion' ? 1 : null })
  return entry.data.foodId!
}

function item(foodUid: string, change: Partial<EntryTextItem> = {}): EntryTextItem {
  return {
    spokenName: 'кефир', foodUid, name: 'Кефир 2,5%', manufacturerName: null, basis: 'Per100g', standardPortionGrams: null,
    grams: 250, portionFraction: null, mlAsGrams: false, totals: null, ...change,
  }
}

async function open(view: EntryTextView, owner: string | null = localAccountId(), expectVoice = true): Promise<void> {
  api.getHealth.mockResolvedValue({ status: 'ok', apiVersion: 4, database: 'ok', recognitionEnabled: true, voiceEntryEnabled: true })
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'today', component: Stub },
      { path: '/day/:date', name: 'day', component: Stub },
      { path: '/add', name: 'add', component: AddView },
      { path: '/food/:id', name: 'food', component: Stub },
    ],
  })
  await router.push({ name: 'add', query: { date: DATE } })
  // The app uses the browser history, where the day screen leaves the answer.
  window.history.replaceState({ calcalcUserId: owner, voice: JSON.stringify(view) }, '')
  wrapper = mount(RouterView, { global: { plugins: [router] }, attachTo: document.body })
  // The foods are looked up in fake IndexedDB, which answers on later ticks.
  if (expectVoice) await vi.waitFor(() => {
    if (!wrapper.find('.amount-panel, [data-test="voice-list"]').exists()) {
      throw new Error('The voice answer is not open yet.')
    }
  })
  await flushPromises()
}

/** The entries of the viewed day waiting in the outbox. */
async function entriesForDay(): Promise<{ foodUid: string | null; grams: number | null; portionFraction: number | null }[]> {
  return (await listOutbox())
    .map((r) => r.op.entry)
    .filter((entry) => entry != null && entry.date === DATE)
    .map((entry) => ({ foodUid: entry!.foodUid, grams: entry!.grams, portionFraction: entry!.portionFraction }))
}

const rows = () => wrapper.findAll('[data-test="voice-row"]')

beforeEach(async () => {
  vi.stubGlobal('indexedDB', new IDBFactory())
  await closeLocalDb()
  configureRepo({ loadServerDay: async () => { throw new ApiError('unreachable', 'The server cannot be reached.') } })
  seeded = 0
  kefir = await seed(food('Кефир 2,5%'))
  curry = await seed(food('Курица карри', { basis: 'PerPortion', kcal: 520, protein: 32, fat: 18.5, carbs: 55, standardPortionGrams: 350 }))
  bread = await seed(food('Хлеб бородинский', { kcal: 250, protein: 6.8, fat: 1.3, carbs: 40.9, standardPortionGrams: 30 }))
})

afterEach(async () => {
  wrapper?.unmount()
  window.history.replaceState(null, '')
  await closeLocalDb()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('voice history ownership', () => {
  it.each(['00000000-0000-4000-8000-000000000001', null])('ignores another account or legacy unscoped answer (%s)', async (owner) => {
    await selectLocalAccount({ id: '00000000-0000-4000-8000-000000000002', isLegacyOwner: false })
    await open({ correlationId: 'private', items: [], notFound: ['A private spoken meal'] }, owner, false)
    expect(wrapper.find('[data-test="voice-list"], .amount-panel').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('A private spoken meal')
    expect(await entriesForDay()).toEqual([])
  })
})

describe('one matched item', () => {
  it('opens the add form with the food selected and the amount filled', async () => {
    await open({ correlationId: 'c1', items: [item(kefir, { mlAsGrams: true })], notFound: [] })

    expect(wrapper.find('.amount-panel .food-name').text()).toBe('Кефир 2,5%')
    expect((wrapper.find('[data-test="amount-grams"]').element as HTMLInputElement).value).toBe('250')
    expect(wrapper.find('[data-test="amount-preview"]').text()).toContain('132.5 kcal')
    expect(wrapper.find('[data-test="voice-ml"]').text()).toBe('ml counted as g')
    // Nothing is saved until Save.
    expect(await entriesForDay()).toEqual([])

    await wrapper.find('[data-test="amount-save"]').trigger('click')
    await flushPromises()

    expect(await entriesForDay()).toEqual([{ foodUid: kefir, grams: 250, portionFraction: null }])
    expect(router.currentRoute.value.name).toBe('day')
  })

  it('fills portions for a per-portion food', async () => {
    await open({ correlationId: 'c1', items: [item(curry, { basis: 'PerPortion', grams: null, portionFraction: 2, standardPortionGrams: 350 })], notFound: [] })

    expect((wrapper.find('[data-test="amount-fraction"]').element as HTMLInputElement).value).toBe('2')
    expect(wrapper.find('[data-test="voice-ml"]').exists()).toBe(false)
  })

  it('reads the answer once: it is removed from the history state', async () => {
    await open({ correlationId: 'c1', items: [item(kefir)], notFound: [] })

    expect((window.history.state as { voice?: string } | null)?.voice).toBeUndefined()
  })
})

describe('several items', () => {
  const answer = (): EntryTextView => ({
    correlationId: 'c2',
    items: [
      item(kefir, { mlAsGrams: true }),
      item(bread, { spokenName: 'хлеб', name: 'Хлеб бородинский', grams: 60, portionFraction: 2, standardPortionGrams: 30 }),
      // Matched on the server but not on this device yet.
      item('dddddddd-0000-4000-8000-000000000009', { spokenName: 'сырок' }),
    ],
    notFound: ['оливье'],
  })

  it('opens the list with each row editable, ml counted as g and the foods not found', async () => {
    await open(answer())

    expect(rows()).toHaveLength(4)
    expect(rows()[0].text()).toContain('Кефир 2,5%')
    expect((rows()[0].find('[data-test="voice-grams"]').element as HTMLInputElement).value).toBe('250')
    expect(rows()[0].find('[data-test="voice-ml"]').text()).toBe('ml counted as g')
    expect(rows()[0].find('[data-test="voice-kcal"]').text()).toBe('132.5 kcal')
    expect((rows()[1].find('[data-test="voice-grams"]').element as HTMLInputElement).value).toBe('60')
    expect(rows()[1].find('[data-test="voice-kcal"]').text()).toBe('150 kcal')
    expect(rows()[1].find('[data-test="voice-ml"]').exists()).toBe(false)
    expect(rows()[2].text()).toContain('сырок')
    expect(rows()[2].find('[data-test="voice-not-found"]').text()).toContain('not in your foods')
    expect(rows()[3].text()).toContain('оливье')
    expect(rows()[3].find('[data-test="voice-not-found"]').exists()).toBe(true)
  })

  it('Save all logs the foods for the viewed day and never a food not found', async () => {
    await open(answer())
    await rows()[0].find('[data-test="voice-grams"]').setValue('200')

    await wrapper.find('[data-test="voice-save-all"]').trigger('click')
    await vi.waitFor(() => expect(router.currentRoute.value.name).toBe('day'))

    expect(await entriesForDay()).toEqual([
      { foodUid: kefir, grams: 200, portionFraction: null },
      { foodUid: bread, grams: 60, portionFraction: 2 },
    ])
    // No food was created: only the three seeded ones exist in the outbox.
    expect((await listOutbox()).filter((r) => r.op.type === 'UpsertFood')).toHaveLength(3)
  })

  it('Save all waits for an amount on every food', async () => {
    await open(answer())
    await rows()[0].find('[data-test="voice-grams"]').setValue('')

    expect(wrapper.find('[data-test="voice-save-all"]').attributes('disabled')).toBeDefined()
  })

  it('an amount outside the entry limits is marked and blocks Save all', async () => {
    await open(answer())
    await rows()[0].find('[data-test="voice-grams"]').setValue('6000')

    expect(rows()[0].find('[data-test="voice-amount-error"]').text()).toContain('at most 5000')
    expect(wrapper.find('[data-test="voice-save-all"]').attributes('disabled')).toBeDefined()

    await rows()[0].find('[data-test="voice-grams"]').setValue('250.25')
    expect(wrapper.find('[data-test="voice-save-all"]').attributes('disabled')).toBeDefined()

    await rows()[0].find('[data-test="voice-grams"]').setValue('250.5')
    expect(rows()[0].find('[data-test="voice-amount-error"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="voice-save-all"]').attributes('disabled')).toBeUndefined()
    expect(await entriesForDay()).toEqual([])
  })

  it('Remove drops a row, and Change food replaces its food from the search', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await open(answer())

    await rows()[0].find('[data-test="voice-remove"]').trigger('click')
    expect(rows()).toHaveLength(3)

    // "Find food" for "оливье": the search opens with the spoken name; choose the curry instead.
    await rows()[2].find('[data-test="voice-find"]').trigger('click')
    expect(wrapper.find('[data-test="voice-picking"]').text()).toContain('оливье')
    const input = wrapper.find('[data-test="search-input"]')
    expect((input.element as HTMLInputElement).value).toBe('оливье')
    await input.setValue('карри')
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS + 10)
    vi.useRealTimers()
    await vi.waitFor(() => expect(wrapper.findAll('[data-test="food-result"]').map((r) => r.text()).join()).toContain('Курица карри'))
    // A food is chosen from the user's own foods only: no "Create" row.
    expect(wrapper.find('[data-test="create-food"]').exists()).toBe(false)
    const result = wrapper.findAll('[data-test="food-result"]').find((r) => r.text().includes('Курица карри'))!
    await result.find('button.pick').trigger('click')
    await flushPromises()

    expect(rows()).toHaveLength(3)
    expect(rows()[2].text()).toContain('Курица карри')
    expect((rows()[2].find('[data-test="voice-fraction"]').element as HTMLInputElement).value).toBe('1')

    await wrapper.find('[data-test="voice-save-all"]').trigger('click')
    await vi.waitFor(() => expect(router.currentRoute.value.name).toBe('day'))
    expect(await entriesForDay()).toEqual([
      { foodUid: bread, grams: 60, portionFraction: 2 },
      { foodUid: curry, grams: 350, portionFraction: 1 },
    ])
  })

  it('Cancel discards everything and saves nothing', async () => {
    await open(answer())

    await wrapper.find('[data-test="voice-list-cancel"]').trigger('click')
    await flushPromises()

    expect(await entriesForDay()).toEqual([])
    expect(router.currentRoute.value.name).toBe('day')
  })

  it('a food archived on this device is not found', async () => {
    await archiveFood(bread)
    await open(answer())

    // Matched rows first, then the names not found.
    expect(rows()[1].text()).toContain('хлеб')
    expect(rows()[1].find('[data-test="voice-not-found"]').exists()).toBe(true)
    expect(rows().filter((r) => r.find('[data-test="voice-not-found"]').exists())).toHaveLength(3)
  })
})
