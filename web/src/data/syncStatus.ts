// What the header shows about sync (design: Offline sync, UI states), and how a change the server
// did not accept leads back to its editor.
import type { RouteLocationRaw } from 'vue-router'
import type { RejectedChange, SyncMark, SyncState } from './sync'

export type SyncStatusKind = 'offline' | 'syncing' | 'error' | 'rejected' | 'pending' | 'synced'

export interface SyncStatusView {
  kind: SyncStatusKind
  label: string
  /** A tap syncs now (changes wait), opens the details, or both (changes wait after a failed sync). */
  tap: 'sync' | 'details' | 'both'
}

function changes(count: number): string {
  return count === 1 ? '1 change' : `${count} changes`
}

/**
 * The status, the first that applies: offline (with the changes waiting on the device), syncing,
 * the last sync failed (with the changes waiting), changes not accepted, changes waiting, synced.
 */
export function syncStatus(state: SyncState): SyncStatusView {
  if (!state.online) {
    return { kind: 'offline', label: state.pending > 0 ? `Offline · ${changes(state.pending)} pending` : 'Offline', tap: 'details' }
  }
  if (state.running) {
    return { kind: 'syncing', label: 'Syncing…', tap: 'details' }
  }
  if (state.lastError) {
    return state.pending > 0
      ? { kind: 'error', label: `${changes(state.pending)} pending · sync error`, tap: 'both' }
      : { kind: 'error', label: 'Sync error', tap: 'details' }
  }
  if (state.rejected.length > 0) {
    return { kind: 'rejected', label: `${changes(state.rejected.length)} not accepted`, tap: 'details' }
  }
  if (state.pending > 0) {
    return { kind: 'pending', label: `${changes(state.pending)} pending`, tap: 'sync' }
  }
  return { kind: 'synced', label: 'Synced', tap: 'details' }
}

/** The marks of one kind of item (`entry` or `food`), keyed by the item's id, for the lists. */
export function marksOf(state: SyncState, kind: 'entry' | 'food'): Record<string, SyncMark> {
  // The user's own favourite flag of a food (`favorite:<uid>`) marks the food in its lists too.
  const prefixes = kind === 'food' ? ['food:', 'favorite:'] : [`${kind}:`]
  const result: Record<string, SyncMark> = {}
  for (const [key, mark] of Object.entries(state.marks)) {
    const prefix = prefixes.find((p) => key.startsWith(p))
    if (prefix) {
      const id = key.slice(prefix.length)
      // A rejected change shows over a waiting one.
      if (result[id] !== 'rejected') result[id] = mark
    }
  }
  return result
}

/** The newest change of an item that the server did not accept, if any. */
export function rejectionOf(state: SyncState, itemKey: string): RejectedChange | null {
  const found = state.rejected.filter((r) => r.itemKey === itemKey)
  return found.length > 0 ? found[found.length - 1] : null
}

function idOf(change: RejectedChange): string {
  return change.itemKey.slice(change.itemKey.indexOf(':') + 1)
}

/** The editor where a rejected change is fixed, or null where there is none (a manufacturer, a delete). */
export function fixRoute(change: RejectedChange): RouteLocationRaw | null {
  if (change.type === 'UpsertFood' || change.type === 'SetFavorite') {
    return { name: 'food', params: { id: idOf(change) } }
  }
  if (change.type === 'UpsertEntry' && change.date != null) {
    return { name: change.kind === 'Quick' ? 'quick' : 'entry', params: { id: idOf(change) }, query: { date: change.date } }
  }
  return null
}

/**
 * The server's errors keyed the way the forms key their fields: without the `food.` / `entry.` /
 * `manufacturer.` part, and with the device's names for ids (`manufacturerUid` → `manufacturerId`,
 * `foodUid` → `foodId`, a portion's `uid` → `id`).
 */
export function formErrorsOf(change: RejectedChange | null | undefined): Record<string, string[]> {
  const result: Record<string, string[]> = {}
  for (const [key, messages] of Object.entries(change?.errors ?? {})) {
    const field = key
      .replace(/^(food|entry|manufacturer|favorite)\./, '')
      .replace(/^manufacturerUid$/, 'manufacturerId')
      .replace(/^foodUid$/, 'foodId')
      .replace(/\.uid$/, '.id')
    result[field] = [...(result[field] ?? []), ...messages]
  }
  return result
}
