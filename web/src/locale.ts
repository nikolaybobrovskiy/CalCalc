import { computed, ref } from 'vue'
import { systemMessages } from './locales/system'
import { uiMessages } from './locales/ui'

export type Locale = 'en' | 'ru'
export type LocalePreference = Locale | 'auto'
const STORAGE_KEY = 'calcalc.locale'
export const locale = ref<Locale>('en')
export const preference = ref<LocalePreference>('auto')
export const localeTag = computed(() => locale.value === 'ru' ? 'ru-RU' : 'en-US')

const messages = { ...systemMessages, ...uiMessages }
const templates = Object.entries(messages).flatMap(([source, translated]) => {
  const names: string[] = []
  const parts = source.split(/\{(\w+)\}/g)
  if (parts.length === 1) return []
  const pattern = parts.map((part, index) => {
    if (index % 2) {
      names.push(part)
      return '([\\s\\S]+?)'
    }
    return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }).join('')
  const specificity = parts.filter((_, index) => index % 2 === 0).join('').length
  return [{ pattern: new RegExp(`^${pattern}$`), names, translated, specificity }]
}).sort((a, b) => b.specificity - a.specificity)

function interpolate(text: string, params: Record<string, string | number>): string {
  return text.replace(/\{(\w+)\}/g, (match, key: string) => Object.hasOwn(params, key) ? String(params[key]) : match)
}

function browserLocale(): Locale {
  const languages = navigator.languages?.length ? navigator.languages : [navigator.language]
  for (const language of languages) {
    const code = language?.toLowerCase().split('-')[0]
    if (code === 'ru' || code === 'en') return code
  }
  return 'en'
}

function applyLocale(value: string | null): void {
  preference.value = value === 'en' || value === 'ru' ? value : 'auto'
  locale.value = preference.value === 'auto' ? browserLocale() : preference.value
  document.documentElement.lang = locale.value
}

/** Language is a device preference, not part of the shared food catalogue. */
export function setLocale(value: string): void {
  applyLocale(value)
  try {
    if (preference.value === 'auto') localStorage.removeItem(STORAGE_KEY)
    else localStorage.setItem(STORAGE_KEY, preference.value)
  } catch {
    // A language switch still works when persistent storage is unavailable.
  }
}

/** Resolve the language before mounting, just like the saved appearance. */
export function initializeLocale(): () => void {
  let saved: string | null = null
  try { saved = localStorage.getItem(STORAGE_KEY) } catch { /* Browser default when storage is blocked. */ }
  applyLocale(saved)
  const languageChange = (): void => {
    if (preference.value === 'auto') applyLocale(null)
  }
  const storage = (event: StorageEvent): void => {
    if (event.storageArea && event.storageArea !== localStorage) return
    if (event.key === STORAGE_KEY || event.key === null) applyLocale(event.newValue)
  }
  window.addEventListener('languagechange', languageChange)
  window.addEventListener('storage', storage)
  return () => {
    window.removeEventListener('languagechange', languageChange)
    window.removeEventListener('storage', storage)
  }
}

/** English source text is also the fallback for unknown external messages. */
export function t(message: string, params: Record<string, string | number> = {}): string {
  if (locale.value === 'en') return interpolate(message, params)
  if (Object.hasOwn(messages, message)) return interpolate(messages[message], params)
  // Older offline records and API errors already contain interpolated English messages.
  // Match only whole, known application messages; never rewrite arbitrary fragments.
  for (const template of templates) {
    const match = template.pattern.exec(message)
    if (match) {
      const values = Object.fromEntries(template.names.map((name, index) => [name, match[index + 1]]))
      return interpolate(template.translated, { ...values, ...params })
    }
  }
  return interpolate(message, params)
}
