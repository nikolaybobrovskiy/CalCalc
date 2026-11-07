// The header's sync status (design: Offline sync, device side): which state it shows, what a tap
// does, where "Fix" leads for a change the server refused, and how its errors map onto form fields.
import { describe, expect, it } from 'vitest'
import type { RejectedChange, SyncState } from './sync'
import { fixRoute, formErrorsOf, marksOf, syncStatus } from './syncStatus'

function state(change: Partial<SyncState> = {}): SyncState {
  return { online: true, running: false, pending: 0, rejected: [], marks: {}, lastError: null, lastSyncedAt: '2026-11-03T09:30:00.000Z', ...change }
}

function rejected(change: Partial<RejectedChange> = {}): RejectedChange {
  return {
    opId: 'op-1',
    itemKey: 'food:aaaaaaaa-0000-4000-8000-000000000001',
    name: 'Kefir 2.5%',
    type: 'UpsertFood',
    date: null,
    kind: null,
    errors: { 'food.manufacturerUid': ['The manufacturer is archived.'] },
    ...change,
  }
}

describe('sync status', () => {
  it('says synced when online with nothing waiting', () => {
    expect(syncStatus(state())).toEqual({ kind: 'synced', label: 'Synced', tap: 'details' })
  })

  it('says pending with the number of changes, and a tap syncs now', () => {
    expect(syncStatus(state({ pending: 1 }))).toEqual({ kind: 'pending', label: '1 change pending', tap: 'sync' })
    expect(syncStatus(state({ pending: 3 }))).toEqual({ kind: 'pending', label: '3 changes pending', tap: 'sync' })
  })

  it('says offline, with the changes waiting on this device', () => {
    expect(syncStatus(state({ online: false }))).toEqual({ kind: 'offline', label: 'Offline', tap: 'details' })
    expect(syncStatus(state({ online: false, pending: 2, lastError: 'The server cannot be reached.' })))
      .toEqual({ kind: 'offline', label: 'Offline · 2 changes pending', tap: 'details' })
  })

  it('says syncing while a sync runs', () => {
    expect(syncStatus(state({ running: true, pending: 2 }))).toEqual({ kind: 'syncing', label: 'Syncing…', tap: 'details' })
  })

  it('says sync error after a failed sync, and a tap shows the details', () => {
    expect(syncStatus(state({ lastError: 'The server cannot be reached.' })))
      .toEqual({ kind: 'error', label: 'Sync error', tap: 'details' })
  })

  it('keeps the pending changes in sight after a failed sync, and a tap syncs now and shows the details', () => {
    expect(syncStatus(state({ pending: 2, lastError: 'The server cannot be reached.' })))
      .toEqual({ kind: 'error', label: '2 changes pending · sync error', tap: 'both' })
  })

  it('says how many changes were not accepted', () => {
    expect(syncStatus(state({ rejected: [rejected()] }))).toEqual({ kind: 'rejected', label: '1 change not accepted', tap: 'details' })
    expect(syncStatus(state({ pending: 1, rejected: [rejected(), rejected({ opId: 'op-2' })] })))
      .toEqual({ kind: 'rejected', label: '2 changes not accepted', tap: 'details' })
  })

  it('leads Fix to the editor of the item', () => {
    expect(fixRoute(rejected())).toEqual({ name: 'food', params: { id: 'aaaaaaaa-0000-4000-8000-000000000001' } })
    expect(fixRoute(rejected({ itemKey: 'entry:e-1', type: 'UpsertEntry', date: '2026-11-02', kind: 'Food' })))
      .toEqual({ name: 'entry', params: { id: 'e-1' }, query: { date: '2026-11-02' } })
    expect(fixRoute(rejected({ itemKey: 'entry:e-2', type: 'UpsertEntry', date: '2026-11-03', kind: 'Quick' })))
      .toEqual({ name: 'quick', params: { id: 'e-2' }, query: { date: '2026-11-03' } })
  })

  it('offers no Fix where there is no editor: a manufacturer or a delete', () => {
    expect(fixRoute(rejected({ itemKey: 'manufacturer:m-1', type: 'UpsertManufacturer' }))).toBeNull()
    expect(fixRoute(rejected({ itemKey: 'entry:e-1', type: 'DeleteEntry' }))).toBeNull()
  })

  it('puts the server errors under the form fields they name', () => {
    expect(formErrorsOf(rejected({
      errors: { 'food.manufacturerUid': ['The manufacturer is archived.'], 'food.kcal': ['Required.'], 'food.portions[0].uid': ['Taken.'] },
    }))).toEqual({ manufacturerId: ['The manufacturer is archived.'], kcal: ['Required.'], 'portions[0].id': ['Taken.'] })
    expect(formErrorsOf(rejected({
      itemKey: 'entry:e-2', type: 'UpsertEntry', errors: { 'entry.quick.kcal': ['Required.'], 'entry.foodUid': ['The food is archived.'] },
    }))).toEqual({ 'quick.kcal': ['Required.'], foodId: ['The food is archived.'] })
  })

  it('leads a refused favourite to the food editor and maps its error onto the food field', () => {
    const favorite = rejected({ itemKey: 'favorite:aaaaaaaa-0000-4000-8000-000000000001', type: 'SetFavorite', errors: { 'favorite.foodUid': ['The food does not exist.'] } })
    expect(fixRoute(favorite)).toEqual({ name: 'food', params: { id: 'aaaaaaaa-0000-4000-8000-000000000001' } })
    expect(formErrorsOf(favorite)).toEqual({ foodId: ['The food does not exist.'] })
  })

  it('marks a food in the lists while only its favourite flag waits', () => {
    const marks = marksOf(state({ marks: { 'favorite:f-1': 'pending', 'food:f-2': 'rejected', 'entry:e-1': 'pending' } }), 'food')
    expect(marks).toEqual({ 'f-1': 'pending', 'f-2': 'rejected' })
  })
})
