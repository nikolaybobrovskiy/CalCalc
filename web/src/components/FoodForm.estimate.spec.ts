// Nutrition values by food name on the food form (design item 75): the ✨ button asks for an
// estimate of the typed name, fills the values with marks, is disabled with an empty name and
// hidden without recognition, shows the unreadable reason, drops a late answer, and cancels or
// is cancelled by the photo button.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, ref, type Ref } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { ApiError } from '@/api/client'
import type { EstimateView, RecognitionProposal, RecognitionView } from '@/api/types'
import { emptyDraft, type FoodDraft } from '@/lib/foodDraft'
import FoodForm from './FoodForm.vue'
import { setLocale } from '@/locale'

const api = vi.hoisted(() => ({ recognize: vi.fn(), estimateByName: vi.fn() }))
const repo = vi.hoisted(() => ({ searchManufacturers: vi.fn(), findManufacturerByName: vi.fn() }))
const resize = vi.hoisted(() => ({ resizeImage: vi.fn() }))

vi.mock('@/api/client', async (importOriginal) => ({ ...await importOriginal<typeof import('@/api/client')>(), ...api }))
vi.mock('@/data/repo', async (importOriginal) => ({ ...await importOriginal<typeof import('@/data/repo')>(), ...repo }))
vi.mock('@/lib/imageResize', async (importOriginal) => ({ ...await importOriginal<typeof import('@/lib/imageResize')>(), ...resize }))

const SYROK: RecognitionProposal = {
  kind: 'label', name: 'Сырок глазированный', basis: 'Per100g', kcal: 413, protein: 8.5, fat: 27.8, carbs: 32,
  portionGrams: 40, manufacturer: null, composition: null, reason: null,
}
const SHAWARMA: RecognitionProposal = {
  kind: 'label', name: 'Шаверма с курицей', basis: 'PerPortion', kcal: 620, protein: 32, fat: 28, carbs: 58,
  portionGrams: 350, manufacturer: null, composition: null, reason: null,
}
const LABEL: RecognitionProposal = {
  kind: 'label', name: 'Kefir 2.5%', basis: 'Per100g', kcal: 53, protein: 2.9, fat: 2.5, carbs: 4,
  portionGrams: null, manufacturer: null, composition: null, reason: null,
}

const estimate = (proposal: RecognitionProposal): EstimateView => ({ correlationId: 'e1', proposal })

let wrapper: VueWrapper | null = null
let draft: Ref<FoodDraft>

function mountForm(start: FoodDraft, recognitionEnabled = true, lockFood: Ref<boolean> = ref(false)): void {
  draft = ref(start) as Ref<FoodDraft>
  const Host = defineComponent({
    setup: () => () => h(FoodForm, {
      modelValue: draft.value,
      'onUpdate:modelValue': (value: FoodDraft) => { draft.value = value },
      mode: 'edit',
      recognitionEnabled,
      lockFood: lockFood.value,
    }),
  })
  wrapper = mount(Host, { attachTo: document.body })
}

const nameButton = () => wrapper!.find('[data-test="name-estimate-button"]')

async function tapName(): Promise<void> {
  await nameButton().trigger('click')
  await flushPromises()
}

async function takePhoto(): Promise<void> {
  const input = wrapper!.find('[data-test="photo-fill"] [data-test="camera-input"]')
  Object.defineProperty(input.element, 'files', { value: [new File(['jpeg'], 'label.jpg', { type: 'image/jpeg' })], configurable: true })
  await input.trigger('change')
  await flushPromises()
}

