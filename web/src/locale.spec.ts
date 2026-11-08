import { afterEach, expect, it, vi } from 'vitest'
import { initializeLocale, locale, preference, setLocale, t } from './locale'
import { overwriteMessage } from './data/sync'
import { rowAmountHint } from './lib/voiceEntry'
import { portionLabel } from './lib/nutrition'

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.removeItem('calcalc.locale')
  setLocale('auto')
})

it('infers Russian from the browser before rendering without storing an override', () => {
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['ru-RU', 'en-US'])
  localStorage.removeItem('calcalc.locale')
  dispose = initializeLocale()
  expect(locale.value).toBe('ru')
  expect(preference.value).toBe('auto')
  expect(document.documentElement.lang).toBe('ru')
  expect(localStorage.getItem('calcalc.locale')).toBeNull()
  expect(t('Required.')).toBe('Обязательное поле.')
})

it('follows browser language changes only until the user chooses an override', () => {
  const languages = vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-GB'])
  dispose = initializeLocale()
  expect(locale.value).toBe('en')
  languages.mockReturnValue(['ru-RU'])
  window.dispatchEvent(new Event('languagechange'))
  expect(locale.value).toBe('ru')
  setLocale('en')
  expect(localStorage.getItem('calcalc.locale')).toBe('en')
  window.dispatchEvent(new Event('languagechange'))
  expect(locale.value).toBe('en')
  setLocale('auto')
  expect(locale.value).toBe('ru')
  expect(localStorage.getItem('calcalc.locale')).toBeNull()
})

it('restores an explicit choice over the browser locale on the next startup', () => {
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['ru-RU'])
  setLocale('en')
  dispose = initializeLocale()
  expect(locale.value).toBe('en')
  expect(preference.value).toBe('en')
  expect(document.documentElement.lang).toBe('en')
})

it.each([
  [['de-DE', 'ru'], 'ru'],
  [['en-GB', 'ru-RU'], 'en'],
  [['RU-ru'], 'ru'],
  [['fr-FR'], 'en'],
])('uses the first supported browser language from %j', (languages, expected) => {
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(languages as string[])
  dispose = initializeLocale()
  expect(locale.value).toBe(expected)
})

it('falls back to navigator.language and ignores obsolete saved languages', () => {
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue([])
  vi.spyOn(navigator, 'language', 'get').mockReturnValue('ru-RU')
  localStorage.setItem('calcalc.locale', 'fr')
  dispose = initializeLocale()
  expect(locale.value).toBe('ru')
  expect(preference.value).toBe('auto')
})

it('synchronizes language choices across tabs and cleans up its listeners', () => {
  const languages = vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-US'])
  dispose = initializeLocale()
  window.dispatchEvent(new StorageEvent('storage', { key: 'calcalc.locale', newValue: 'ru', storageArea: sessionStorage }))
  expect(locale.value).toBe('en')
  window.dispatchEvent(new StorageEvent('storage', { key: 'calcalc.locale', newValue: 'ru', storageArea: localStorage }))
  expect(locale.value).toBe('ru')
  window.dispatchEvent(new StorageEvent('storage', { key: 'calcalc.theme', newValue: 'en' }))
  expect(locale.value).toBe('ru')
  window.dispatchEvent(new StorageEvent('storage', { key: null, storageArea: localStorage }))
  expect(locale.value).toBe('en')
  expect(preference.value).toBe('auto')
  dispose()
  dispose = undefined
  languages.mockReturnValue(['ru-RU'])
  window.dispatchEvent(new Event('languagechange'))
  window.dispatchEvent(new StorageEvent('storage', { key: 'calcalc.locale', newValue: 'ru' }))
  expect(locale.value).toBe('en')
})

it('still changes language if browser storage is blocked', () => {
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['ru-RU'])
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('Storage blocked') })
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Storage blocked') })
  vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('Storage blocked') })
  dispose = initializeLocale()
  expect(locale.value).toBe('ru')
  expect(() => setLocale('en')).not.toThrow()
  expect(locale.value).toBe('en')
  expect(() => setLocale('auto')).not.toThrow()
  expect(locale.value).toBe('ru')
})

it('translates stored validation messages and safely interpolates translated templates', () => {
  setLocale('ru')
  expect(t('At most 200 characters.')).toBe('Не более 200 символов.')
  expect(t('At most {max} characters.', { max: 50 })).toBe('Не более 50 символов.')
  expect(t('At most 950 kcal per 100 g.')).toBe('Не более 950 ккал на 100 г.')
  expect(t('Custom upstream message')).toBe('Custom upstream message')
  expect(t('constructor')).toBe('constructor')
  expect(t('__proto__')).toBe('__proto__')
  setLocale('en')
  expect(t('At most {max} characters.', { max: 50 })).toBe('At most 50 characters.')
})

it('translates dynamic synchronization and voice hints without translating food names', () => {
  setLocale('ru')
  expect(t(overwriteMessage({ kind: 'deleted', name: 'Today' }))).toBe('Ваше изменение «Today» отменено: запись удалена на другом устройстве')
  expect(t('Entry breakfast does not exist.')).toBe('Запись breakfast не существует.')
  const hint = rowAmountHint({
    id: 'kefir', name: 'Кефир', manufacturerId: null, manufacturerName: null, isFavorite: false,
    basis: 'Per100g', kcal: 53, protein: 2.9, fat: 2.5, carbs: 4, standardPortionGrams: null, portions: [],
  }, { gramsText: '', fraction: null })
  expect(t(hint!)).toMatch(/^Введите граммы/)
  expect(t(portionLabel(0.5))).toBe('1/2 порции')
  expect(t(portionLabel(1))).toBe('1 порция')
  expect(t(portionLabel(1.5))).toBe('1 1/2 порции')
  expect(t(portionLabel(2.5))).toBe('Порций: 2,5')
})

it.each([
  'Sign out failed.', 'Could not rename the manufacturer.',
  'Enter an amount for every food, or remove it.', 'This entry was not found.',
  'Pick a date.', 'Enter an amount in portions.',
])('localizes script-generated UI message: %s', (message) => {
  setLocale('ru')
  expect(t(message)).not.toBe(message)
})
