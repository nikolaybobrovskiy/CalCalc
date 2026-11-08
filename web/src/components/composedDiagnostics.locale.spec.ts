import { afterEach, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, h, nextTick } from 'vue'
import RejectedNotice from './RejectedNotice.vue'
import { rejectedMessage, type RejectedChange } from '@/data/sync'
import { useToasts } from '@/composables/useToasts'
import { setLocale, t } from '@/locale'

const change: RejectedChange = { opId: 'r', itemKey: 'food:r', name: 'Required.', type: 'UpsertFood', date: null, kind: null, errors: { name: ['Required.', 'upstream text'], kcal: ['Required.'] } }
afterEach(() => { setLocale('en'); const { toasts, dismiss } = useToasts(); toasts.forEach(toast => dismiss(toast.id)); vi.useRealTimers() })
it('translates nested rejection diagnostics without translating the name or unknown errors', async () => {
  const wrapper = mount(RejectedNotice, { props: { change } })
  expect(rejectedMessage(change)).toBe('Your change to Required. was not accepted: Required. upstream text')
  setLocale('ru')
  await nextTick()
  expect(wrapper.find('p').text()).toBe(t('Your change to {name} was not accepted: {errors}', { name: 'Required.', errors: `${t('Required.')} upstream text` }))
  setLocale('en'); await nextTick()
  expect(wrapper.find('p').text()).toBe(rejectedMessage(change))
  wrapper.unmount()
})
it('resolves composed toast messages reactively across locale switches', async () => {
  vi.useFakeTimers()
  const { show, toasts } = useToasts()
  show(() => rejectedMessage(change, t))
  show(() => t('Not deleted: {error}', { error: t('Required.') }))
  const wrapper = mount(defineComponent({ setup: () => () => h('div', toasts.map(toast => h('p', t(toast.message)))) }))
  const original = toasts.map(toast => toast.message)
  setLocale('ru'); await nextTick()
  expect(toasts[0]!.message).toContain(t('Required.'))
  expect(toasts[0]!.message).toContain('Required.')
  expect(toasts[1]!.message).toBe(`Не удалено: ${t('Required.')}`)
  expect(wrapper.findAll('p')[1]!.text()).toBe(`Не удалено: ${t('Required.')}`)
  setLocale('en'); await nextTick()
  expect(toasts.map(toast => toast.message)).toEqual(original)
  expect(wrapper.findAll('p').map(element => element.text())).toEqual(original)
  wrapper.unmount()
})
