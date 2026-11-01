import { describe, expect, it } from 'vitest'
import { addDays, formatDate, isValidDate, todayLocal } from './date'

describe('date', () => {
  it('uses the local day just before midnight, not the UTC day', () => {
    // 23:50 local on 3 November. toISOString would give the 3rd or 4th depending on the
    // time zone; the local calendar date is always the 3rd.
    expect(todayLocal(new Date(2026, 10, 3, 23, 50))).toBe('2026-11-03')
  })

  it('uses the local day just after midnight', () => {
    expect(todayLocal(new Date(2026, 10, 4, 0, 10))).toBe('2026-11-04')
  })

  it('formats with leading zeros', () => {
    expect(formatDate(new Date(2026, 0, 5, 9, 0))).toBe('2026-01-05')
  })

  it('adds days across month and year ends', () => {
    expect(addDays('2026-10-31', 1)).toBe('2026-11-01')
    expect(addDays('2026-01-01', -1)).toBe('2025-12-31')
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29')
  })

  it('checks real calendar dates', () => {
    expect(isValidDate('2026-11-01')).toBe(true)
    expect(isValidDate('2026-02-30')).toBe(false)
    expect(isValidDate('1.11.2026')).toBe(false)
  })
})
