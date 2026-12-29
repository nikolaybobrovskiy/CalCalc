// The quick entry form: create, edit and delete a log entry without a food.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { h, type Component } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { ApiError } from '@/api/client'
import { setLocale } from '@/locale'
import type { DayView, EntryCreate, EntryUpdate, EntryView } from '@/api/types'
import { useToasts } from '@/composables/useToasts'
import QuickEntryView from './QuickEntryView.vue'

const api = vi.hoisted(() => ({
  getDay: vi.fn(),
  createEntry: vi.fn(),
  updateEntry: vi.fn(),
  deleteEntry: vi.fn(),
}))

vi.mock('@/data/repo', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/data/repo')>()
  return { ...original, ...api }
})

const DATE = '2026-10-28'
const estimate = {
  correlationId: 'test',
  items: [
    { name: 'Яйца', grams: 100, kcal: 157.24, protein: 12.64, fat: 10.5, carbs: 1.1 },
    { name: 'Яблоко', grams: 160, kcal: 82.41, protein: 1.71, fat: 0.3, carbs: 18.2 },
  ],
  totals: { kcal: 239.7, protein: 14.4, fat: 10.8, carbs: 19.3 },
  assumptions: 'Яйца без масла.',
}
const Stub: Component = { render: () => h('p', 'day screen') }

function quickEntry(change: Partial<EntryView> = {}): EntryView {
  return {
    id: 'q1', date: DATE, kind: 'Quick', foodId: null, foodName: 'Lunch at work', note: 'Lunch at work', manufacturerName: null,
    grams: null, portionFraction: null, kcal: 650, protein: 27.6, fat: 0, carbs: 52.9,
    kcalPerPortion: null, proteinPerPortion: null, fatPerPortion: null, carbsPerPortion: null,
    kcalPer100g: null, proteinPer100g: null, fatPer100g: null, carbsPer100g: null,
    ...change,
  }
}

let router: Router
let wrapper: VueWrapper
let creates: EntryCreate[]

async function open(id?: string): Promise<void> {
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'today', component: Stub },
      { path: '/day/:date', name: 'day', component: Stub },
      { path: '/quick/:id?', name: 'quick', component: QuickEntryView },
    ],
  })
  await router.push({ name: 'today' })
  await router.push(id ? { name: 'quick', params: { id }, query: { date: DATE } } : { name: 'quick', query: { date: DATE } })
  await router.isReady()
  wrapper = mount(RouterView, { global: { plugins: [router] }, attachTo: document.body })
  await flushPromises()
}

const field = (name: string) => wrapper.find(`[data-test="quick-${name}"]`)

async function submit(): Promise<void> {
  await wrapper.find('form').trigger('submit')
  await flushPromises()
}

const toastMessages = (): string[] => useToasts().toasts.map((toast) => toast.message)

