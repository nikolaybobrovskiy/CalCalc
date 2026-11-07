import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { h } from 'vue'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { localAccountId, selectLocalAccount } from '@/data/db'
import type { EntryView } from '@/api/types'
import EntryEditView from './EntryEditView.vue'
import QuickEntryView from './QuickEntryView.vue'
import DayView from './DayView.vue'

const repo = vi.hoisted(() => ({ getDay: vi.fn(), getFood: vi.fn() }))
vi.mock('@/data/repo', async (original) => ({ ...await original<typeof import('@/data/repo')>(), ...repo }))
vi.mock('@/data/appSync', () => ({ appSync: { state: { rejected: [], marks: {} } } }))
vi.mock('@/api/client', async (original) => ({ ...await original<typeof import('@/api/client')>(), getHealth: vi.fn(async () => ({ voiceEntryEnabled: false })) }))

const DATE = '2026-10-28'
const A = '00000000-0000-4000-8000-000000000001'
const B = '00000000-0000-4000-8000-000000000002'
const stub = { render: () => h('p', 'destination') }
let wrapper: VueWrapper | undefined

function entry(quick: boolean, name: string): EntryView {
  return {
    id: 'shared-id', date: DATE, kind: quick ? 'Quick' : 'Food', foodId: quick ? null : 'food-id',
    foodName: name, note: name, manufacturerName: null, grams: quick ? null : 100, portionFraction: null,
    kcal: 500, protein: 10, fat: 20, carbs: 30,
    kcalPer100g: null, proteinPer100g: null, fatPer100g: null, carbsPer100g: null,
    kcalPerPortion: null, proteinPerPortion: null, fatPerPortion: null, carbsPerPortion: null,
  }
}

async function open(quick: boolean) {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/', name: 'today', component: stub },
    { path: '/entry/:id', name: 'entry', component: EntryEditView },
    { path: '/quick/:id', name: 'quick', component: QuickEntryView },
    { path: '/food/:id', name: 'food', component: stub },
  ] })
  await router.push({ name: quick ? 'quick' : 'entry', params: { id: 'shared-id' }, query: { date: DATE } })
  wrapper = mount(RouterView, { global: { plugins: [router] } })
  await flushPromises()
  return router
}

beforeEach(() => {
  repo.getFood.mockResolvedValue({ name: 'food', basis: 'Per100g', standardPortionGrams: null, portions: [] })
})
afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  window.history.replaceState(null, '')
  vi.clearAllMocks()
})

it.each([false, true])('tags the day screen snapshot with its account (quick=%s)', async (quick) => {
  const stored = entry(quick, 'Own day entry')
  repo.getDay.mockResolvedValue({ date: DATE, totals: { kcal: 500, protein: 10, fat: 20, carbs: 30 }, entries: [stored] })
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/', name: 'today', component: DayView },
    { path: '/add', name: 'add', component: stub },
    { path: '/entry/:id', name: 'entry', component: stub },
    { path: '/quick/:id?', name: 'quick', component: stub },
  ] })
  await router.push('/')
  wrapper = mount(RouterView, { global: { plugins: [router] } })
  await flushPromises()
  await wrapper.get('[data-test="entry-row"] .open').trigger('click')
  await flushPromises()
  expect(router.options.history.state.calcalcUserId).toBe(localAccountId())
  expect(JSON.parse(router.options.history.state.entry as string)).toEqual(stored)
})

it('preserves account ownership when the entry editor forwards a quick entry', async () => {
  const stored = entry(true, 'Own quick snapshot')
  window.history.replaceState({ calcalcUserId: localAccountId(), entry: JSON.stringify(stored) }, '')
  const router = await open(false)
  expect(router.currentRoute.value.name).toBe('quick')
  expect(router.options.history.state.calcalcUserId).toBe(localAccountId())
  expect(JSON.parse(router.options.history.state.entry as string)).toEqual(stored)
})

it('never retags an old account day result while forwarding a quick entry', async () => {
  let release: (value: unknown) => void = () => {}
  repo.getDay.mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
  const router = await open(false)
  await selectLocalAccount({ id: B, isLegacyOwner: false })
  release({ date: DATE, entries: [entry(true, 'A delayed private note')] })
  await flushPromises()
  expect(router.currentRoute.value.name).toBe('entry')
  expect(router.options.history.state.entry).toBeUndefined()
  expect(wrapper!.html()).not.toContain('A delayed private note')
})

describe.each([false, true])('history entry privacy (quick=%s)', (quick) => {
  it.each([A, undefined])('rejects foreign or unscoped snapshot owner %s and loads the current account day', async (owner) => {
    await selectLocalAccount({ id: A, isLegacyOwner: false })
    window.history.replaceState({ calcalcUserId: owner, entry: JSON.stringify(entry(quick, 'A private note')) }, '')
    await selectLocalAccount({ id: B, isLegacyOwner: false })
    repo.getDay.mockResolvedValue({ date: DATE, entries: [entry(quick, 'B own entry')] })
    await open(quick)
    expect(repo.getDay).toHaveBeenCalledWith(DATE)
    expect(wrapper!.html()).not.toContain('A private note')
    if (quick) expect((wrapper!.get('[data-test="quick-note"]').element as HTMLInputElement).value).toBe('B own entry')
    else expect(wrapper!.text()).toContain('B own entry')
  })

  it('shows missing instead of the foreign snapshot when the current account has no entry', async () => {
    window.history.replaceState({ calcalcUserId: A, entry: JSON.stringify(entry(quick, 'A private note')) }, '')
    await selectLocalAccount({ id: B, isLegacyOwner: false })
    repo.getDay.mockResolvedValue({ date: DATE, entries: [] })
    await open(quick)
    expect(wrapper!.text()).toContain('This entry was not found.')
    expect(wrapper!.html()).not.toContain('A private note')
  })

  it('accepts a snapshot explicitly owned by the current account without fetching the day', async () => {
    window.history.replaceState({ calcalcUserId: localAccountId(), entry: JSON.stringify(entry(quick, 'Own snapshot')) }, '')
    await open(quick)
    expect(repo.getDay).not.toHaveBeenCalled()
    if (quick) expect((wrapper!.get('[data-test="quick-note"]').element as HTMLInputElement).value).toBe('Own snapshot')
    else expect(wrapper!.text()).toContain('Own snapshot')
  })
})
