import { mount } from '@vue/test-utils'
import { afterEach, expect, it } from 'vitest'
import LanguagePicker from './LanguagePicker.vue'
import { preference, setLocale } from '@/locale'

afterEach(() => setLocale('en'))

it('offers automatic, English and Russian choices and saves an explicit selection', async () => {
  setLocale('auto')
  const wrapper = mount(LanguagePicker)
  const select = wrapper.get('select')
  expect(select.findAll('option').map(option => option.attributes('value'))).toEqual(['auto', 'en', 'ru'])
  expect((select.element as HTMLSelectElement).value).toBe('auto')
  await select.setValue('ru')
  expect(preference.value).toBe('ru')
  expect(wrapper.text()).toContain('Язык')
  expect(localStorage.getItem('calcalc.locale')).toBe('ru')
  await select.setValue('auto')
  expect(localStorage.getItem('calcalc.locale')).toBeNull()
  wrapper.unmount()
})
