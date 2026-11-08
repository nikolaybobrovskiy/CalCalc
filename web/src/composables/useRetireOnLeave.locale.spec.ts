import { afterEach, expect, it, vi } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import { mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import { useRetireOnLeave } from './useRetireOnLeave'
import { setLocale } from '@/locale'

afterEach(() => { vi.restoreAllMocks(); setLocale('en') })

it('asks the leave confirmation in the current language', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
  const form = defineComponent({
    setup() {
      useRetireOnLeave(() => ({ state: ref('saving' as const), discard: () => undefined }))
      return () => h('form')
    },
  })
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/', component: form },
    { path: '/next', component: { render: () => h('p', 'next') } },
  ] })
  await router.push('/')
  const wrapper = mount(RouterView, { global: { plugins: [router] } })
  setLocale('ru')
  await router.push('/next')
  expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/[А-Яа-я]/))
  expect(router.currentRoute.value.path).toBe('/')
  wrapper.unmount()
})
