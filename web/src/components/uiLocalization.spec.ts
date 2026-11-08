import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, expect, it, vi } from 'vitest'
import LoginView from '@/views/LoginView.vue'
import AppMenu from './AppMenu.vue'
import Totals from './Totals.vue'
import { locale, t } from '@/locale'
import { parse } from '@vue/compiler-dom'
import { parse as parseSfc } from '@vue/compiler-sfc'
import AmountPanel from './AmountPanel.vue'
import BarcodeResult from './BarcodeResult.vue'
import VoicePanel from './VoicePanel.vue'
import SaveStatus from './SaveStatus.vue'
import { ApiError, request } from '@/api/client'

const screens = import.meta.glob('../**/*.vue', { query: '?raw', import: 'default', eager: true }) as Record<string, string>

vi.mock('@/session', () => ({ session: { state: { error: '' } }, announceSessionChange: vi.fn() }))
vi.mock('@/api/client', async (importOriginal) => ({ ...await importOriginal<typeof import('@/api/client')>(), request: vi.fn() }))


afterEach(() => { locale.value = 'en' })

it('reactively translates the sign-in screen without changing entered user content', async () => {
  const wrapper = mount(LoginView)
  expect(wrapper.get('h1').text()).toBe('Sign in to CalCalc')
  await wrapper.get('#login-username').setValue('Alice')
  locale.value = 'ru'
  await nextTick()
  expect(wrapper.get('h1').text()).toBe('Вход в CalCalc')
  expect(wrapper.text()).toContain('Имя пользователя')
  expect((wrapper.get('#login-username').element as HTMLInputElement).value).toBe('Alice')
  locale.value = 'en'
  await nextTick()
  expect(wrapper.get('h1').text()).toBe('Sign in to CalCalc')
  wrapper.unmount()
})

it('translates the open logged-out menu and theme options while retaining its language picker', async () => {
  const wrapper = mount(AppMenu, { props: { user: null, canAdmin: false }, global: { stubs: { RouterLink: true } } })
  await wrapper.get('[data-test="app-menu-trigger"]').trigger('click')
  expect(wrapper.text()).toContain('Theme')
  locale.value = 'ru'
  await nextTick()
  expect(wrapper.get('[data-test="app-menu-trigger"]').attributes('aria-label')).toBe('Открыть меню')
  expect(wrapper.text()).toContain('Тема')
  expect(wrapper.text()).toContain('Системная')
  expect(wrapper.findComponent({ name: 'LanguagePicker' }).exists()).toBe(true)
  wrapper.unmount()
})

it('reactively translates nutrition labels and accessible day totals', async () => {
  const wrapper = mount(Totals, { props: { totals: { kcal: 100, protein: 1, fat: 2, carbs: 3 } } })
  expect(wrapper.text()).toContain('Protein')
  locale.value = 'ru'
  await nextTick()
  expect(wrapper.get('section').attributes('aria-label')).toBe('Итого за день')
  expect(wrapper.text()).toContain('Белки')
  expect(wrapper.text()).toContain('ккал')
  wrapper.unmount()
})

it('routes every static English UI text and accessible label through translation', () => {
  const untranslated: string[] = []
  for (const [path, source] of Object.entries(screens)) {
    if (path.endsWith('LanguagePicker.vue')) continue
    const template = parseSfc(source).descriptor.template
    if (!template) continue
    function visit(node: ReturnType<typeof parse> | ReturnType<typeof parse>['children'][number]): void {
      if (node.type === 2 && /[a-z]/i.test(node.content)) untranslated.push(`${path}: ${node.content.trim()}`)
      if (node.type === 1) for (const prop of node.props) {
        if (prop.type === 6 && ['aria-label', 'title', 'placeholder', 'save-label', 'label', 'text'].includes(prop.name) && /[a-z]/i.test(prop.value?.content ?? '')) untranslated.push(`${path}: ${prop.name}`)
      }
      if (node.type === 0 || node.type === 1) for (const child of node.children) visit(child)
    }
    visit(parse(template.content))
  }
  expect(untranslated).toEqual([])
})

it('provides Russian messages for every literal translation key used by the UI', () => {
  locale.value = 'ru'
  const missing = new Set<string>()
  for (const source of Object.values(screens)) {
    for (const match of source.matchAll(/\bt\('((?:\\.|[^'\\])*)'/g)) {
      const key = match[1]!.replaceAll("\\'", "'")
      if (/[a-z]/i.test(key) && t(key) === key) missing.add(key)
    }
    for (const match of source.matchAll(/\bt\("((?:\\.|[^"\\])*)"/g)) {
      const key = match[1]!.replaceAll('\\"', '"')
      if (/[a-z]/i.test(key) && t(key) === key) missing.add(key)
    }
  }
  expect([...missing]).toEqual([])
})

it('relocalizes already displayed form and barcode errors without translating food names', async () => {
  const amount = mount(AmountPanel, { props: { modelValue: { gramsText: '', fraction: null }, autofocus: false, food: { name: 'Protein', manufacturerName: 'Alice', basis: 'Per100g', kcal: 100, protein: 1, fat: 2, carbs: 3, standardPortionGrams: null, portions: [] }, errors: { grams: ['Enter a number of grams.'] } } })
  const barcode = mount(BarcodeResult, { props: { state: { kind: 'not_found', code: '12345678' } } })
  expect(amount.text()).toContain('Enter a number of grams.')
  locale.value = 'ru'
  await nextTick()
  expect(amount.text()).toContain('Введите количество граммов.')
  expect(amount.get('.food-name').text()).toBe('Protein · Alice')
  expect(barcode.get('[data-test="barcode-message"]').text()).toBe('Не найдено в Open Food Facts')
  expect(barcode.text()).toContain('12345678')
  amount.unmount()
  barcode.unmount()
})

it('translates voice controls but preserves the recognized transcript', async () => {
  const wrapper = mount(VoicePanel, { props: { state: { kind: 'listening', text: 'Protein', interim: 'Alice' }, online: true } })
  locale.value = 'ru'
  await nextTick()
  expect(wrapper.get('[data-test="voice-stop"]').text()).toBe('Стоп')
  expect(wrapper.get('[data-test="voice-live"]').text()).toContain('Protein')
  expect(wrapper.get('[data-test="voice-live"]').text()).toContain('Alice')
  wrapper.unmount()
})

it('relocalizes each sign-in error separately while preserving unknown external detail', async () => {
  vi.mocked(request).mockRejectedValueOnce(new ApiError('validation', 'Sign in failed. Please try again.', 400, { username: ['External detail'] }))
  const wrapper = mount(LoginView)
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toBe('External detail Sign in failed. Please try again.')
  locale.value = 'ru'
  await nextTick()
  expect(wrapper.get('[role="alert"]').text()).toBe('External detail Не удалось войти. Попробуйте ещё раз.')
  locale.value = 'en'
  await nextTick()
  expect(wrapper.get('[role="alert"]').text()).toBe('External detail Sign in failed. Please try again.')
  wrapper.unmount()
})

it('translates nested save failures without freezing the stored English error', async () => {
  const error = new ApiError('server', 'Server unreachable.')
  const wrapper = mount(SaveStatus, { props: { state: 'failed', error } })
  expect(wrapper.text()).toContain('Not saved: Server unreachable.')
  locale.value = 'ru'
  await nextTick()
  expect(wrapper.text()).toContain('Не сохранено: Сервер недоступен.')
  expect(error.message).toBe('Server unreachable.')
  locale.value = 'en'
  await nextTick()
  expect(wrapper.text()).toContain('Not saved: Server unreachable.')
  wrapper.unmount()
})
