// Local-date helpers. Dates are yyyy-MM-dd in the user's local time zone; toISOString is
// never used because it converts to UTC and gives the wrong day near midnight.
import { localeTag, t } from '@/locale'

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/

function pad(value: number, length = 2): string {
  return String(value).padStart(length, '0')
}

/** Formats a Date's local calendar day as yyyy-MM-dd. */
export function formatDate(date: Date): string {
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** Today's local date as yyyy-MM-dd. */
export function todayLocal(now: Date = new Date()): string {
  return formatDate(now)
}

/** True for a real calendar date in yyyy-MM-dd form. */
export function isValidDate(text: string): boolean {
  const match = DATE_PATTERN.exec(text)
  if (!match) {
    return false
  }
  const [, y, m, d] = match
  const date = new Date(Number(y), Number(m) - 1, Number(d), 12)
  return formatDate(date) === text
}

/** Parses yyyy-MM-dd to a local Date at noon (noon keeps it on the same day across DST changes). */
export function parseDate(text: string): Date {
  const match = DATE_PATTERN.exec(text)
  if (!match) {
    throw new Error(`Not a yyyy-MM-dd date: ${text}`)
  }
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12)
}

/** Adds whole days to a yyyy-MM-dd date. */
export function addDays(text: string, days: number): string {
  const date = parseDate(text)
  date.setDate(date.getDate() + days)
  return formatDate(date)
}

/** A short label for the date switcher, for example "Today", "Yesterday" or "Mon 3 Nov 2026". */
export function dateLabel(text: string, now: Date = new Date()): string {
  const today = todayLocal(now)
  if (text === today) {
    return t('Today')
  }
  if (text === addDays(today, -1)) {
    return t('Yesterday')
  }
  if (text === addDays(today, 1)) {
    return t('Tomorrow')
  }
  return parseDate(text).toLocaleDateString(localeTag.value, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
}
