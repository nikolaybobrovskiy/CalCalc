import { ref } from 'vue'

/** This device's appearance preference, independent of the signed-in account. */
export const themes = [
  { id: 'current', name: 'Current (system)' },
  { id: 'peach', name: 'Peach' },
  { id: 'terminal', name: 'Terminal' },
  { id: 'violet-oled', name: 'Violet OLED' },
  { id: 'ocean', name: 'Ocean' },
  { id: 'paper', name: 'Paper' },
  { id: 'sunset-card', name: 'Sunset card' },
] as const

export type ThemeId = typeof themes[number]['id']
const STORAGE_KEY = 'calcalc.theme'
export const theme = ref<ThemeId>('current')

function applyTheme(value: string | null): void {
  theme.value = themes.find((candidate) => candidate.id === value)?.id ?? 'current'
  document.documentElement.dataset.theme = theme.value
  updateBrowserColor()
}

function updateBrowserColor(): void {
  const color = window.getComputedStyle(document.documentElement).getPropertyValue('--color-bg').trim()
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  if (meta && color) {
    meta.content = color
  }
}

export function setTheme(value: string): void {
  applyTheme(value)
  try {
    localStorage.setItem(STORAGE_KEY, theme.value)
  } catch {
    // Appearance still works when this browser disallows persistent storage.
  }
}

/** Apply the saved choice synchronously, before Vue renders the first screen. */
export function initializeTheme(): () => void {
  let saved: string | null = null
  try {
    saved = localStorage.getItem(STORAGE_KEY)
  } catch {
    // Use the current system-aware theme if storage is unavailable.
  }
  applyTheme(saved)
  const storage = (event: StorageEvent): void => {
    if (event.key === STORAGE_KEY || event.key === null) {
      applyTheme(event.newValue)
    }
  }
  window.addEventListener('storage', storage)
  const systemAppearance = window.matchMedia?.('(prefers-color-scheme: dark)')
  systemAppearance?.addEventListener('change', updateBrowserColor)
  return () => {
    window.removeEventListener('storage', storage)
    systemAppearance?.removeEventListener('change', updateBrowserColor)
  }
}
