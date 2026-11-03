// The label photo on the add screen (design items 53, 54): camera button, recognizing with Cancel,
// result with matches and "Create new from label", errors with "Type it instead", and the abort
// rules (Cancel, "Type it instead" and typing drop the request; a later answer is not shown).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { h, type Component } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { ApiError } from '@/api/client'
import type { FoodSearchItem, RecognitionProposal, RecognitionView } from '@/api/types'
import { PhotoUnusableError } from '@/lib/imageResize'
import AddView from './AddView.vue'

const api = vi.hoisted(() => ({
  getHealth: vi.fn(),
  recognize: vi.fn(),
}))
const repo = vi.hoisted(() => ({
  searchFoods: vi.fn(),
  searchManufacturers: vi.fn(),
  findManufacturerByName: vi.fn(),
  createManufacturer: vi.fn(),
  createEntry: vi.fn(),
}))
const resize = vi.hoisted(() => ({ resizeImage: vi.fn() }))

vi.mock('@/api/client', async (importOriginal) => ({ ...await importOriginal<typeof import('@/api/client')>(), ...api }))
vi.mock('@/data/repo', async (importOriginal) => ({ ...await importOriginal<typeof import('@/data/repo')>(), ...repo }))
vi.mock('@/lib/imageResize', async (importOriginal) => ({ ...await importOriginal<typeof import('@/lib/imageResize')>(), ...resize }))

const PROPOSAL: RecognitionProposal = {
  kind: 'label', name: 'Chicken curry with rice', basis: 'PerPortion', kcal: 520, protein: 32, fat: 18.5, carbs: 55,
  portionGrams: 350, manufacturer: 'Grow Food', composition: null, reason: null,
}

const CURRY: FoodSearchItem = {
  id: 'f-1', name: 'Chicken curry', manufacturerId: 'm-1', manufacturerName: 'Grow Food', isFavorite: false,
  basis: 'PerPortion', kcal: 500, protein: 30, fat: 18, carbs: 52, standardPortionGrams: 350, portions: [],
}

function answer(proposal: RecognitionProposal = PROPOSAL): RecognitionView {
  // The server's own matches use its integer keys; the screen ignores them.
  return { correlationId: 'c1', proposal, manufacturerId: 7, candidates: [{ id: 7 }] }
}

const Stub: Component = { render: () => h('p', 'day screen') }
let router: Router
let wrapper: VueWrapper

async function open(enabled = true): Promise<void> {
  api.getHealth.mockResolvedValue({ status: 'ok', apiVersion: 4, database: 'ok', recognitionEnabled: enabled })
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'today', component: Stub },
      { path: '/day/:date', name: 'day', component: Stub },
      { path: '/add', name: 'add', component: AddView },
      { path: '/food/:id', name: 'food', component: Stub },
    ],
  })
  await router.push({ name: 'add', query: { date: '2026-10-28' } })
  wrapper = mount(RouterView, { global: { plugins: [router] }, attachTo: document.body })
  await flushPromises()
}

async function takePhoto(): Promise<void> {
  const input = wrapper.find('[data-test="camera-input"]')
  Object.defineProperty(input.element, 'files', { value: [new File(['jpeg'], 'label.jpg', { type: 'image/jpeg' })], configurable: true })
  await input.trigger('change')
}

/** A recognize call that waits until the test answers it; resolves with its signal. */
function pendingRecognize(): { answer: (view: RecognitionView) => void; signal: () => AbortSignal } {
  let resolveAnswer: (view: RecognitionView) => void = () => {}
  let signal: AbortSignal | undefined
  api.recognize.mockImplementation((_image: Blob, s: AbortSignal) => {
    signal = s
    return new Promise<RecognitionView>((resolve) => { resolveAnswer = resolve })
  })
  return { answer: (view) => resolveAnswer(view), signal: () => signal! }
}

