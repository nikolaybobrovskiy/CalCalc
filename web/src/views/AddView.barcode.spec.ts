// The barcode on the add screen (design: Barcodes, items 72 and 73): a scan of an own food picks it
// without the server, an unknown code is looked up in Open Food Facts through the server (or says
// it needs a connection), a found product opens the prefilled create form, the failure messages,
// typed barcodes, and the abort rules. The scanner, the device store and the server are faked.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { h, type Component } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import type { OpenFoodFactsResult } from '@/api/client'
import type { EntryCreate, FoodSearchItem, OpenFoodFactsLookup } from '@/api/types'
import BarcodeButton from '@/components/BarcodeButton.vue'
import { SEARCH_DEBOUNCE_MS } from '@/composables/useFoodSearch'
import AddView from './AddView.vue'

const api = vi.hoisted(() => ({
  getHealth: vi.fn(),
  lookupOpenFoodFacts: vi.fn(),
}))
const repo = vi.hoisted(() => ({
  searchFoods: vi.fn(),
  findFoodByBarcode: vi.fn(),
  searchManufacturers: vi.fn(),
  findManufacturerByName: vi.fn(),
  createManufacturer: vi.fn(),
  createEntry: vi.fn(),
}))

vi.mock('@/api/client', async (importOriginal) => ({ ...await importOriginal<typeof import('@/api/client')>(), ...api }))
vi.mock('@/data/repo', async (importOriginal) => ({ ...await importOriginal<typeof import('@/data/repo')>(), ...repo }))

const KEFIR: FoodSearchItem = {
  id: 'f-1', name: 'Kefir 2.5%', manufacturerId: 'm-1', manufacturerName: 'Prostokvashino', isFavorite: false,
  basis: 'Per100g', kcal: 53, protein: 2.9, fat: 2.5, carbs: 4, standardPortionGrams: null, portions: [], barcode: '4600605012345',
}

const NUTELLA: OpenFoodFactsLookup = {
  barcode: '3017624010701',
  proposal: { name: 'Nutella', manufacturer: 'Ferrero', basis: 'Per100g', kcal: 539, protein: 6.3, fat: 30.9, carbs: 57.5 },
  missing: [],
  kcalFromKj: false,
  unit: 'grams',
}

const Stub: Component = { render: () => h('p', 'day screen') }
let router: Router
let wrapper: VueWrapper

function setOnline(value: boolean): void {
  Object.defineProperty(navigator, 'onLine', { value, configurable: true })
}

async function open(recognitionEnabled = false): Promise<void> {
  api.getHealth.mockResolvedValue({ status: 'ok', apiVersion: 5, database: 'ok', recognitionEnabled, openFoodFactsEnabled: true })
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'today', component: Stub },
      { path: '/day/:date', name: 'day', component: Stub },
      { path: '/add', name: 'add', component: AddView },
      { path: '/food/:id', name: 'food', component: Stub },
    ],
  })
  await router.push({ name: 'add', query: { date: '2026-11-03' } })
  wrapper = mount(RouterView, { global: { plugins: [router] }, attachTo: document.body })
  await flushPromises()
}

/** A scan as the scanner reports it: the normalised code of the first good read. */
async function scan(code: string): Promise<void> {
  wrapper.findComponent(BarcodeButton).vm.$emit('code', code)
  await flushPromises()
}

async function type(text: string): Promise<void> {
  await wrapper.find('[data-test="search-input"]').setValue(text)
  await new Promise((resolve) => setTimeout(resolve, SEARCH_DEBOUNCE_MS + 50))
  await flushPromises()
}

function found(lookup: OpenFoodFactsLookup = NUTELLA): OpenFoodFactsResult {
  return { kind: 'found', lookup }
}

const value = (selector: string): string => (wrapper.find(selector).element as HTMLInputElement).value

