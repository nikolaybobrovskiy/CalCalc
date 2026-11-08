import { afterEach, expect, it } from 'vitest'
import { setLocale } from '@/locale'
import { draftFromOpenFoodFacts, draftToInput } from './foodDraft'
import { draftFromProposal } from './recognition'
import { parseNumber } from './nutrition'

afterEach(() => setLocale('en'))
it.each(['en', 'ru'] as const)('preserves imported precision and empty values in %s', (locale) => {
  setLocale(locale)
  const proposal = { name: 'Today', manufacturer: null, basis: 'Per100g' as const, kcal: 123.45, protein: 2.35, fat: null, carbs: 0 }
  const off = draftFromOpenFoodFacts({ barcode: '123', proposal, missing: ['fat'], kcalFromKj: false, unit: 'grams' }, null)
  const label = draftFromProposal({ ...proposal, kind: 'label', portionGrams: 12.35, composition: null, reason: null }, null)
  for (const draft of [off, label]) {
    expect(draft.protein).toBe(locale === 'ru' ? '2,35' : '2.35')
    expect(draft.kcal).toBe(locale === 'ru' ? '123,45' : '123.45')
    expect(draft.fat).toBe('')
    expect(draft.carbs).toBe('0')
    expect(draft.name).toBe('Today')
    expect(parseNumber(draft.protein)).toBe(2.35)
    expect(draftToInput(draft).input.protein).toBe(2.35)
  }
  expect(label.standardPortionGrams).toBe(locale === 'ru' ? '12,35' : '12.35')
})
