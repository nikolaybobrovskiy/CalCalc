// Nutrition values from a label photo on the food form (design item 74): the photo button fills the
// values (and an empty name or manufacturer), errors show by the button, it is hidden without
// recognition and disabled offline, and a late answer after leaving the screen is dropped.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, ref, type Ref } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { ApiError } from '@/api/client'
import type { FoodView, RecognitionProposal, RecognitionView } from '@/api/types'
import { emptyDraft, type FoodDraft } from '@/lib/foodDraft'
import FoodEditView from '@/views/FoodEditView.vue'
import FoodForm from './FoodForm.vue'

const api = vi.hoisted(() => ({ getHealth: vi.fn(), recognize: vi.fn() }))
const repo = vi.hoisted(() => ({
  getFood: vi.fn(),
  updateFood: vi.fn(),
  searchManufacturers: vi.fn(),
  findManufacturerByName: vi.fn(),
}))
const resize = vi.hoisted(() => ({ resizeImage: vi.fn() }))

vi.mock('@/api/client', async (importOriginal) => ({ ...await importOriginal<typeof import('@/api/client')>(), ...api }))
vi.mock('@/data/repo', async (importOriginal) => ({ ...await importOriginal<typeof import('@/data/repo')>(), ...repo }))
vi.mock('@/lib/imageResize', async (importOriginal) => ({ ...await importOriginal<typeof import('@/lib/imageResize')>(), ...resize }))

const YOGURT: RecognitionProposal = {
  kind: 'label', name: 'Greek yogurt 2%', basis: 'Per100g', kcal: 73, protein: 8, fat: 2, carbs: 3.5,
  portionGrams: 140, manufacturer: 'Teos', composition: 'milk, cream, starter cultures', reason: null,
}
const CURRY: RecognitionProposal = {
  kind: 'label', name: 'Chicken curry with rice', basis: 'PerPortion', kcal: 520, protein: 32, fat: 18.5, carbs: 55,
  portionGrams: null, manufacturer: null, composition: null, reason: null,
}

function answer(proposal: RecognitionProposal): RecognitionView {
  // The server's own matches use its integer keys; the form ignores them.
  return { correlationId: 'c1', proposal, manufacturerId: 7, candidates: [{ id: 7 }] }
}

let wrapper: VueWrapper | null = null
let draft: Ref<FoodDraft>

function mountForm(start: FoodDraft, recognitionEnabled = true): void {
  draft = ref(start) as Ref<FoodDraft>
  const Host = defineComponent({
    setup: () => () => h(FoodForm, {
      modelValue: draft.value,
      'onUpdate:modelValue': (value: FoodDraft) => { draft.value = value },
      mode: 'edit',
      recognitionEnabled,
    }),
  })
  wrapper = mount(Host, { attachTo: document.body })
}

async function takePhoto(w: VueWrapper): Promise<void> {
  const input = w.find('[data-test="photo-fill"] [data-test="camera-input"]')
  Object.defineProperty(input.element, 'files', { value: [new File(['jpeg'], 'label.jpg', { type: 'image/jpeg' })], configurable: true })
  await input.trigger('change')
  await flushPromises()
}

const value = (key: string): string => (wrapper!.find(`[data-test="food-${key}"]`).element as HTMLInputElement).value

