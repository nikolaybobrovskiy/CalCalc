import { afterEach, expect, it } from 'vitest'
import { formatAmount, formatFraction, parseNumber } from './nutrition'
import { setLocale } from '@/locale'

afterEach(() => setLocale('en'))

it('uses the selected decimal separator without grouping editable amounts', () => {
  setLocale('ru')
  expect(formatAmount(27.6)).toBe('27,6')
  expect(formatAmount(1500)).toBe('1500')
  expect(formatFraction(0.125)).toBe('0,125')
  expect(parseNumber(formatAmount(27.6))).toBe(27.6)
  expect(parseNumber(formatFraction(0.125))).toBe(0.125)
  setLocale('en')
  expect(formatAmount(27.6)).toBe('27.6')
  expect(formatFraction(0.125)).toBe('0.125')
})
