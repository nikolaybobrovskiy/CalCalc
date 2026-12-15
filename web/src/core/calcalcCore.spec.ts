import { describe, expect, it } from 'vitest'
import { Ak0Error, Ak0Status, isKernelReady, Kernel, MODULE_REVISION, WASM_SHA256 } from './index'

describe('AK0/0.21 WASM core (calcalc_core.ak0)', () => {
  it('initializes with revision and checksum metadata', () => {
    expect(isKernelReady()).toBe(true)
    expect(MODULE_REVISION).toMatch(/^[0-9a-f]{64}$/)
    expect(WASM_SHA256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('eliminates IEEE 754 float drift on decimal96 accumulation and midpoint rounding', () => {
    let acc = { kcal: 0, protein: 0, fat: 0, carbs: 0 }
    for (const v of [0.1, 0.2, 12.3, 45.6]) {
      acc = Kernel.addNutritionTotals(acc, { kcal: v, protein: v, fat: v, carbs: v })
    }
    expect(Kernel.finalizeDayTotals(acc)).toEqual({ kcal: 58.2, protein: 58.2, fat: 58.2, carbs: 58.2 })
    expect(Kernel.roundNutrition(12.35)).toBe(12.4)
    expect(Kernel.roundNutrition(-12.35)).toBe(-12.4)
    expect(Kernel.scaleNutritionTotals({ kcal: 330, protein: 12.6, fat: 3.3, carbs: 63.9 }, 300, 30)).toEqual({
      kcal: 33,
      protein: 1.3,
      fat: 0.3,
      carbs: 6.4,
    })
  })

  it('computes exact per-weekday cumulative calorie plans matching server AK0 DLL', () => {
    const plan = { mon: 1800, tue: 1900, wed: 0, thu: 1800, fri: 2000, sat: 2500.5, sun: 2499.5 }
    expect(Kernel.validWeekdayPlan(plan)).toBe(true)
    expect(Kernel.weeklyKcalTotal(plan)).toBe(12500)
    expect(Kernel.validWeekdayPlan({ mon: 0, tue: 0, wed: 0, thu: 0, fri: 0, sat: 0, sun: 0 })).toBe(false)

    // 2026-12-07 is Monday (DayNumber = 739956), 2026-12-15 is Tue week 2 (DayNumber + 8)
    const start = 739956
    expect(Kernel.validGoalStart(start)).toBe(true)
    expect(Kernel.validGoalStart(start + 1)).toBe(false)
    const balance = Kernel.goalBalance(plan, start, start + 8, 2500.5)
    expect(balance.daysElapsed).toBe(9n)
    expect(balance.weeklyKcal).toBe(12500)
    expect(balance.dayKcal).toBe(1900)
    expect(balance.plannedKcal).toBe(16200)
    expect(balance.deltaKcal).toBe(-13699.5)
  })

  it('enforces AK0 preconditions and decimal overflow status codes across the WASM boundary', () => {
    expect(() => Kernel.per100g({ kcal: 400, protein: 30, fat: 12, carbs: 40 }, true, false, 0)).toThrow(Ak0Error)
    try {
      Kernel.forPortionFraction({ kcal: '79228162514264337593543950335', protein: 0, fat: 0, carbs: 0 }, 2)
      expect.unreachable()
    } catch (e) {
      expect(e).toBeInstanceOf(Ak0Error)
      expect((e as Ak0Error).status).toBe(Ak0Status.DECIMAL_OVERFLOW)
    }
  })
})