describe('FoodForm photo button', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    repo.searchManufacturers.mockResolvedValue([])
    repo.findManufacturerByName.mockResolvedValue(null)
    resize.resizeImage.mockImplementation(async () => new Blob(['small'], { type: 'image/jpeg' }))
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true })
  })

  it('fills per-100 g values, the portion weight and the empty name and manufacturer', async () => {
    repo.findManufacturerByName.mockResolvedValue({ id: 'm-3', name: 'Teos' })
    api.recognize.mockResolvedValue(answer(YOGURT))
    mountForm({ ...emptyDraft(''), barcode: '4600605012345' })

    const button = wrapper!.find('[data-test="photo-fill"] [data-test="camera-button"]')
    expect(button.attributes('aria-label')).toBe('Get nutrition values from photo')
    expect(button.attributes('title')).toBe('Get nutrition values from photo')
    await takePhoto(wrapper!)

    expect(draft.value).toMatchObject({
      name: 'Greek yogurt 2%', manufacturer: { id: 'm-3', name: 'Teos' }, basis: 'Per100g',
      kcal: '73', protein: '8', fat: '2', carbs: '3.5', standardPortionGrams: '140', barcode: '4600605012345',
    })
    expect(repo.findManufacturerByName).toHaveBeenCalledWith('Teos')
    expect(wrapper!.find('[data-test="photo-note"]').exists()).toBe(true)
    expect(document.activeElement?.id).toBe('food-kcal')
  })

  it('fills per-portion values without a weight and keeps a name already there', async () => {
    api.recognize.mockResolvedValue(answer(CURRY))
    mountForm({ ...emptyDraft('Curry from Grow Food'), kcal: '480', standardPortionGrams: '' })

    await takePhoto(wrapper!)

    expect(draft.value).toMatchObject({ name: 'Curry from Grow Food', basis: 'PerPortion', kcal: '520', fat: '18.5', carbs: '55', standardPortionGrams: '' })
    expect(value('kcal')).toBe('520')
    expect(repo.findManufacturerByName).not.toHaveBeenCalled()
  })

  it('clears an old portion weight when the label gives per-portion values without one', async () => {
    api.recognize.mockResolvedValue(answer(CURRY))
    mountForm({ ...emptyDraft('Curry from Grow Food'), kcal: '150', standardPortionGrams: '300' })

    await takePhoto(wrapper!)

    expect(draft.value).toMatchObject({ basis: 'PerPortion', kcal: '520', standardPortionGrams: '' })
    expect(value('portion')).toBe('')
  })

  it('offers to create a manufacturer the device does not know', async () => {
    api.recognize.mockResolvedValue(answer(YOGURT))
    mountForm(emptyDraft(''))

    await takePhoto(wrapper!)

    expect(draft.value.manufacturer).toBeNull()
    expect((wrapper!.find('#manufacturer').element as HTMLInputElement).value).toBe('Teos')
    expect(wrapper!.text()).toContain("Create 'Teos'")
  })

  it('offers the photo manufacturer again after the user cleared the same name', async () => {
    api.recognize.mockResolvedValue(answer(YOGURT))
    mountForm(emptyDraft(''))
    await takePhoto(wrapper!)
    await wrapper!.find('#manufacturer').setValue('')

    await takePhoto(wrapper!)

    expect((wrapper!.find('#manufacturer').element as HTMLInputElement).value).toBe('Teos')
  })

  it('keeps a manufacturer the user picked while the photo was matched', async () => {
    let resolveMatch: (value: null) => void = () => {}
    repo.findManufacturerByName.mockImplementation(() => new Promise((resolve) => { resolveMatch = resolve }))
    api.recognize.mockResolvedValue(answer(YOGURT))
    mountForm(emptyDraft(''))

    await takePhoto(wrapper!)
    draft.value.manufacturer = { id: 'm-4', name: 'Prostokvashino' }
    resolveMatch(null)
    await flushPromises()

    expect(draft.value.manufacturer).toEqual({ id: 'm-4', name: 'Prostokvashino' })
    expect((wrapper!.find('#manufacturer').element as HTMLInputElement).value).toBe('Prostokvashino')
    expect(draft.value.kcal).toBe('73')
  })

  it('shows the reason for an unreadable label and leaves the form as it was', async () => {
    api.recognize.mockRejectedValue(new ApiError('server', 'The nutrition values on the label could not be read.', 422, {}, 'unreadable',
      'The serving basis is not stated.'))
    mountForm({ ...emptyDraft('Kefir 2.5%'), kcal: '53' })

    await takePhoto(wrapper!)

    expect(wrapper!.find('[data-test="photo-error"]').text())
      .toBe('The nutrition values on the label could not be read. The serving basis is not stated.')
    expect(draft.value).toMatchObject({ name: 'Kefir 2.5%', kcal: '53', basis: 'Per100g' })
    expect(wrapper!.find('[data-test="photo-note"]').exists()).toBe(false)
  })

  it('is hidden when recognition is not configured', () => {
    mountForm(emptyDraft('Kefir 2.5%'), false)

    expect(wrapper!.find('[data-test="photo-fill"]').exists()).toBe(false)
  })

  it('is disabled with a note while offline', async () => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true })
    mountForm(emptyDraft('Kefir 2.5%'))

    expect(wrapper!.find('[data-test="photo-fill"] [data-test="camera-button"]').attributes('disabled')).toBeDefined()
    expect(wrapper!.find('[data-test="photo-offline"]').text()).toBe('Reading a label photo needs a connection.')

    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true })
    window.dispatchEvent(new Event('online'))
    await flushPromises()
    expect(wrapper!.find('[data-test="photo-fill"] [data-test="camera-button"]').attributes('disabled')).toBeUndefined()
  })

  it('cancels a running read when the button is tapped again', async () => {
    let signal: AbortSignal | undefined
    let resolveFirst: (view: RecognitionView) => void = () => {}
    api.recognize.mockImplementationOnce((_image: Blob, s: AbortSignal) => {
      signal = s
      return new Promise<RecognitionView>((resolve) => { resolveFirst = resolve })
    })
    mountForm(emptyDraft('Kefir 2.5%'))

    await takePhoto(wrapper!)
    expect(wrapper!.find('[data-test="photo-reading"]').exists()).toBe(true)
    await wrapper!.find('[data-test="photo-fill"] [data-test="camera-button"]').trigger('click')
    expect(signal!.aborted).toBe(true)
    expect(wrapper!.find('[data-test="photo-reading"]').exists()).toBe(false)

    resolveFirst(answer(YOGURT))
    await flushPromises()
    expect(draft.value.kcal).toBe('')
  })
})

