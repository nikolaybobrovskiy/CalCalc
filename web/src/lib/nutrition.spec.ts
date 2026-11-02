import { describe, expect, it } from 'vitest'
import { forEntry, forPortionFraction, gramsFromFraction, parseNumber, per100g, round, scaleTotals } from './nutrition'

// The same cases and expected values as NutritionTests on the server.
describe('nutrition', () => {
  const perPortion = (kcal: number, portionGrams: number | null) => ({
    basis: 'PerPortion' as const, kcal, protein: 30, fat: 12, carbs: 40, standardPortionGrams: portionGrams,
  })

  it('normalises a per-portion food to 100 g: 400 kcal per 200 g is 200 kcal per 100 g', () => {
    expect(per100g(perPortion(400, 200))).toEqual({ kcal: 200, protein: 15, fat: 6, carbs: 20 })
  })

  it('keeps the values of a per-100 g food', () => {
    const buckwheat = { basis: 'Per100g' as const, kcal: 110, protein: 4.2, fat: 1.1, carbs: 21.3, standardPortionGrams: null }
    expect(per100g(buckwheat)).toEqual({ kcal: 110, protein: 4.2, fat: 1.1, carbs: 21.3 })
  })

  // The same case as PortionOnlyFoodTotalsAreValueTimesFractionRoundedOnce on the server.
  it('a portion-only food: half a portion of 400 kcal is 200 kcal, rounded once', () => {
    expect(forPortionFraction({ basis: 'PerPortion', kcal: 400, protein: 30, fat: 12, carbs: 40, standardPortionGrams: null }, 0.5))
      .toEqual({ kcal: 200, protein: 15, fat: 6, carbs: 20 })
  })

  it('half a portion gives 100 g and 200 kcal', () => {
    const food = perPortion(400, 200)
    const grams = gramsFromFraction(200, 0.5)
    expect(grams).toBe(100)
    expect(forEntry(per100g(food), grams).kcal).toBe(200)
  })

  it('buckwheat 110 kcal per 100 g times 180 g gives 198.0', () => {
    expect(forEntry({ kcal: 110, protein: 4.2, fat: 1.1, carbs: 21.3 }, 180)).toEqual({ kcal: 198, protein: 7.6, fat: 2, carbs: 38.3 })
  })

  it('one third: 100 kcal per 300 g portion gives a 33.3 snapshot and 99.9 kcal, not 100', () => {
    const snapshot = per100g(perPortion(100, 300))
    const grams = gramsFromFraction(300, 1)
    expect(snapshot.kcal).toBe(33.3)
    expect(grams).toBe(300)
    expect(forEntry(snapshot, grams).kcal).toBe(99.9)
  })

  it('rounds fraction grams: 1.5 × 85.5 g = 128.25 g gives 128.3 g', () => {
    expect(gramsFromFraction(85.5, 1.5)).toBe(128.3)
  })

  it('rounds halves away from zero', () => {
    expect(round(12.35)).toBe(12.4)
    expect(round(12.34)).toBe(12.3)
  })

  it('throws for a per-portion food without a portion weight', () => {
    expect(() => per100g(perPortion(400, null))).toThrow()
  })

  it('scales stored totals for an edited entry: 300 g to 30 g', () => {
    expect(scaleTotals({ kcal: 330, protein: 12.6, fat: 3.3, carbs: 63.9 }, 300, 30)).toEqual({ kcal: 33, protein: 1.3, fat: 0.3, carbs: 6.4 })
  })

  it('parses numbers with a comma or a dot', () => {
    expect(parseNumber('12,5')).toBe(12.5)
    expect(parseNumber(' 180 ')).toBe(180)
    expect(parseNumber('')).toBeNull()
    expect(parseNumber('abc')).toBeNaN()
  })
})