describe('AddView barcode', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setOnline(true)
    repo.searchFoods.mockResolvedValue([])
    repo.findFoodByBarcode.mockResolvedValue(null)
    repo.searchManufacturers.mockResolvedValue([])
    repo.findManufacturerByName.mockResolvedValue(null)
  })

  afterEach(() => {
    wrapper?.unmount()
    setOnline(true)
    vi.restoreAllMocks()
  })

  it('opens the amount panel for a scanned own food without calling the server', async () => {
    await open()
    repo.findFoodByBarcode.mockResolvedValue(KEFIR)

    await scan('4600605012345')

    expect(repo.findFoodByBarcode).toHaveBeenCalledWith('4600605012345')
    expect(wrapper.text()).toContain('Edit food')
    expect(wrapper.text()).toContain('Kefir 2.5%')
    expect(api.lookupOpenFoodFacts).not.toHaveBeenCalled()
  })

  it('says a lookup needs a connection when the code is not an own food and the device is offline', async () => {
    await open()
    setOnline(false)

    await scan('3017624010701')

    expect(wrapper.find('[data-test="barcode-message"]').text()).toBe('Not in your foods. Looking it up in Open Food Facts needs a connection.')
    expect(wrapper.find('[data-test="barcode-create-food"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="barcode-result"] [data-test="barcode-button"]').text()).toBe('Scan again')
    expect(api.lookupOpenFoodFacts).not.toHaveBeenCalled()
  })

  it('opens the prefilled form for a product found in Open Food Facts and saves food and entry once', async () => {
    await open()
    repo.findManufacturerByName.mockResolvedValue({ id: 'm-7', name: 'Ferrero' })
    api.lookupOpenFoodFacts.mockResolvedValue(found())
    repo.createEntry.mockImplementation(async (body: EntryCreate) => ({
      status: 201,
      data: { id: body.id, date: body.date, kind: 'Food', foodId: 'f-new', foodName: 'Nutella', note: null, manufacturerName: 'Ferrero', grams: 20, portionFraction: null, kcal: 107.8, protein: 1.3, fat: 6.2, carbs: 11.5, kcalPerPortion: null, proteinPerPortion: null, fatPerPortion: null, carbsPerPortion: null, kcalPer100g: 539, proteinPer100g: 6.3, fatPer100g: 30.9, carbsPer100g: 57.5 },
    }))

    await scan('3017624010701')

    expect(api.lookupOpenFoodFacts).toHaveBeenCalledWith('3017624010701', expect.any(AbortSignal))
    expect(repo.findManufacturerByName).toHaveBeenCalledWith('Ferrero')
    expect(wrapper.find('[data-test="off-note"]').text()).toBe('From Open Food Facts: check the values against the package.')
    expect(value('[data-test="food-name"]')).toBe('Nutella')
    expect(value('[data-test="manufacturer-input"]')).toBe('Ferrero')
    expect(value('#food-kcal')).toBe('539')
    expect(value('#food-fat')).toBe('30.9')
    expect(value('[data-test="food-barcode"]')).toBe('3017624010701')
    expect(repo.createEntry).not.toHaveBeenCalled()

    await wrapper.find('[data-test="food-amount"]').setValue('20')
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(repo.createEntry).toHaveBeenCalledTimes(1)
    expect(repo.createEntry.mock.calls[0][0]).toMatchObject({
      foodId: null,
      grams: 20,
      newFood: { name: 'Nutella', manufacturerId: 'm-7', basis: 'Per100g', kcal: 539, protein: 6.3, fat: 30.9, carbs: 57.5, source: 'OpenFoodFacts', barcode: '3017624010701' },
    })
  })

  it('only proposes an unknown brand and marks the fields Open Food Facts lacks', async () => {
    await open()
    api.lookupOpenFoodFacts.mockResolvedValue(found({
      ...NUTELLA,
      proposal: { ...NUTELLA.proposal, kcal: 532.5, fat: null },
      missing: ['fat'],
      kcalFromKj: true,
    }))

    await scan('3017624010701')

    expect(wrapper.find('[data-test="manufacturer-create"]').text()).toBe("Create 'Ferrero'")
    expect(repo.createManufacturer).not.toHaveBeenCalled()
    expect(value('#food-fat')).toBe('')
    expect(wrapper.find('[data-test="off-missing-fat"]').text()).toBe('not in Open Food Facts')
    expect(wrapper.find('[data-test="off-missing-protein"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="off-kcal-from-kj"]').text()).toBe('worked out from kJ')
  })

  it.each([
    ['volume', "Open Food Facts gives this product's values per 100 ml; enter them per 100 g from the package."],
    ['unknown', "Open Food Facts doesn't say whether the values are per 100 g or per 100 ml; enter them per 100 g from the package."],
  ] as const)('shows the note for unit = %s with the values empty', async (unit, note) => {
    await open()
    api.lookupOpenFoodFacts.mockResolvedValue(found({
      barcode: '4600605012345',
      proposal: { name: 'Milk 3.2%', manufacturer: 'Prostokvashino', basis: 'Per100g', kcal: null, protein: null, fat: null, carbs: null },
      missing: ['kcal', 'protein', 'fat', 'carbs'],
      kcalFromKj: false,
      unit,
    }))

    await scan('4600605012345')

    expect(wrapper.find('[data-test="off-note"]').text()).toContain(note)
    for (const key of ['kcal', 'protein', 'fat', 'carbs']) {
      expect(value(`#food-${key}`)).toBe('')
      expect(wrapper.find(`[data-test="off-missing-${key}"]`).exists()).toBe(true)
    }
    expect(value('[data-test="food-name"]')).toBe('Milk 3.2%')
  })

  it('saves nothing when the prefilled form is left', async () => {
    await open()
    api.lookupOpenFoodFacts.mockResolvedValue(found())
    vi.spyOn(window, 'confirm').mockReturnValue(true)

    await scan('3017624010701')
    await wrapper.find('[aria-label="Back to search"]').trigger('click')
    await flushPromises()

    expect(wrapper.find('[data-test="search-input"]').exists()).toBe(true)
    expect(repo.createEntry).not.toHaveBeenCalled()
    expect(repo.createManufacturer).not.toHaveBeenCalled()
  })

  it.each([
    [{ kind: 'not_found' }, 'Not found in Open Food Facts', false],
    [{ kind: 'disabled' }, 'Open Food Facts lookup is off', false],
    [{ kind: 'rate_limited' }, 'Too many lookups; try again in a minute', true],
    [{ kind: 'failed', category: 'timeout' }, "Open Food Facts didn't answer", true],
    [{ kind: 'server_unreachable' }, "The server can't be reached", true],
  ] as [OpenFoodFactsResult, string, boolean][])('shows the message for %o', async (result, message, retry) => {
    await open()
    api.lookupOpenFoodFacts.mockResolvedValue(result)

    await scan('4600605012345')

    expect(wrapper.find('[data-test="barcode-message"]').text()).toBe(message)
    expect(wrapper.find('[data-test="barcode-create-food"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="barcode-retry"]').exists()).toBe(retry)
    expect(repo.createEntry).not.toHaveBeenCalled()
  })

  it('retries the lookup and opens the form once it answers', async () => {
    await open()
    api.lookupOpenFoodFacts.mockResolvedValueOnce({ kind: 'failed', category: 'timeout' }).mockResolvedValueOnce(found())

    await scan('3017624010701')
    await wrapper.find('[data-test="barcode-retry"]').trigger('click')
    await flushPromises()

    expect(api.lookupOpenFoodFacts).toHaveBeenCalledTimes(2)
    expect(value('[data-test="food-name"]')).toBe('Nutella')
  })

  it('checks existing foods again on Retry and skips Open Food Facts when the product now exists', async () => {
    await open()
    api.lookupOpenFoodFacts.mockResolvedValue({ kind: 'failed', category: 'timeout' })
    await scan(KEFIR.barcode!)
    expect(api.lookupOpenFoodFacts).toHaveBeenCalledTimes(1)

    // A sync or another local edit added the product since the failed lookup.
    repo.findFoodByBarcode.mockResolvedValue(KEFIR)
    await wrapper.find('[data-test="barcode-retry"]').trigger('click')
    await flushPromises()

    expect(repo.findFoodByBarcode).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain('Kefir 2.5%')
    expect(wrapper.text()).toContain('Edit food')
    expect(api.lookupOpenFoodFacts).toHaveBeenCalledTimes(1)
    expect(wrapper.find('[data-test="food-name"]').exists()).toBe(false)
  })

  it('opens the form with only the barcode from "Create food with this barcode"', async () => {
    await open()
    api.lookupOpenFoodFacts.mockResolvedValue({ kind: 'not_found' })

    await scan('4600605012345')
    await wrapper.find('[data-test="barcode-create-food"]').trigger('click')
    await flushPromises()

    expect(value('[data-test="food-barcode"]')).toBe('4600605012345')
    expect(value('[data-test="food-name"]')).toBe('')
    expect(wrapper.find('[data-test="off-note"]').exists()).toBe(false)
  })

  it('finds a food by typed barcode digits', async () => {
    await open()
    repo.searchFoods.mockResolvedValue([KEFIR])

    await type('4600605012345')

    expect(repo.searchFoods).toHaveBeenLastCalledWith('4600605012345', expect.any(Number), expect.any(AbortSignal))
    expect(wrapper.findAll('[data-test="food-result"]').map((r) => r.text())).toEqual([expect.stringContaining('Kefir 2.5%')])
    expect(wrapper.find('[data-test="barcode-lookup"]').exists()).toBe(false)
  })

  it('finds a food stored as 0042100005264 by the typed UPC-E 04252614', async () => {
    await open()
    repo.searchFoods.mockResolvedValue([{ ...KEFIR, id: 'f-2', name: 'Chewing gum', barcode: '0042100005264' }])

    await type('04252614')

    expect(wrapper.text()).toContain('Chewing gum')
    expect(wrapper.find('[data-test="barcode-lookup"]').exists()).toBe(false)
  })

  it('offers the lookup and create rows for an unknown typed code and calls nothing until the lookup row is tapped', async () => {
    await open()
    api.lookupOpenFoodFacts.mockResolvedValue(found())

    await type('3017624010701')

    expect(wrapper.find('[data-test="barcode-lookup"]').text()).toBe('Look up 3017624010701 in Open Food Facts')
    expect(wrapper.find('[data-test="barcode-create"]').text()).toBe('Create food with barcode 3017624010701')
    expect(wrapper.find('[data-test="create-food"]').exists()).toBe(false)
    expect(api.lookupOpenFoodFacts).not.toHaveBeenCalled()

    await wrapper.find('[data-test="barcode-lookup"]').trigger('click')
    await flushPromises()

    expect(api.lookupOpenFoodFacts).toHaveBeenCalledTimes(1)
    expect(value('[data-test="food-name"]')).toBe('Nutella')
  })

  it('rechecks the database before a typed-code lookup and picks an existing product', async () => {
    await open()
    await type(KEFIR.barcode!)
    expect(wrapper.find('[data-test="barcode-lookup"]').exists()).toBe(true)

    repo.findFoodByBarcode.mockResolvedValue(KEFIR)
    await wrapper.find('[data-test="barcode-lookup"]').trigger('click')
    await flushPromises()

    expect(repo.findFoodByBarcode).toHaveBeenCalledWith(KEFIR.barcode)
    expect(wrapper.text()).toContain('Kefir 2.5%')
    expect(wrapper.text()).toContain('Edit food')
    expect(api.lookupOpenFoodFacts).not.toHaveBeenCalled()
    expect(wrapper.find('[data-test="food-name"]').exists()).toBe(false)
  })

  it('waits for the database miss before asking Open Food Facts for a typed code', async () => {
    await open()
    await type(NUTELLA.barcode)
    let finish: (food: FoodSearchItem | null) => void = () => {}
    repo.findFoodByBarcode.mockImplementation(() => new Promise<FoodSearchItem | null>((resolve) => { finish = resolve }))
    api.lookupOpenFoodFacts.mockResolvedValue(found())

    await wrapper.find('[data-test="barcode-lookup"]').trigger('click')
    await flushPromises()
    expect(repo.findFoodByBarcode).toHaveBeenCalledWith(NUTELLA.barcode)
    expect(api.lookupOpenFoodFacts).not.toHaveBeenCalled()

    finish(null)
    await flushPromises()
    expect(api.lookupOpenFoodFacts).toHaveBeenCalledTimes(1)
    expect(value('[data-test="food-name"]')).toBe('Nutella')
  })

  it('does not treat a database read failure as a missing product', async () => {
    await open()
    await type(NUTELLA.barcode)
    repo.findFoodByBarcode.mockRejectedValueOnce(new Error('Device store unavailable'))

    await wrapper.find('[data-test="barcode-lookup"]').trigger('click')
    await flushPromises()

    expect(wrapper.find('[data-test="barcode-message"]').text()).toBe('Your foods could not be read on this device.')
    expect(api.lookupOpenFoodFacts).not.toHaveBeenCalled()
  })

  it('drops a pending database lookup when the user changes the typed code', async () => {
    await open()
    await type(NUTELLA.barcode)
    let finish: (food: FoodSearchItem | null) => void = () => {}
    repo.findFoodByBarcode.mockImplementationOnce(() => new Promise<FoodSearchItem | null>((resolve) => { finish = resolve }))

    await wrapper.find('[data-test="barcode-lookup"]').trigger('click')
    await flushPromises()
    await wrapper.find('[data-test="search-input"]').setValue('milk')
    finish(null)
    await flushPromises()

    expect(api.lookupOpenFoodFacts).not.toHaveBeenCalled()
    expect(wrapper.find('[data-test="food-name"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="barcode-result"]').exists()).toBe(false)
  })

  it('greys the lookup row offline', async () => {
    setOnline(false)
    await open()

    await type('3017624010701')

    const row = wrapper.find('[data-test="barcode-lookup"]')
    expect(row.element.hasAttribute('disabled')).toBe(true)
    expect(row.text()).toContain('needs a connection')
  })

  it('typing stops a lookup and its late answer is not shown', async () => {
    await open()
    let answer: (result: OpenFoodFactsResult) => void = () => {}
    let signal: AbortSignal | undefined
    api.lookupOpenFoodFacts.mockImplementation((_code: string, s: AbortSignal) => {
      signal = s
      return new Promise<OpenFoodFactsResult>((resolve) => { answer = resolve })
    })

    await scan('3017624010701')
    expect(wrapper.text()).toContain('Looking up 3017624010701 in Open Food Facts…')

    await wrapper.find('[data-test="search-input"]').setValue('nut')
    expect(signal?.aborted).toBe(true)
    answer(found())
    await flushPromises()

    expect(wrapper.find('[data-test="barcode-result"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="food-name"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="search-input"]').exists()).toBe(true)
  })

  it('starting another scan stops a running lookup and drops its late answer', async () => {
    await open()
    let answer: (result: OpenFoodFactsResult) => void = () => {}
    let signal: AbortSignal | undefined
    api.lookupOpenFoodFacts.mockImplementation((_code: string, s: AbortSignal) => {
      signal = s
      return new Promise<OpenFoodFactsResult>((resolve) => { answer = resolve })
    })

    await scan('3017624010701')
    wrapper.findComponent(BarcodeButton).vm.$emit('start')
    await flushPromises()

    expect(signal?.aborted).toBe(true)
    answer(found())
    await flushPromises()
    expect(wrapper.find('[data-test="food-name"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="barcode-result"]').exists()).toBe(false)
  })

  it('a tap on the label camera stops a running lookup before the photo comes back', async () => {
    await open(true)
    let answer: (result: OpenFoodFactsResult) => void = () => {}
    let signal: AbortSignal | undefined
    api.lookupOpenFoodFacts.mockImplementation((_code: string, s: AbortSignal) => {
      signal = s
      return new Promise<OpenFoodFactsResult>((resolve) => { answer = resolve })
    })

    await scan('3017624010701')
    await wrapper.find('[data-test="camera-button"]').trigger('click')

    expect(signal?.aborted).toBe(true)
    answer(found())
    await flushPromises()
    expect(wrapper.find('[data-test="food-name"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="camera-input"]').exists()).toBe(true)
  })

  it('Cancel stops a lookup and returns to the search field', async () => {
    await open()
    let signal: AbortSignal | undefined
    api.lookupOpenFoodFacts.mockImplementation((_code: string, s: AbortSignal) => {
      signal = s
      return new Promise<OpenFoodFactsResult>(() => {})
    })

    await scan('3017624010701')
    await wrapper.find('[data-test="barcode-cancel"]').trigger('click')
    await flushPromises()

    expect(signal?.aborted).toBe(true)
    expect(wrapper.find('[data-test="barcode-result"]').exists()).toBe(false)
    expect(document.activeElement).toBe(wrapper.find('[data-test="search-input"]').element)
  })
})