describe('FoodForm estimate by name', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    repo.searchManufacturers.mockResolvedValue([])
    repo.findManufacturerByName.mockResolvedValue(null)
    resize.resizeImage.mockImplementation(async () => new Blob(['small'], { type: 'image/jpeg' }))
  })

  afterEach(() => {
    setLocale('en')
    wrapper?.unmount()
    wrapper = null
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true })
  })

  it('fills per-100 g values with marks, sets the source and keeps the name and barcode', async () => {
    api.estimateByName.mockResolvedValue(estimate(SYROK))
    mountForm({ ...emptyDraft(' Сырок глазированный '), barcode: '4600605012345', manufacturer: { id: 'm-1', name: 'Б.Ю. Александров' } })

    expect(nameButton().attributes('aria-label')).toBe('Get nutrition values by food name')
    await tapName()

    expect(api.estimateByName).toHaveBeenCalledWith(
      { name: 'Сырок глазированный', manufacturer: 'Б.Ю. Александров', composition: null }, expect.any(AbortSignal))
    expect(draft.value).toMatchObject({
      name: ' Сырок глазированный ', basis: 'Per100g', kcal: '413', protein: '8.5', fat: '27.8', carbs: '32',
      standardPortionGrams: '40', barcode: '4600605012345', source: 'Estimate',
    })
    for (const key of ['kcal', 'protein', 'fat', 'carbs', 'portion']) {
      expect(wrapper!.find(`[data-test="estimated-${key}"]`).text()).toBe('AI estimate')
    }
    expect(wrapper!.find('[data-test="estimate-note"]').text()).toBe('AI estimate from the name: check the values, then save.')
    expect(document.activeElement?.id).toBe('food-kcal')
  })

  it.each(['estimate', 'photo'])('localizes %s input numbers without rounding source precision', async (source) => {
    setLocale('ru')
    const proposal = { ...LABEL, protein: 2.35, fat: null }
    api.estimateByName.mockResolvedValue(estimate(proposal))
    api.recognize.mockResolvedValue({ correlationId: 'c1', proposal, manufacturerId: null, candidates: [] })
    mountForm({ ...emptyDraft('Kefir'), fat: '7,1' })
    if (source === 'estimate') await tapName()
    else await takePhoto()
    expect(draft.value.protein).toBe('2,35')
    expect(draft.value.fat).toBe('7,1')
    expect((wrapper!.find('#food-protein').element as HTMLInputElement).value).toBe('2,35')
  })

  it('fills a per-portion estimate with its portion weight', async () => {
    api.estimateByName.mockResolvedValue(estimate(SHAWARMA))
    mountForm({ ...emptyDraft('Шаверма с курицей'), kcal: '500' })

    await tapName()

    expect(draft.value).toMatchObject({ basis: 'PerPortion', kcal: '620', carbs: '58', standardPortionGrams: '350' })
    expect(wrapper!.find('[data-test="estimated-basis"]').text()).toBe('AI estimate')
  })

  it('clears an old portion weight when the estimate is per portion without one', async () => {
    api.estimateByName.mockResolvedValue(estimate({ ...SHAWARMA, portionGrams: null }))
    mountForm({ ...emptyDraft('Шаверма с курицей'), kcal: '210', standardPortionGrams: '300' })

    await tapName()

    expect(draft.value).toMatchObject({ basis: 'PerPortion', kcal: '620', standardPortionGrams: '' })
    expect(wrapper!.find('[data-test="estimated-portion"]').exists()).toBe(false)
  })

  it('is disabled with a hint while the name is empty', async () => {
    mountForm(emptyDraft(''))

    expect(nameButton().attributes('disabled')).toBeDefined()
    expect(wrapper!.find('[data-test="name-empty"]').text()).toBe('Enter the food name to estimate its values.')

    await wrapper!.find('[data-test="food-name"]').setValue('Кефир 2,5%')
    expect(nameButton().attributes('disabled')).toBeUndefined()
    expect(wrapper!.find('[data-test="name-empty"]').exists()).toBe(false)
  })

  it('is hidden when recognition is not configured', () => {
    mountForm(emptyDraft('Кефир 2,5%'), false)

    expect(nameButton().exists()).toBe(false)
  })

  it('is disabled while offline', () => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true })
    mountForm(emptyDraft('Кефир 2,5%'))

    expect(nameButton().attributes('disabled')).toBeDefined()
    expect(wrapper!.find('[data-test="photo-offline"]').exists()).toBe(true)
  })

  it('shows the reason for a vague name and leaves the form as it was', async () => {
    api.estimateByName.mockRejectedValue(new ApiError('server', 'The nutrition values could not be estimated from the name.', 422, {}, 'unreadable',
      'The name does not say what food it is.'))
    mountForm({ ...emptyDraft('еда'), kcal: '100' })

    await tapName()

    expect(wrapper!.find('[data-test="name-error"]').text())
      .toBe('The nutrition values could not be estimated from the name. The name does not say what food it is.')
    expect(draft.value).toMatchObject({ name: 'еда', kcal: '100', source: 'Manual' })
    expect(wrapper!.find('[data-test="estimate-note"]').exists()).toBe(false)
  })

  it('cancels on a second tap and drops the late answer', async () => {
    let signal: AbortSignal | undefined
    let resolveAnswer: (view: EstimateView) => void = () => {}
    api.estimateByName.mockImplementation((_food: unknown, s: AbortSignal) => {
      signal = s
      return new Promise<EstimateView>((resolve) => { resolveAnswer = resolve })
    })
    mountForm(emptyDraft('Кефир 2,5%'))

    await tapName()
    expect(wrapper!.find('[data-test="name-reading"]').exists()).toBe(true)
    await tapName()
    expect(signal!.aborted).toBe(true)
    expect(wrapper!.find('[data-test="name-reading"]').exists()).toBe(false)

    resolveAnswer(estimate(SYROK))
    await flushPromises()
    expect(draft.value.kcal).toBe('')
    expect(api.estimateByName).toHaveBeenCalledTimes(1)
  })

  it('drops a late answer once a save locks the form', async () => {
    let signal: AbortSignal | undefined
    let resolveAnswer: (view: EstimateView) => void = () => {}
    api.estimateByName.mockImplementation((_food: unknown, s: AbortSignal) => {
      signal = s
      return new Promise<EstimateView>((resolve) => { resolveAnswer = resolve })
    })
    const lock = ref(false)
    mountForm(emptyDraft('Кефир 2,5%'), true, lock)

    await tapName()
    lock.value = true
    await flushPromises()
    expect(signal!.aborted).toBe(true)

    resolveAnswer(estimate(SYROK))
    await flushPromises()
    expect(draft.value.kcal).toBe('')
  })

  it('starting the photo cancels a running estimate', async () => {
    let signal: AbortSignal | undefined
    let resolveAnswer: (view: EstimateView) => void = () => {}
    api.estimateByName.mockImplementation((_food: unknown, s: AbortSignal) => {
      signal = s
      return new Promise<EstimateView>((resolve) => { resolveAnswer = resolve })
    })
    api.recognize.mockResolvedValue({ correlationId: 'c1', proposal: LABEL, manufacturerId: null, candidates: [] } satisfies RecognitionView)
    mountForm(emptyDraft('Kefir 2.5%'))

    await tapName()
    await wrapper!.find('[data-test="photo-fill"] [data-test="camera-button"]').trigger('click')
    expect(signal!.aborted).toBe(true)
    await takePhoto()

    resolveAnswer(estimate(SYROK))
    await flushPromises()
    expect(draft.value).toMatchObject({ kcal: '53', source: 'Manual' })
    expect(wrapper!.find('[data-test="photo-note"]').exists()).toBe(true)
    expect(wrapper!.find('[data-test="estimate-note"]').exists()).toBe(false)
  })

  it('starting an estimate cancels a running photo read', async () => {
    let signal: AbortSignal | undefined
    let resolvePhoto: (view: RecognitionView) => void = () => {}
    api.recognize.mockImplementation((_image: Blob, s: AbortSignal) => {
      signal = s
      return new Promise<RecognitionView>((resolve) => { resolvePhoto = resolve })
    })
    api.estimateByName.mockResolvedValue(estimate(SYROK))
    mountForm(emptyDraft('Сырок глазированный'))

    await takePhoto()
    expect(wrapper!.find('[data-test="photo-reading"]').exists()).toBe(true)
    await tapName()
    expect(signal!.aborted).toBe(true)
    expect(wrapper!.find('[data-test="photo-reading"]').exists()).toBe(false)

    resolvePhoto({ correlationId: 'c1', proposal: LABEL, manufacturerId: null, candidates: [] })
    await flushPromises()
    expect(draft.value).toMatchObject({ kcal: '413', source: 'Estimate' })
    expect(wrapper!.find('[data-test="photo-note"]').exists()).toBe(false)
  })
})
