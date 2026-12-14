import { beforeEach, expect, it, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { ApiError } from '@/api/client'
import { setLocale } from '@/locale'
import WeeklyGoal from '@/components/WeeklyGoal.vue'
import DayView from './DayView.vue'

const api = vi.hoisted(() => ({ request: vi.fn(), getServerDay: vi.fn() }))
vi.mock('@/api/client', async (original) => ({ ...await original<typeof import('@/api/client')>(), ...api }))
vi.mock('@/data/repo', async (original) => ({
  ...await original<typeof import('@/data/repo')>(),
  getDay: async () => ({ entries: [], totals: { kcal: 0, protein: 0, carbs: 0, fat: 0 } }),
}))

const goal = { weeklyKcal: 14000, startDate: '2026-12-07' }
beforeEach(() => {
  vi.resetAllMocks()
  setLocale('en')
})

it('loads settings, validates Mondays and tenths, updates and clears', async () => {
  api.request.mockResolvedValue({ data: { goal } })
  const view = mount(WeeklyGoal)
  await view.get('[data-test=goal-settings]').trigger('click')
  await flushPromises()
  const date = view.get<HTMLInputElement>('input[type=date]')
  const kcal = view.get<HTMLInputElement>('input[type=number]')
  expect(date.attributes('aria-invalid')).toBe('false')
  expect(kcal.attributes('aria-invalid')).toBe('false')
  expect(date.element.value).toBe(goal.startDate)
  expect(kcal.element.valueAsNumber).toBe(goal.weeklyKcal)
  await date.setValue('2026-12-08')
  expect(date.element.checkValidity()).toBe(false)
  await date.setValue('2026-12-14')
  expect(date.element.checkValidity()).toBe(true)
  await kcal.setValue('1.01')
  expect(kcal.element.checkValidity()).toBe(false)
  await kcal.setValue('7000.5')
  await view.get('form').trigger('submit')
  await flushPromises()
  expect(api.request).toHaveBeenLastCalledWith('PUT', '/api/calorie-goal', { startDate: '2026-12-14', weeklyKcal: 7000.5 })
  await view.get('[data-test=goal-settings]').trigger('click')
  await flushPromises()
  await view.get('[data-test=disable-goal]').trigger('click')
  await flushPromises()
  expect(api.request).toHaveBeenLastCalledWith('DELETE', '/api/calorie-goal', undefined)
  expect(view.emitted('changed')).toHaveLength(2)
  view.unmount()
})

it('displays localized server field validation errors and links them via aria-describedby', async () => {
  setLocale('ru')
  api.request
    .mockResolvedValueOnce({ data: { goal: null } })
    .mockRejectedValueOnce(new ApiError('validation', 'Validation failed', 400, { startDate: ['Choose a Monday.'] }))
  const view = mount(WeeklyGoal)
  await view.get('[data-test=goal-settings]').trigger('click')
  await flushPromises()
  await view.get('input[type=number]').setValue('14000')
  await view.get('input[type=date]').setValue('2026-12-08')
  await view.get('form').trigger('submit')
  await flushPromises()
  const date = view.get('input[type=date]')
  expect(date.attributes('aria-invalid')).toBe('true')
  const errorId = date.attributes('aria-describedby')
  expect(errorId).toBeTruthy()
  expect(view.get(`#${errorId}`).text()).toBe('Выберите понедельник.')
  view.unmount()
})

it.each([
  [10, 'Over plan: 10 kcal'],
  [-10, 'Under plan: 10 kcal'],
  [0, 'On plan'],
  [null, ''],
] as const)('shows server balance for a local day: %s', async (deltaKcal, heading) => {
  api.getServerDay.mockResolvedValue({
    calorieGoal: deltaKcal === null
      ? null
      : { ...goal, daysElapsed: 4, plannedKcal: 8000, actualKcal: 8000 + deltaKcal, deltaKcal },
  })
  const router = createRouter({
    history: createMemoryHistory(),
    routes: ['today', 'add', 'quick'].map(name => ({ name, path: '/' + name, component: DayView })),
  })
  await router.push('/today')
  const view = mount(DayView, { global: { plugins: [router] } })
  await flushPromises()
  const balance = view.find('[data-test=balance]')
  expect(balance.exists()).toBe(deltaKcal !== null)
  if (deltaKcal !== null) {
    expect(balance.get('.goal-delta').text()).toBe(heading)
    expect(balance.text()).toContain('Planned: 8000')
    expect(balance.text()).toContain(`Actual: ${8000 + deltaKcal}`)
  }
  view.unmount()
})