describe('FoodEditView photo button', () => {
  let router: Router
  const kefir: FoodView = {
    id: '12', name: 'Kefir 2.5%', manufacturerId: '4', manufacturerName: 'Prostokvashino', isFavorite: false,
    basis: 'Per100g', kcal: 53, protein: 2.9, fat: 2.5, carbs: 4, standardPortionGrams: null, portions: [],
    source: 'Manual', isArchived: false, barcode: '4600605012345',
  } as FoodView

  beforeEach(() => {
    vi.clearAllMocks()
    repo.searchManufacturers.mockResolvedValue([])
    repo.getFood.mockResolvedValue(kefir)
    resize.resizeImage.mockImplementation(async () => new Blob(['small'], { type: 'image/jpeg' }))
  })

  it('drops a late answer after the screen was left', async () => {
    api.getHealth.mockResolvedValue({ status: 'ok', apiVersion: 4, database: 'ok', recognitionEnabled: true })
    let signal: AbortSignal | undefined
    let resolveAnswer: (view: RecognitionView) => void = () => {}
    api.recognize.mockImplementation((_image: Blob, s: AbortSignal) => {
      signal = s
      return new Promise<RecognitionView>((resolve) => { resolveAnswer = resolve })
    })
    router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', name: 'today', component: { render: () => h('p', 'day screen') } },
        { path: '/food/:id', name: 'food', component: FoodEditView },
      ],
    })
    await router.push({ name: 'today' })
    await router.push({ name: 'food', params: { id: '12' } })
    const view = mount(RouterView, { global: { plugins: [router] }, attachTo: document.body })
    await flushPromises()

    await takePhoto(view)
    expect(signal!.aborted).toBe(false)
    await router.push({ name: 'today' })
    await flushPromises()
    expect(signal!.aborted).toBe(true)

    resolveAnswer(answer(YOGURT))
    await flushPromises()
    expect(view.text()).toContain('day screen')
    expect(repo.updateFood).not.toHaveBeenCalled()
    view.unmount()
  })
})
