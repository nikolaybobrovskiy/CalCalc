// Matches for a label on the device (option A of the M7 design gap): the item-50 rules applied to
// the device's copy, and the new-food form prefilled from the label.
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/client'
import type { FoodInput, RecognitionProposal } from '@/api/types'
import { closeLocalDb } from '@/data/db'
import { archiveFood, configureRepo, createEntry, createManufacturer, findManufacturerByName, setFavorite } from '@/data/repo'
import { draftFromProposal, manufacturerText, matchProposal } from './recognition'

function proposal(change: Partial<RecognitionProposal> = {}): RecognitionProposal {
  return {
    kind: 'label', name: 'Chicken curry with rice', basis: 'PerPortion', kcal: 520, protein: 32, fat: 18.5, carbs: 55,
    portionGrams: 350, manufacturer: 'Grow Food', composition: 'chicken, rice, curry sauce', reason: null, ...change,
  }
}

function food(name: string, manufacturerId: string | null = null): FoodInput {
  return {
    name, manufacturerId, basis: 'Per100g', kcal: 150, protein: 9, fat: 5, carbs: 17,
    standardPortionGrams: null, isFavorite: false, source: 'Manual', portions: [],
  }
}

let ids = 0
async function addFood(input: FoodInput): Promise<string> {
  ids++
  const { data } = await createEntry({ id: `00000000-0000-4000-8000-${String(ids).padStart(12, '0')}`, date: '2026-11-03', foodId: null, newFood: input, grams: 100, portionFraction: null })
  return data.foodId!
}

describe('recognition matches on the device', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 10, 3, 13, 0))
    vi.stubGlobal('indexedDB', new IDBFactory())
    await closeLocalDb()
    configureRepo({ loadServerDay: async () => { throw new ApiError('unreachable', 'The server cannot be reached.') } })
  })

  afterEach(async () => {
    await closeLocalDb()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('finds the manufacturer by its normalised name and puts its foods first', async () => {
    const growFood = await createManufacturer('Grow Food')
    const other = await createManufacturer('Kitchen')
    const favourite = await addFood(food('Chicken curry', other.id))
    await setFavorite(favourite, true)
    const own = await addFood(food('Chicken curry', growFood.id))

    const match = await matchProposal(proposal({ name: 'chicken curry', manufacturer: '  GROW   food ' }))

    expect(match.manufacturer).toEqual(growFood)
    expect(match.candidates.map((c) => c.id)).toEqual([own, favourite])
  })

  it('returns no matches when no food has the name', async () => {
    await addFood(food('Buckwheat'))

    const match = await matchProposal(proposal({ manufacturer: null }))

    expect(match).toEqual({ manufacturer: null, candidates: [] })
  })

  it('keeps at most five matches and leaves out archived foods', async () => {
    const archived = await addFood(food('Greek yogurt 2%'))
    await archiveFood(archived)
    for (let i = 1; i <= 6; i++) {
      await addFood(food(`Greek yogurt ${i}`))
    }

    const match = await matchProposal(proposal({ name: 'Greek yogurt', manufacturer: null }))

    expect(match.candidates).toHaveLength(5)
    expect(match.candidates.map((c) => c.id)).not.toContain(archived)
  })

  it('finds a manufacturer only by its whole normalised name', async () => {
    await createManufacturer('Danone')

    expect(await findManufacturerByName('Dan')).toBeNull()
    expect(await findManufacturerByName(' DANONE ')).toMatchObject({ name: 'Danone' })
  })

  it('prefills the new-food form from the label with its basis and source', () => {
    const draft = draftFromProposal(proposal(), null)

    expect(draft).toMatchObject({
      name: 'Chicken curry with rice', manufacturer: null, basis: 'PerPortion', kcal: '520', protein: '32', fat: '18.5', carbs: '55',
      standardPortionGrams: '350', source: 'Label',
    })
    expect(manufacturerText(proposal(), null)).toBe('Grow Food')
  })

  it('uses the matched manufacturer and offers no new one', () => {
    const maker = { id: 'm-1', name: 'Grow Food' }

    expect(draftFromProposal(proposal({ basis: 'Per100g', portionGrams: null }), maker)).toMatchObject({ manufacturer: maker, basis: 'Per100g', standardPortionGrams: '' })
    expect(manufacturerText(proposal(), maker)).toBe('')
  })
})