describe('QuickEntryView', () => {
  beforeEach(() => {
    creates = []
    const day: DayView = { date: DATE, totals: { kcal: 650, protein: 27.6, fat: 0, carbs: 52.9 }, entries: [quickEntry()] }
    api.getDay.mockResolvedValue(day)
    api.createEntry.mockImplementation(async (body: EntryCreate) => {
      creates.push(structuredClone(body))
      return { status: 201, data: quickEntry({ id: body.id }) }
    })
    api.updateEntry.mockImplementation(async (_id: string, body: EntryUpdate) => quickEntry({ date: body.date, kcal: body.quick?.kcal ?? 0 }))
    api.deleteEntry.mockResolvedValue(undefined)
    const { dismiss, toasts } = useToasts()
    toasts.slice().forEach((toast) => dismiss(toast.id))
  })

  afterEach(() => {
    wrapper?.unmount()
    vi.unstubAllGlobals()
    setLocale('en')
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  it('starts with the focus on Kcal and shows the optional fields', async () => {
    await open()

    expect(document.activeElement).toBe(field('kcal').element)
    expect(field('protein').exists() && field('fat').exists() && field('carbs').exists() && field('note').exists()).toBe(true)
    expect(wrapper.find('[data-test="quick-delete"]').exists()).toBe(false)
  })

  it('only estimates on click, then saves the editable meal totals as one quick entry on request', async () => {
    setLocale('ru')
    const fetchMock = vi.fn().mockResolvedValue(Response.json(estimate))
    vi.stubGlobal('fetch', fetchMock)
    await open()
    const description = 'Два яйца и яблоко'
    await field('note').setValue(` ${description} `)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(field('estimate').exists()).toBe(true)
    expect(field('estimate').attributes('type')).toBe('button')
    expect(field('estimate').attributes('aria-label')).toContain('КБЖУ')
    await field('estimate').trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/recognitions/quick-meal', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ description }), signal: expect.any(AbortSignal),
    }))
    expect(['kcal', 'protein', 'fat', 'carbs', 'note'].map(k => (field(k).element as HTMLInputElement).value))
      .toEqual(['239,7', '14,4', '10,8', '19,3', ` ${description} `])
    expect(wrapper.text()).toContain('Яйца — 100 г')
    expect(wrapper.text()).toContain('Яблоко — 160 г')
    expect(wrapper.text()).toContain(estimate.assumptions)
    expect(api.createEntry).not.toHaveBeenCalled()
    expect(api.updateEntry).not.toHaveBeenCalled()
    await field('fat').setValue('11')
    await submit()
    expect(creates).toHaveLength(1)
    expect(creates[0]).toMatchObject({ date: DATE, foodId: null, newFood: null,
      quick: { ...estimate.totals, fat: 11, note: description } })
  })

  it('guards invalid descriptions and allows a manual save after a network failure', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('Network unavailable'))
    vi.stubGlobal('fetch', fetchMock)
    await open()
    await field('note').setValue('   ')
    expect(field('estimate').attributes('disabled')).toBeDefined()
    await field('note').setValue('a'.repeat(201))
    await field('estimate').trigger('click')
    expect(wrapper.text()).toContain('At most 200 characters.')
    expect(fetchMock).not.toHaveBeenCalled()
    await field('note').setValue('An egg')
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await field('estimate').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('needs a connection')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await field('kcal').setValue('80')
    await submit()
    expect(creates[0]!.quick).toMatchObject({ note: 'An egg', kcal: 80 })
  })

  it('tries the server even when the browser incorrectly reports offline', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    const fetchMock = vi.fn().mockResolvedValue(Response.json(estimate))
    vi.stubGlobal('fetch', fetchMock)
    await open()
    await field('note').setValue('Eggs and an apple')
    await field('estimate').trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect((field('kcal').element as HTMLInputElement).value).toBe('239.7')
  })

  it('keeps all manually entered fields on a refusal, a bad answer or a service error', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await open('q1')
    const cases: [number, unknown, string][] = [
      [422, { category: 'unreadable', reason: 'What did you eat?' }, 'What did you eat?'],
      [422, { category: 'zero_calories' }, 'more than 0 kcal'],
      [404, { category: 'recognition_disabled' }, 'not configured'],
      [429, { category: 'busy' }, 'busy'],
      [502, { title: 'Error', status: 502, category: 'invalid_response' }, 'manual'],
      [200, { ...estimate, totals: { kcal: 500 } }, 'invalid'],
      [200, { ...estimate, totals: { ...estimate.totals, fat: -1 } }, 'invalid'],
    ]
    for (const [status, response, message] of cases) {
      fetchMock.mockResolvedValueOnce(Response.json(response, { status }))
      await field('estimate').trigger('click')
      await flushPromises()
      expect(wrapper.get('[role="status"]').text()).toContain(message)
      expect(['kcal', 'protein', 'fat', 'carbs', 'note'].map(k => (field(k).element as HTMLInputElement).value))
        .toEqual(['650', '27.6', '', '52.9', 'Lunch at work'])
    }
    expect(api.updateEntry).not.toHaveBeenCalled()
  })

  it.each(['cancel', 'edit description', 'edit kcal', 'leave'])('drops late results after %s', async action => {
    let finish!: (value: Response) => void
    const fetchMock = vi.fn().mockReturnValue(new Promise<Response>(resolve => { finish = resolve }))
    vi.stubGlobal('fetch', fetchMock)
    await open('q1')
    await field('estimate').trigger('click')
    const signal = fetchMock.mock.calls[0]![1].signal as AbortSignal
    expect(field('save').attributes('disabled')).toBeDefined()
    await submit()
    expect(api.updateEntry).not.toHaveBeenCalled()
    if (action === 'cancel') await field('estimate').trigger('click')
    if (action === 'edit description') await field('note').setValue('Tea')
    if (action === 'edit kcal') await field('kcal').setValue('480')
    if (action === 'leave') await router.push({ name: 'today' })
    expect(signal.aborted).toBe(true)
    finish(Response.json(estimate))
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(wrapper.text()).not.toContain(estimate.assumptions)
    if (action !== 'leave') {
      expect((field('kcal').element as HTMLInputElement).value).toBe(action === 'edit kcal' ? '480' : '650')
      expect(field('save').attributes('disabled')).toBeUndefined()
    }
  })

  it('keeps the last portions and assumptions alongside an error on the same description', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json(estimate))
      .mockRejectedValueOnce(new TypeError('Network unavailable'))
      .mockResolvedValueOnce(Response.json({ ...estimate, assumptions: 'Different preparation.' }))
    vi.stubGlobal('fetch', fetchMock)
    await open()
    await field('note').setValue('Eggs and an apple')
    await field('estimate').trigger('click')
    await flushPromises()
    const status = wrapper.get('#estimate-status')
    expect(status.text()).toContain(estimate.assumptions)
    await field('fat').setValue('11')
    await field('estimate').trigger('click')
    await flushPromises()
    expect(status.text()).toContain('needs a connection')
    expect(status.text()).toContain('Яйца — 100 g')
    expect(status.text()).toContain(estimate.assumptions)
    expect(status.text()).toContain('Last successful estimate')
    expect(status.text()).not.toContain('previous description')
    expect((field('fat').element as HTMLInputElement).value).toBe('11')
    expect(field('save').attributes('disabled')).toBeUndefined()
    await field('estimate').trigger('click')
    await flushPromises()
    expect(status.text()).toContain('Different preparation.')
    expect(status.text()).not.toContain(estimate.assumptions)
    expect(status.text()).not.toContain('Last successful estimate')
    expect(status.text()).not.toContain('needs a connection')
    expect(api.createEntry).not.toHaveBeenCalled()
  })

  it('shows that the values are stale when the description changes after an estimate', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(estimate))
      .mockRejectedValueOnce(new TypeError('Network unavailable')).mockResolvedValueOnce(Response.json(estimate)))
    await open('q1')
    await field('estimate').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain(estimate.assumptions)
    await field('note').setValue('Coffee')
    expect(wrapper.text()).not.toContain(estimate.assumptions)
    expect(wrapper.text()).toContain('previous description')
    await field('estimate').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('needs a connection')
    expect(wrapper.text()).toContain('previous description')
    expect(wrapper.text()).not.toContain(estimate.assumptions)
    expect((field('kcal').element as HTMLInputElement).value).toBe('239.7')
    await field('estimate').trigger('click')
    await flushPromises()
    expect(wrapper.text()).not.toContain('previous description')
    expect(wrapper.text()).not.toContain('needs a connection')
    expect(api.updateEntry).not.toHaveBeenCalled()
  })

  it('saves with Enter: only kcal sent as typed, empty macros null, then goes to the day', async () => {
    await open()

    await field('kcal').setValue('650')
    await submit()

    expect(creates).toHaveLength(1)
    expect(creates[0]).toMatchObject({
      date: DATE, foodId: null, newFood: null, grams: null, portionFraction: null,
      quick: { kcal: 650, protein: null, fat: null, carbs: null, note: null },
    })
    expect(creates[0]!.id).toMatch(/[0-9a-f-]{36}/)
    expect(toastMessages()).toContain('Saved')
    expect(router.currentRoute.value.name).toBe('day')
    expect(router.currentRoute.value.params.date).toBe(DATE)
  })

  it('sends the macros and the trimmed note', async () => {
    await open()

    await field('kcal').setValue('650')
    await field('protein').setValue('27,6')
    await field('fat').setValue('4.6')
    await field('carbs').setValue('52.9')
    await field('note').setValue(' Lunch at work ')
    await submit()

    expect(creates[0]!.quick).toEqual({ kcal: 650, protein: 27.6, fat: 4.6, carbs: 52.9, note: 'Lunch at work' })
  })

  it('does not send anything without kcal or with kcal 0, and shows the error', async () => {
    await open()

    await submit()
    expect(api.createEntry).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('Required.')

    await field('kcal').setValue('0')
    await submit()
    expect(api.createEntry).not.toHaveBeenCalled()
    expect(wrapper.find('.field-error').exists()).toBe(true)
  })

  it('shows a server field error under the field it names', async () => {
    api.createEntry.mockRejectedValueOnce(new ApiError('validation', 'Validation failed.', 400, { 'quick.protein': ['Must not be negative.'] }))
    await open()

    await field('kcal').setValue('650')
    await submit()

    expect(wrapper.text()).toContain('Must not be negative.')
    expect(router.currentRoute.value.name).toBe('quick')
  })

  it('retries an unanswered save with the same entry id', async () => {
    api.createEntry.mockRejectedValueOnce(new ApiError('unreachable', 'The server cannot be reached.'))
    await open()

    await field('kcal').setValue('650')
    await submit()
    expect(wrapper.find('[data-test="save-status"]').text()).toContain('Not sure it saved')
    await submit()

    expect(api.createEntry).toHaveBeenCalledTimes(2)
    expect(api.createEntry.mock.calls[0]![0].id).toBe(api.createEntry.mock.calls[1]![0].id)
    expect(router.currentRoute.value.name).toBe('day')
  })

  it('edits an existing quick entry: loads its values and sends an update', async () => {
    await open('q1')

    expect(api.getDay).toHaveBeenCalledWith(DATE)
    expect((field('kcal').element as HTMLInputElement).value).toBe('650')
    expect((field('protein').element as HTMLInputElement).value).toBe('27.6')
    expect((field('fat').element as HTMLInputElement).value).toBe('')
    expect((field('note').element as HTMLInputElement).value).toBe('Lunch at work')

    await field('kcal').setValue('700')
    await field('note').setValue('')
    await submit()

    expect(api.createEntry).not.toHaveBeenCalled()
    expect(api.updateEntry).toHaveBeenCalledTimes(1)
    expect(api.updateEntry.mock.calls[0]![0]).toBe('q1')
    expect(api.updateEntry.mock.calls[0]![1]).toEqual({
      date: DATE, grams: null, portionFraction: null,
      quick: { kcal: 700, protein: 27.6, fat: null, carbs: 52.9, note: null },
    })
    expect(toastMessages()).toContain('Entry saved')
  })

  it('deletes the entry from the edit form', async () => {
    await open('q1')

    await wrapper.find('[data-test="quick-delete"]').trigger('click')
    await flushPromises()

    expect(api.deleteEntry).toHaveBeenCalledWith('q1')
    expect(toastMessages()).toContain('Deleted Lunch at work')
  })

  it('says so when the entry is not found', async () => {
    api.getDay.mockResolvedValue({ date: DATE, totals: { kcal: 0, protein: 0, fat: 0, carbs: 0 }, entries: [] })

    await open('missing')

    expect(wrapper.text()).toContain('This entry was not found.')
    expect(wrapper.find('form').exists()).toBe(false)
  })
})
