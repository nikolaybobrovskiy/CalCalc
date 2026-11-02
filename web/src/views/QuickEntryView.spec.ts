// The quick entry form: create, edit and delete a log entry without a food.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { h, type Component } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { ApiError } from '@/api/client'
import type { DayView, EntryCreate, EntryUpdate, EntryView } from '@/api/types'
import { useToasts } from '@/composables/useToasts'
import QuickEntryView from './QuickEntryView.vue'

const api = vi.hoisted(() => ({
  getDay: vi.fn(),
  createEntry: vi.fn(),
  updateEntry: vi.fn(),
  deleteEntry: vi.fn(),
}))

vi.mock('@/api/client', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/api/client')>()
  return { ...original, ...api }
})

const DATE = '2026-10-28'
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
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  it('starts with the focus on Kcal and shows the optional fields', async () => {
    await open()

    expect(document.activeElement).toBe(field('kcal').element)
    expect(field('protein').exists() && field('fat').exists() && field('carbs').exists() && field('note').exists()).toBe(true)
    expect(wrapper.find('[data-test="quick-delete"]').exists()).toBe(false)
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