describe('AddView label photo', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    repo.searchFoods.mockResolvedValue([])
    repo.searchManufacturers.mockResolvedValue([])
    repo.findManufacturerByName.mockResolvedValue(null)
    resize.resizeImage.mockImplementation(async () => new Blob(['small'], { type: 'image/jpeg' }))
  })

  afterEach(() => {
    wrapper?.unmount()
  })

  it('hides the camera button when recognition is not configured', async () => {
    await open(false)

    expect(wrapper.find('[data-test="camera-button"]').exists()).toBe(false)
  })

  it('shows matches from the device and opens the amount panel for one', async () => {
    await open()
    repo.findManufacturerByName.mockResolvedValue({ id: 'm-1', name: 'Grow Food' })
    repo.searchFoods.mockResolvedValue([CURRY])
    const call = pendingRecognize()

    await takePhoto()
    await flushPromises()
    expect(wrapper.text()).toContain('Reading the label…')
    expect(resize.resizeImage).toHaveBeenCalledTimes(1)

    call.answer(answer())
    await flushPromises()
    const matches = wrapper.findAll('[data-test="recognition-match"]')
    expect(matches.map((m) => m.text())).toEqual(['Match: Chicken curry · Grow Food'])
    expect(wrapper.find('[data-test="food-result"]').exists()).toBe(false)

    await matches[0].trigger('click')
    expect(wrapper.text()).toContain('Edit food')
    expect(repo.createEntry).not.toHaveBeenCalled()
  })

  it('opens the new-food form from the label and only offers to create the manufacturer', async () => {
    await open()
    api.recognize.mockResolvedValue(answer())

    await takePhoto()
    await flushPromises()
    await wrapper.find('[data-test="recognition-create"]').trigger('click')
    await flushPromises()

    expect((wrapper.find('[data-test="food-name"]').element as HTMLInputElement).value).toBe('Chicken curry with rice')
    expect((wrapper.find('#food-kcal').element as HTMLInputElement).value).toBe('520')
    expect((wrapper.find('[data-test="manufacturer-input"]').element as HTMLInputElement).value).toBe('Grow Food')
    expect(wrapper.find('[data-test="manufacturer-create"]').text()).toBe("Create 'Grow Food'")
    expect(repo.createManufacturer).not.toHaveBeenCalled()
    expect(repo.createEntry).not.toHaveBeenCalled()
  })

  it('Cancel stops the request and a later answer is not shown', async () => {
    await open()
    const call = pendingRecognize()
    await takePhoto()
    await flushPromises()

    await wrapper.find('[data-test="recognition-cancel"]').trigger('click')
    expect(call.signal().aborted).toBe(true)
    call.answer(answer())
    await flushPromises()

    expect(wrapper.find('[data-test="recognition"]').exists()).toBe(false)
    expect(document.activeElement).toBe(wrapper.find('[data-test="search-input"]').element)
  })

  it('typing in the search box stops the request', async () => {
    await open()
    const call = pendingRecognize()
    await takePhoto()
    await flushPromises()

    await wrapper.find('[data-test="search-input"]').setValue('curry')
    call.answer(answer())
    await flushPromises()

    expect(call.signal().aborted).toBe(true)
    expect(wrapper.find('[data-test="recognition"]').exists()).toBe(false)
  })

  it('Enter in the search box does nothing while a photo is read or its result is shown', async () => {
    await open()
    await wrapper.find('[data-test="search-input"]').setValue('dumplings')
    await new Promise((resolve) => setTimeout(resolve, 400))
    await flushPromises()
    expect(wrapper.text()).toContain("Create 'dumplings'")
    const call = pendingRecognize()
    await takePhoto()
    await flushPromises()

    await wrapper.find('[data-test="search-input"]').trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(call.signal().aborted).toBe(false)
    expect(wrapper.text()).toContain('Reading the label…')

    call.answer(answer())
    await flushPromises()
    await wrapper.find('[data-test="search-input"]').trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(wrapper.find('[data-test="recognition-create"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="food-name"]').exists()).toBe(false)
  })

  it('shows the reason Hermes gives for an unreadable label', async () => {
    await open()
    api.recognize.mockRejectedValue(new ApiError('server', 'The nutrition values on the label could not be read.', 422, {}, 'unreadable',
      'The label shows nutrition values, but their serving basis is not stated.'))

    await takePhoto()
    await flushPromises()
    expect(wrapper.find('[data-test="recognition-error"]').text())
      .toBe('The nutrition values on the label could not be read. The label shows nutrition values, but their serving basis is not stated.')
  })

  it('shows a Hermes timeout with "Type it instead", which returns to search; nothing is saved', async () => {
    await open()
    api.recognize.mockRejectedValue(new ApiError('server', 'Hermes did not answer in time.', 504, {}, 'timeout'))

    await takePhoto()
    await flushPromises()
    expect(wrapper.find('[data-test="recognition-error"]').text()).toBe('Hermes did not answer in time.')

    await wrapper.find('[data-test="recognition-type"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-test="recognition"]').exists()).toBe(false)
    expect(document.activeElement).toBe(wrapper.find('[data-test="search-input"]').element)
    expect(repo.createEntry).not.toHaveBeenCalled()
  })

  it("does not upload a photo that can't be used", async () => {
    await open()
    resize.resizeImage.mockRejectedValue(new PhotoUnusableError())

    await takePhoto()
    await flushPromises()

    expect(wrapper.find('[data-test="recognition-error"]').text()).toBe("Photo can't be used")
    expect(api.recognize).not.toHaveBeenCalled()
  })
})
