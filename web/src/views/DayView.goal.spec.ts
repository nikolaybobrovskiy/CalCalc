import { beforeEach, expect, it, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { ApiError } from '@/api/client'
import { onLocalWrite } from '@/data/changes'
import { setLocale } from '@/locale'
import CalorieGoalView from './CalorieGoalView.vue'
import DayView from './DayView.vue'

const api = vi.hoisted(() => ({ request: vi.fn(), getServerDay: vi.fn(), getDay: vi.fn() }))
vi.mock('@/api/client', async (original) => ({ ...await original<typeof import('@/api/client')>(), ...api }))
vi.mock('@/data/repo', async (original) => ({
  ...await original<typeof import('@/data/repo')>(),
  getDay: api.getDay,
}))

const sampleGoal = {
  days: { monday: 1800, tuesday: 1900, wednesday: 0, thursday: 1800, friday: 2000, saturday: 2500, sunday: 2500 },
  weeklyKcal: 12500,
  startDate: '2026-12-07',
}

beforeEach(() => {
  vi.resetAllMocks()
  setLocale('en')
})

function makeRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'today', component: DayView },
      { path: '/add', name: 'add', component: DayView },
      { path: '/quick', name: 'quick', component: DayView },
      { path: '/goal', name: 'goal', component: CalorieGoalView },
    ],
  })
}

it('shows compact wordless balance in Totals (green under plan, red over plan) and toggles details on click', async () => {
  api.getDay.mockResolvedValue({
    entries: [], totals: { kcal: 474, protein: 30.6, carbs: 20.1, fat: 31.2 },
    calorieGoal: {
      weeklyKcal: 12500,
      dayKcal: 1900,
      startDate: '2026-12-14',
      daysElapsed: 2,
      plannedKcal: 3700,
      actualKcal: 1855.7,
      deltaKcal: -1844.3,
    },
  })
  const router = makeRouter()
  await router.push('/')
  const view = mount(DayView, { global: { plugins: [router] } })
  await flushPromises()

  const badge = view.get('[data-test=goal-balance]')
  expect(api.getServerDay).not.toHaveBeenCalled()
  expect(badge.text()).toBe('−1844.3 kcal')
  expect(badge.classes()).toContain('goal-under')
  expect(badge.attributes('aria-label')).toBe('Under plan: 1844.3 kcal')
  expect(view.find('[data-test=goal-details]').exists()).toBe(false)

  await badge.trigger('click')
  const details = view.get('[data-test=goal-details]')
  expect(details.text()).toContain('2026-12-14')
  expect(details.text()).toContain('Actual: 1855.7 kcal')
  expect(details.text()).toContain('Planned: 3700 kcal')
  expect(details.text()).toContain('Day plan: 1900 kcal')
  view.unmount()
})

it.each([
  [250.5, '+250.5 kcal', 'goal-over'],
  [0, '0 kcal', 'goal-under'],
  [null, '', ''],
] as const)('renders over-plan, zero, and null balance inside Totals: %s', async (deltaKcal, text, cls) => {
  api.getDay.mockResolvedValue({
    entries: [], totals: { kcal: 474, protein: 30.6, carbs: 20.1, fat: 31.2 },
    calorieGoal: deltaKcal === null
      ? null
      : { weeklyKcal: 14000, dayKcal: 2000, startDate: '2026-12-14', daysElapsed: 2, plannedKcal: 4000, actualKcal: 4000 + deltaKcal, deltaKcal },
  })
  const router = makeRouter()
  await router.push('/')
  const view = mount(DayView, { global: { plugins: [router] } })
  await flushPromises()
  const badge = view.find('[data-test=goal-balance]')
  expect(badge.exists()).toBe(deltaKcal !== null)
  if (deltaKcal !== null) {
    expect(badge.text()).toBe(text)
    expect(badge.classes()).toContain(cls)
  }
  view.unmount()
})

it('loads per-weekday plan, fills equally, computes weekly total, saves and disables', async () => {
  api.request.mockResolvedValueOnce({ data: { goal: sampleGoal } })
    .mockResolvedValueOnce({ data: { goal: sampleGoal } })
    .mockResolvedValueOnce({ data: null })
  const router = makeRouter()
  await router.push('/goal')
  const view = mount(CalorieGoalView, { global: { plugins: [router] } })
  await flushPromises()

  expect(view.get('[data-test=weekly-total]').text()).toContain('12500')
  expect(view.get<HTMLInputElement>('[name="days.wednesday"]').element.valueAsNumber).toBe(0)

  await view.get('[name="fillDailyKcal"]').setValue('2100')
  await view.get('[data-test=fill-equally]').trigger('click')
  expect(view.get('[data-test=weekly-total]').text()).toContain('14700')

  await view.get('[name="days.saturday"]').setValue('2500.5')
  expect(view.get('[data-test=weekly-total]').text()).toContain('15100.5')

  const refresh = vi.fn()
  const stop = onLocalWrite(refresh)
  await view.get('[data-test=goal-form]').trigger('submit')
  await flushPromises()
  expect(refresh).toHaveBeenCalledOnce()
  expect(api.request).toHaveBeenCalledWith(
    'PUT',
    '/api/calorie-goal',
    {
      days: { monday: 2100, tuesday: 2100, wednesday: 2100, thursday: 2100, friday: 2100, saturday: 2500.5, sunday: 2100 },
      startDate: '2026-12-07',
    },
    expect.any(AbortSignal),
  )

  await view.get('[data-test=disable-goal]').trigger('click')
  await flushPromises()
  expect(api.request).toHaveBeenLastCalledWith('DELETE', '/api/calorie-goal', undefined, expect.any(AbortSignal))
  stop()
  expect(refresh).toHaveBeenCalledTimes(2)
  view.unmount()
})

it('rejects all-zero week and displays localized server validation errors', async () => {
  setLocale('ru')
  api.request
    .mockResolvedValueOnce({ data: { goal: null } })
    .mockRejectedValueOnce(new ApiError('validation', 'Validation failed', 400, { startDate: ['Choose a Monday.'] }))
  const router = makeRouter()
  await router.push('/goal')
  const view = mount(CalorieGoalView, { global: { plugins: [router] } })
  await flushPromises()

  await view.get('[name="fillDailyKcal"]').setValue('0')
  await view.get('[data-test=fill-equally]').trigger('click')
  await view.get('[data-test=goal-form]').trigger('submit')
  await flushPromises()
  expect(view.text()).toContain('Сумма за неделю должна быть больше 0 ккал.')
  expect(api.request).toHaveBeenCalledTimes(1)

  await view.get('[name="days.monday"]').setValue('2000')
  await view.get('[name="startDate"]').setValue('2026-12-08')
  await view.get('[data-test=goal-form]').trigger('submit')
  await flushPromises()
  const date = view.get('[name="startDate"]')
  expect(date.attributes('aria-invalid')).toBe('true')
  const errId = date.attributes('aria-describedby')
  expect(view.get(`#${errId}`).text()).toBe('Выберите понедельник.')
  view.unmount()
})
