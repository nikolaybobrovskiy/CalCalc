import { describe, expect, it } from 'vitest'
import { buildQuick, emptyQuickDraft, quickDraftFrom, type QuickDraft } from './quickEntry'

function draft(change: Partial<QuickDraft> = {}): QuickDraft {
  return { ...emptyQuickDraft(), kcal: '650', ...change }
}

describe('buildQuick', () => {
  it('needs only kcal; empty macros stay empty and an empty note is null', () => {
    const { input, errors } = buildQuick(draft())

    expect(errors).toEqual({})
    expect(input).toEqual({ kcal: 650, protein: null, fat: null, carbs: null, note: null })
  })

  it('reads all fields, with a comma as decimal separator and a trimmed note', () => {
    const { input, errors } = buildQuick({ kcal: '650,5', protein: '27.6', fat: '4,6', carbs: '52.9', note: ' Lunch at work ' })

    expect(errors).toEqual({})
    expect(input).toEqual({ kcal: 650.5, protein: 27.6, fat: 4.6, carbs: 52.9, note: 'Lunch at work' })
  })

  it('requires kcal and rejects 0 and negative kcal', () => {
    expect(buildQuick(draft({ kcal: '' })).errors.kcal).toEqual(['Required.'])
    expect(buildQuick(draft({ kcal: '0' })).errors.kcal).toBeDefined()
    expect(buildQuick(draft({ kcal: '-200' })).errors.kcal).toBeDefined()
    expect(buildQuick(draft({ kcal: 'lots' })).errors.kcal).toEqual(['Enter a number.'])
  })

  it('checks decimals and limits like food values', () => {
    const { errors } = buildQuick({ kcal: '250.55', protein: '-1', fat: '5.55', carbs: '2000', note: '' })

    expect(errors.kcal).toEqual(['At most 1 decimal place.'])
    expect(errors.protein).toEqual(['Must not be negative.'])
    expect(errors.fat).toEqual(['At most 1 decimal place.'])
    expect(errors.carbs).toBeDefined()
  })

  it('limits the note length', () => {
    expect(buildQuick(draft({ note: 'x'.repeat(201) })).errors.note).toBeDefined()
    expect(buildQuick(draft({ note: 'x'.repeat(200) })).errors.note).toBeUndefined()
  })
})

describe('quickDraftFrom', () => {
  it('shows a zero macro as empty and keeps the note', () => {
    expect(quickDraftFrom({ kcal: 650, protein: 27.6, fat: 0, carbs: 52.9, note: 'Lunch' }))
      .toEqual({ kcal: '650', protein: '27.6', fat: '', carbs: '52.9', note: 'Lunch' })
  })
})
