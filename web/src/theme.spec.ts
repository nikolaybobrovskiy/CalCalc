import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as appearance from './theme'

let dispose: (() => void) | undefined
beforeEach(() => {
  localStorage.removeItem('calcalc.theme')
  delete document.documentElement.dataset.theme
})
afterEach(() => {
  dispose?.()
  dispose = undefined
  localStorage.removeItem('calcalc.theme')
  delete document.documentElement.dataset.theme
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.querySelector('meta[name="theme-color"][data-test]')?.remove()
})

it('restores a saved theme before the application mounts', () => {
  localStorage.setItem('calcalc.theme', 'terminal')
  dispose = appearance.initializeTheme()
  expect(appearance.theme.value).toBe('terminal')
  expect(document.documentElement.dataset.theme).toBe('terminal')
})

it('follows another tab’s theme choice and removes its listener on disposal', () => {
  dispose = appearance.initializeTheme()
  window.dispatchEvent(new StorageEvent('storage', { key: 'calcalc.theme', newValue: 'paper' }))
  expect(appearance.theme.value).toBe('paper')
  expect(document.documentElement.dataset.theme).toBe('paper')
  dispose()
  dispose = undefined
  window.dispatchEvent(new StorageEvent('storage', { key: 'calcalc.theme', newValue: 'ocean' }))
  expect(appearance.theme.value).toBe('paper')
})

it('keeps the browser chrome color in sync with the theme and system appearance', () => {
  const meta = document.createElement('meta')
  meta.name = 'theme-color'
  meta.dataset.test = 'theme-meta'
  document.head.append(meta)
  const media = new EventTarget()
  vi.stubGlobal('matchMedia', () => media)
  let background = '#000000'
  vi.spyOn(window, 'getComputedStyle').mockImplementation(() => ({ getPropertyValue: () => background } as unknown as CSSStyleDeclaration))
  dispose = appearance.initializeTheme()
  appearance.setTheme('violet-oled')
  expect(meta.content).toBe('#000000')
  appearance.setTheme('current')
  background = '#121614'
  media.dispatchEvent(new Event('change'))
  expect(meta.content).toBe('#121614')
  dispose()
  dispose = undefined
  background = '#ffffff'
  media.dispatchEvent(new Event('change'))
  expect(meta.content).toBe('#121614')
})

it.each([null, 'obsolete-theme'])('falls back to the current look for %s', (saved) => {
  if (saved) localStorage.setItem('calcalc.theme', saved)
  dispose = appearance.initializeTheme()
  expect(appearance.theme.value).toBe('current')
  expect(document.documentElement.dataset.theme).toBe('current')
})

it('still applies themes when local storage is unavailable', () => {
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('Storage blocked') })
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Storage blocked') })
  dispose = appearance.initializeTheme()
  expect(appearance.theme.value).toBe('current')
  expect(() => appearance.setTheme('peach')).not.toThrow()
  expect(document.documentElement.dataset.theme).toBe('peach')
})

it('ignores unrelated storage events and restores the default when storage is cleared', () => {
  dispose = appearance.initializeTheme()
  appearance.setTheme('ocean')
  window.dispatchEvent(new StorageEvent('storage', { key: 'calcalc.account', newValue: 'paper' }))
  expect(appearance.theme.value).toBe('ocean')
  window.dispatchEvent(new StorageEvent('storage', { key: null }))
  expect(appearance.theme.value).toBe('current')
})
