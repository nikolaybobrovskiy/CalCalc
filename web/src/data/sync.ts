// The sync engine (design: Offline sync). A sync pulls the server's changes after the stored
// cursor, then pushes the outbox in the order the changes were made, then pulls once more so the
// device holds the server's copy of what it just sent. Only one sync runs at a time; a sync asked
// for while one runs happens right after it.
//
// It runs on start, on the browser `online` event, when the page becomes visible, after each local
// write while online, every 60 s while online with changes waiting, and on "Sync now". A failed
// sync is retried after 2 s, 4 s, 8 s … up to 60 s. When the server runs another API version the
// engine stops for good (the HTTP layer reloads the page).
import { reactive } from 'vue'
import { ApiError, pullSync, pushSync } from '@/api/client'
import type {
  EntryKind,
  EntryState,
  EntrySync,
  FoodState,
  FoodSync,
  ManufacturerState,
  ManufacturerSync,
  PortionSync,
  PushOp,
  PushResult,
  PushStatus,
  SyncOpType,
  SyncPullView,
  SyncPushView,
} from '@/api/types'
import { notifyDataChanged, onLocalWrite } from './changes'
import {
  entryKey,
  favoriteKey,
  localAccountId,
  foodKey,
  manufacturerKey,
  META_KEY,
  readTx,
  transact,
  type AppliedChange,
  type ItemKey,
  type LocalEntry,
  type LocalFood,
  type LocalManufacturer,
  type OutboxRecord,
  type ShadowRecord,
  type SyncMeta,
  type WriteTx,
} from './db'
import { windowStart } from './repo'
import { normalizeSearch } from './text'

export const PULL_LIMIT = 500
export const PUSH_LIMIT = 500
export const SYNC_INTERVAL_MS = 60_000
export const RETRY_FIRST_MS = 2_000
export const RETRY_MAX_MS = 60_000
export const VERSION_MISMATCH_MESSAGE = 'This app version does not match the server; the page reloads.'

export interface SyncTransport {
  pull: (since: number, entriesFrom: string, limit: number) => Promise<SyncPullView>
  push: (ops: PushOp[]) => Promise<SyncPushView>
}

export interface SyncTimers {
  setTimeout: (run: () => void, ms: number) => unknown
  clearTimeout: (handle: unknown) => void
  setInterval: (run: () => void, ms: number) => unknown
  clearInterval: (handle: unknown) => void
}

/** This device's change was overwritten during sync: by a newer change, or by a delete. */
export interface OverwriteEvent {
  kind: 'replaced' | 'deleted'
  name: string
}

/** A change the server refused; it stays on the device until it is fixed or discarded. */
export interface RejectedChange {
  opId: string
  itemKey: ItemKey
  name: string
  type: SyncOpType
  /** The entry's date and kind in the change, for an entry (where its editor is); null otherwise. */
  date: string | null
  kind: EntryKind | null
  errors: Record<string, string[]>
}

/** What the screens show on an item: its changes wait to be sent, or one was not accepted. */
export type SyncMark = 'pending' | 'rejected'

export interface SyncState {
  /** The browser says it is online (`navigator.onLine`). */
  online: boolean
  running: boolean
  /** Changes waiting to be sent (rejected ones not counted). */
  pending: number
  rejected: RejectedChange[]
  /** The mark of each item with changes in the outbox; a rejected change wins over a waiting one. */
  marks: Record<ItemKey, SyncMark>
  /** The message of the last failed sync; null after a sync that worked. */
  lastError: string | null
  /** Device time of the last sync that worked, ISO 8601. */
  lastSyncedAt: string | null
}

export interface SyncEngine {
  readonly state: SyncState
  /** Starts the triggers and runs a first sync. */
  start: () => void
  /** Removes the triggers and any waiting retry. */
  stop: () => void
  /** Syncs now, or right after the sync that runs; resolves when that sync is done. */
  syncNow: () => Promise<void>
  /** Resolves once no sync is running. */
  idle: () => Promise<void>
  /** Drops a rejected change; the item goes back to the server's copy unless other changes wait. */
  discardRejected: (opId: string) => Promise<void>
  /** Reads the outbox counts again (after a local write). */
  refresh: () => Promise<void>
}

export interface SyncOptions {
  transport?: SyncTransport
  timers?: SyncTimers
  isOnline?: () => boolean
  onOverwritten?: (event: OverwriteEvent) => void
  onRejected?: (change: RejectedChange) => void
}

export function overwriteMessage(event: OverwriteEvent): string {
  return event.kind === 'deleted'
    ? `Your change to ${event.name} was dropped: it was deleted on another device`
    : `Your change to ${event.name} was replaced by a newer one from another device`
}

export function rejectedMessage(change: RejectedChange, translate?: (message: string, params?: Record<string, string | number>) => string): string {
  const messages = [...new Set(Object.values(change.errors).flat())]
  if (translate) return translate('Your change to {name} was not accepted: {errors}', { name: change.name, errors: messages.map(message => translate(message)).join(' ') })
  return `Your change to ${change.name} was not accepted: ${messages.join(' ')}`
}

const httpTransport: SyncTransport = {
  pull: (since, entriesFrom, limit) => pullSync(since, entriesFrom, limit),
  push: (ops) => pushSync(ops),
}

const browserTimers: SyncTimers = {
  setTimeout: (run, ms) => globalThis.setTimeout(run, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval: (run, ms) => globalThis.setInterval(run, ms),
  clearInterval: (handle) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>),
}

function toRejected(record: OutboxRecord): RejectedChange {
  return {
    opId: record.opId,
    itemKey: record.itemKey,
    name: record.name,
    type: record.op.type,
    date: record.op.entry?.date ?? null,
    kind: record.op.entry?.kind ?? null,
    errors: record.errors ?? {},
  }
}

function storeOf(itemKey: ItemKey): 'entries' | 'foods' | 'manufacturers' {
  if (itemKey.startsWith('entry:')) return 'entries'
  if (itemKey.startsWith('food:') || itemKey.startsWith('favorite:')) return 'foods'
  return 'manufacturers'
}

function idOf(itemKey: ItemKey): string {
  return itemKey.slice(itemKey.indexOf(':') + 1)
}

/**
 * Puts a server copy (or its absence) in place of the device's copy of an item. An absent copy
 * drops the item; an entry that left the window loads from the server with its day.
 */
async function restore(tx: WriteTx, itemKey: ItemKey, row: ShadowRecord['row'], pulled = false): Promise<void> {
  const store = storeOf(itemKey)
  if (itemKey.startsWith('favorite:')) {
    // Only the user's own flag goes back to the server's; the shared food keeps its device copy.
    const local = await tx.objectStore('foods').get(idOf(itemKey))
    if (local && row) await tx.objectStore('foods').put({ ...local, isFavorite: (row as LocalFood).isFavorite })
    // A server that no longer has the food (it starts over) leaves it only for its own waiting changes.
    else if (local && pulled && !(await foodNeededByWaitingChanges(tx, local.uid))) {
      await tx.objectStore('foods').delete(local.uid)
    }
    return
  }
  if (row) {
    if (store === 'entries') await tx.objectStore('entries').put(row as LocalEntry)
    else if (store === 'foods') {
      // The user's flag waiting to be sent stays on the device, whatever the food row brings.
      const flagWaits = (await tx.objectStore('outbox').index('itemKey').count(favoriteKey((row as LocalFood).uid))) > 0
      const local = flagWaits ? await tx.objectStore('foods').get((row as LocalFood).uid) : undefined
      await tx.objectStore('foods').put(local ? { ...(row as LocalFood), isFavorite: local.isFavorite } : (row as LocalFood))
    }
    else await tx.objectStore('manufacturers').put(row as LocalManufacturer)
  } else {
    await tx.objectStore(store).delete(idOf(itemKey))
  }
}

/** True when a change of the food, or an entry that logs it, still waits (also a rejected one: it can be fixed and sent again). */
async function foodNeededByWaitingChanges(tx: WriteTx, uid: string): Promise<boolean> {
  return (await tx.objectStore('outbox').getAll()).some((r) => r.itemKey === foodKey(uid) || r.op.entry?.foodUid === uid)
}

async function itemsWithChanges(tx: WriteTx): Promise<Set<ItemKey>> {
  return new Set((await tx.objectStore('outbox').getAll()).map((r) => r.itemKey))
}

const same = (a: number | string | null | undefined, b: number | string | null | undefined): boolean => (a ?? null) === (b ?? null)
const cleanText = (text: string | null | undefined): string | null => (text?.trim() ? text.trim() : null)

function sameManufacturer(sent: ManufacturerState, row: ManufacturerSync): boolean {
  return same(cleanText(row.name), cleanText(sent.name)) && row.isArchived === sent.isArchived
}

function samePortions(sent: PortionSync[], row: PortionSync[]): boolean {
  const key = (list: PortionSync[]): string =>
    JSON.stringify(list.map((p) => [p.uid, cleanText(p.name), p.grams]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))))
  return key(sent) === key(row)
}

function sameFood(sent: FoodState, row: FoodSync): boolean {
  return same(cleanText(row.name), cleanText(sent.name))
    && same(row.manufacturerUid, sent.manufacturerUid)
    && row.basis === sent.basis
    && row.kcal === sent.kcal
    && row.protein === sent.protein
    && row.fat === sent.fat
    && row.carbs === sent.carbs
    && same(row.standardPortionGrams, sent.standardPortionGrams)
    && row.isArchived === sent.isArchived
    && row.source === sent.source
    && same(row.barcode ?? null, sent.barcode ?? null)
    && samePortions(sent.portions, row.portions)
}

/** The server's entry against the sent state, the way the server stores a change (trimmed names, 0 for missing macros). */
function sameEntry(sent: EntryState, row: EntrySync): boolean {
  if (row.date !== sent.date || row.kind !== sent.kind) return false
  if (sent.kind === 'Quick') {
    const quick = sent.quick
    return quick != null
      && same(row.kcal, quick.kcal ?? 0)
      && same(row.protein, quick.protein ?? 0)
      && same(row.fat, quick.fat ?? 0)
      && same(row.carbs, quick.carbs ?? 0)
      && same(cleanText(row.note), cleanText(quick.note))
  }
  return same(row.foodUid, sent.foodUid)
    && same(cleanText(row.foodName), cleanText(sent.foodName))
    && same(row.grams, sent.grams)
    && same(row.portionFraction, sent.portionFraction)
    && same(row.kcalPer100g, sent.kcalPer100g)
    && same(row.proteinPer100g, sent.proteinPer100g)
    && same(row.fatPer100g, sent.fatPer100g)
    && same(row.carbsPer100g, sent.carbsPer100g)
    && same(row.kcalPerPortion, sent.kcalPerPortion)
    && same(row.proteinPerPortion, sent.proteinPerPortion)
    && same(row.fatPerPortion, sent.fatPerPortion)
    && same(row.carbsPerPortion, sent.carbsPerPortion)
}

/**
 * Watches the pull after a push for the items whose changes were just applied. A copy that differs
 * from the state sent, a delete, or a move before the window means another device changed the item
 * after this device's change was stored: that happens when the answer was a stored one from an
 * earlier attempt. Each such item gives one overwrite event.
 */
class Watch {
  readonly events: OverwriteEvent[] = []

  constructor(private readonly applied: Map<ItemKey, AppliedChange>) {}

  seen(key: ItemKey, row: ManufacturerSync | FoodSync | EntrySync): void {
    const change = this.applied.get(key)
    if (!change) return
    const { op } = change
    const kept = op.manufacturer
      ? sameManufacturer(op.manufacturer, row as ManufacturerSync)
      : op.food
        ? sameFood(op.food, row as FoodSync)
        : op.favorite
          ? (row as FoodSync).isFavorite === op.favorite.isFavorite
          : op.entry
            ? sameEntry(op.entry, row as EntrySync)
            : true
    if (!kept) {
      this.report(key, 'replaced')
    }
  }

  deleted(key: ItemKey): void {
    const change = this.applied.get(key)
    if (change && change.type !== 'DeleteEntry') {
      this.report(key, 'deleted')
    }
  }

  left(key: ItemKey, entriesFrom: string): void {
    const change = this.applied.get(key)
    if (change && change.type === 'UpsertEntry' && change.date != null && change.date >= entriesFrom) {
      this.report(key, 'replaced')
    }
  }

  private report(key: ItemKey, kind: OverwriteEvent['kind']): void {
    this.events.push({ kind, name: this.applied.get(key)!.name })
    this.applied.delete(key)
  }
}

/**
 * Applies one pull page. Items with changes waiting keep the device's copy; the server's waits as
 * their shadow. Stores the new cursor, and `recheckFrom` (see SyncMeta): kept when already set,
 * else `startSince` when the page held a change of an item whose change waits to be sent. Returns
 * true when the page held such a change.
 */
async function applyPage(
  view: SyncPullView,
  entriesFrom: string,
  reset: boolean,
  startSince: number,
  watch: Watch | null,
): Promise<boolean> {
  return transact(async (tx) => {
    let waiting = await itemsWithChanges(tx)
    const sending = new Set((await tx.objectStore('outbox').getAll()).filter((r) => r.status === 'pending').map((r) => r.itemKey))
    let overlap = false
    if (reset) {
      // The server starts over (a restored backup): drop everything except items with changes waiting.
      for (const store of ['manufacturers', 'foods', 'entries'] as const) {
        const keys = await tx.objectStore(store).getAllKeys()
        for (const key of keys) {
          const itemKey = store === 'entries' ? entryKey(key) : store === 'foods' ? foodKey(key) : manufacturerKey(key)
          // A food that waits only for the user's flag stays too: the flag is sent for it.
          const flagKey = store === 'foods' ? favoriteKey(key) : null
          if (flagKey && waiting.has(flagKey)) {
            await tx.objectStore('shadows').put({ itemKey: flagKey, row: null, pulled: true })
            overlap ||= sending.has(flagKey)
          }
          if (waiting.has(itemKey)) {
            await tx.objectStore('shadows').put({ itemKey, row: null, pulled: true })
            overlap ||= sending.has(itemKey)
          } else if (!(flagKey && waiting.has(flagKey))) {
            await tx.objectStore(store).delete(key)
          }
        }
      }
      waiting = await itemsWithChanges(tx)
    }
    const shadowStore = tx.objectStore('shadows')
    const shadows = {
      put: async (shadow: ShadowRecord): Promise<void> => {
        overlap ||= sending.has(shadow.itemKey)
        await shadowStore.put(shadow)
      },
    }

    for (const m of view.manufacturers) {
      const row: LocalManufacturer = { ...m, searchName: normalizeSearch(m.name) }
      const key = manufacturerKey(m.uid)
      if (waiting.has(key)) await shadows.put({ itemKey: key, row, pulled: true })
      else {
        watch?.seen(key, m)
        await tx.objectStore('manufacturers').put(row)
      }
    }
    for (const f of view.foods) {
      const row: LocalFood = { ...f, searchName: normalizeSearch(f.name) }
      const key = foodKey(f.uid)
      const flag = favoriteKey(f.uid)
      // The user's flag waits apart from the food: the server's flag is kept as its shadow, and
      // the device flag stays whatever the food row brings.
      const flagWaits = waiting.has(flag)
      if (flagWaits) await shadows.put({ itemKey: flag, row, pulled: true })
      else watch?.seen(flag, f)
      if (waiting.has(key)) await shadows.put({ itemKey: key, row, pulled: true })
      else {
        watch?.seen(key, f)
        const local = flagWaits ? await tx.objectStore('foods').get(f.uid) : undefined
        await tx.objectStore('foods').put(local ? { ...row, isFavorite: local.isFavorite } : row)
      }
    }
    const entries = tx.objectStore('entries')
    for (const e of view.entries) {
      const row: LocalEntry = { ...e, deletedAt: null }
      const key = entryKey(e.id)
      if (waiting.has(key)) await shadows.put({ itemKey: key, row, pulled: true })
      else {
        watch?.seen(key, e)
        await entries.put(row)
      }
    }
    for (const d of view.deletedEntries) {
      const key = entryKey(d.id)
      if (waiting.has(key)) {
        await shadows.put({ itemKey: key, row: null, pulled: true })
        continue
      }
      watch?.deleted(key)
      const local = await entries.get(d.id)
      if (local) {
        // Kept as a tombstone, so the id can't be logged again on this device.
        await entries.put({ ...local, deletedAt: d.deletedAt })
      }
    }
    for (const id of view.entriesOutsideWindow) {
      const key = entryKey(id)
      if (waiting.has(key)) {
        await shadows.put({ itemKey: key, row: null, pulled: true })
        continue
      }
      watch?.left(key, entriesFrom)
      await entries.delete(id)
    }
    const meta = await tx.objectStore('meta').get(META_KEY)
    const recheckFrom = meta?.recheckFrom ?? (overlap ? startSince : null)
    const next = { ...meta, cursor: view.cursor, entriesFrom, recheckFrom }
    if (reset) delete next.balance
    if (!view.hasMore) {
      next.balance = view.goal && view.kcalBeforeWindow != null
        ? { goal: view.goal, from: entriesFrom, prior: view.kcalBeforeWindow }
        : null
    }
    await tx.objectStore('meta').put(next, META_KEY)
    return overlap
  })
}

/** Drops entries dated before the window, except those with changes waiting. */
async function pruneWindow(entriesFrom: string): Promise<void> {
  await transact(async (tx) => {
    const waiting = await itemsWithChanges(tx)
    const entries = tx.objectStore('entries')
    const older = await entries.index('date').getAll(IDBKeyRange.upperBound(entriesFrom, true))
    for (const entry of older) {
      if (!waiting.has(entryKey(entry.id))) {
        await entries.delete(entry.id)
      }
    }
  })
}

/** Puts `to` in place of a merged manufacturer `from` in the copy and the outbox. */
async function replaceManufacturer(tx: WriteTx, from: string, to: string): Promise<void> {
  const makers = tx.objectStore('manufacturers')
  const local = await makers.get(from)
  if (local) {
    await makers.delete(from)
    if (!(await makers.get(to))) {
      await makers.put({ ...local, uid: to })
    }
  }
  const foods = tx.objectStore('foods')
  for (const food of await foods.index('manufacturerUid').getAll(from)) {
    await foods.put({ ...food, manufacturerUid: to })
  }
  const outbox = tx.objectStore('outbox')
  for (const record of await outbox.getAll()) {
    let changed = false
    if (record.op.manufacturer?.uid === from) {
      record.op.manufacturer.uid = to
      record.itemKey = manufacturerKey(to)
      changed = true
    }
    if (record.op.food?.manufacturerUid === from) {
      record.op.food.manufacturerUid = to
      changed = true
    }
    if (changed) {
      await outbox.put(record)
    }
  }
  const shadows = tx.objectStore('shadows')
  const shadow = await shadows.get(manufacturerKey(from))
  if (shadow) {
    await shadows.delete(manufacturerKey(from))
    if (!(await shadows.get(manufacturerKey(to)))) {
      await shadows.put({ ...shadow, itemKey: manufacturerKey(to) })
    }
  }
}

interface Settled {
  overwritten: OverwriteEvent[]
  rejected: RejectedChange[]
}

/**
 * Applies the push results to the device: sent operations leave the outbox, a rejected one stays
 * (not sent again) and is reported. Once an item has no changes left, a superseded change gives way
 * to the server's copy (its shadow), and a change to an entry deleted elsewhere drops the entry.
 * An applied change keeps the device's copy; the pull after the push brings the server's.
 */
async function settle(records: OutboxRecord[], results: PushResult[]): Promise<Settled> {
  return transact(async (tx) => {
    const outbox = tx.objectStore('outbox')
    const finals = new Map<ItemKey, { status: PushStatus; change: AppliedChange }>()
    const rejected: RejectedChange[] = []

    for (let i = 0; i < records.length; i++) {
      const record = (await outbox.get(records[i].seq!)) ?? records[i]
      const result = results[i]
      if (result.status === 'Rejected') {
        record.status = 'rejected'
        record.errors = result.errors ?? {}
        await outbox.put(record)
        rejected.push(toRejected(record))
        continue
      }
      await outbox.delete(record.seq!)
      let itemKey = record.itemKey
      if (result.mergedInto && record.op.type === 'UpsertManufacturer' && record.op.manufacturer && result.mergedInto !== record.op.manufacturer.uid) {
        const from = record.op.manufacturer.uid
        await replaceManufacturer(tx, from, result.mergedInto)
        finals.delete(itemKey)
        itemKey = manufacturerKey(result.mergedInto)
      }
      if (result.status === 'Applied' || result.status === 'Merged') {
        // A newer change that went through clears older rejected ones of the same item.
        for (const old of await outbox.index('itemKey').getAll(itemKey)) {
          if (old.status === 'rejected' && old.seq! < record.seq!) {
            await outbox.delete(old.seq!)
          }
        }
      }
      const change: AppliedChange = { itemKey, name: record.name, type: record.op.type, op: record.op, date: record.op.entry?.date ?? null }
      finals.set(itemKey, { status: result.status, change })
    }

    const overwritten: OverwriteEvent[] = []
    const applied = new Map<ItemKey, AppliedChange>()
    // Superseded and deleted items whose own overwrite event is raised here: a change of theirs kept
    // from an earlier batch must not raise it again in the checked pull.
    const reported = new Set<ItemKey>()
    const shadows = tx.objectStore('shadows')
    for (const [itemKey, final] of finals) {
      if (final.status === 'Deleted') {
        // A delete wins: the entry goes, with every change still waiting for it.
        for (const left of await outbox.index('itemKey').getAll(itemKey)) {
          await outbox.delete(left.seq!)
        }
        const entry = await tx.objectStore('entries').get(idOf(itemKey))
        if (entry) {
          await tx.objectStore('entries').put({ ...entry, deletedAt: entry.deletedAt ?? new Date().toISOString() })
        }
        await shadows.delete(itemKey)
        overwritten.push({ kind: 'deleted', name: final.change.name })
        reported.add(itemKey)
        continue
      }
      if (final.status === 'Superseded') {
        reported.add(itemKey)
      } else if (final.status === 'Applied') {
        // Watched by the checked pull, also while a later change of the item still waits. Merged is
        // left out: the server may give the kept manufacturer a later edit time itself.
        applied.set(itemKey, final.change)
      }
      if ((await outbox.index('itemKey').count(itemKey)) > 0) {
        continue
      }
      const shadow = await shadows.get(itemKey)
      if (final.status === 'Superseded') {
        // A copy from a pull wins even when it is null: the item left the window on the server.
        if (shadow && (shadow.pulled || shadow.row)) {
          await restore(tx, itemKey, shadow.row, shadow.pulled)
        }
        overwritten.push({ kind: 'replaced', name: final.change.name })
      }
      await shadows.delete(itemKey)
    }
    // The watched changes are kept with the settle, so the checked pull still watches them when a
    // later batch fails. An applied change sets its item's entry; a superseded or deleted one
    // removes it, since its event is raised above.
    const metaStore = tx.objectStore('meta')
    const meta = await metaStore.get(META_KEY)
    const watch = new Map((meta?.recheckWatch ?? []).map((change) => [change.itemKey, change]))
    let watchChanged = false
    for (const key of reported) {
      watchChanged = watch.delete(key) || watchChanged
    }
    for (const [key, change] of applied) {
      watch.set(key, change)
      watchChanged = true
    }
    if (watchChanged) {
      await metaStore.put({
        cursor: 0,
        entriesFrom: null,
        ...meta,
        recheckFrom: meta?.recheckFrom ?? meta?.cursor ?? 0,
        recheckWatch: [...watch.values()],
      }, META_KEY)
    }
    return { overwritten, rejected }
  })
}

export function createSyncEngine(options: SyncOptions = {}): SyncEngine {
  const transport = options.transport ?? httpTransport
  const timers = options.timers ?? browserTimers
  const isOnline = options.isOnline ?? (() => navigator.onLine)

  const state = reactive<SyncState>({ online: isOnline(), running: false, pending: 0, rejected: [], marks: {}, lastError: null, lastSyncedAt: null })

  let running: Promise<void> | null = null
  let again = false
  let blocked = false
  let failures = 0
  let retryHandle: unknown = null
  let intervalHandle: unknown = null
  let started = false
  let stopped = false
  let owner: string | null = null
  function assertActive(): void {
    if (stopped || owner !== localAccountId()) throw new ApiError('session', 'Sync session ended.')
  }
  let stopWrites: (() => void) | null = null

  /** Counts the reads of the outbox, so an older read that ends late doesn't overwrite a newer one. */
  let refreshes = 0
  /** The latest read of the outbox, so `idle` can wait for it. */
  let lastRefresh: Promise<void> = Promise.resolve()

  function refresh(): Promise<void> {
    lastRefresh = readOutbox()
    return lastRefresh
  }

  async function readOutbox(): Promise<void> {
    const mine = ++refreshes
    const records = await readTx((tx) => tx.objectStore('outbox').getAll())
    if (mine !== refreshes) return
    state.online = isOnline()
    state.pending = records.filter((r) => r.status === 'pending').length
    state.rejected = records.filter((r) => r.status === 'rejected').map(toRejected)
    const marks: Record<ItemKey, SyncMark> = {}
    for (const record of records) {
      if (record.status === 'rejected' || !marks[record.itemKey]) {
        marks[record.itemKey] = record.status
      }
    }
    state.marks = marks
  }

  /**
   * Pulls every page after the cursor. With `checked` set this is a checked pull: the pull after a
   * push, or the one a sync runs while `recheckFrom` is stored and nothing waits. It starts from
   * `recheckFrom` when one is set and watches the applied changes that `settle` stored in
   * `recheckWatch` (the stored list is the only one: an item a later batch superseded is already
   * gone from it). Until it finishes, `recheckFrom` and those changes stay stored, so when it fails
   * the next sync runs it again and an overwrite still gets its toast.
   */
  async function pullAll(checked: boolean): Promise<void> {
    const from = windowStart()
    const meta = await readTx((tx) => tx.objectStore('meta').get(META_KEY))
    // A window that starts earlier than the copy (the device clock went back) needs a full pull.
    const known = meta != null && meta.entriesFrom != null && meta.entriesFrom <= from
    let since = known ? meta.cursor : 0
    let watch: Watch | null = null
    if (checked) {
      const changes = new Map((meta?.recheckWatch ?? []).map((change) => [change.itemKey, change]))
      if (known && meta.recheckFrom != null) {
        since = Math.min(since, meta.recheckFrom)
      }
      await writeMeta({ recheckFrom: since, recheckWatch: [...changes.values()] })
      watch = new Watch(changes)
    }
    const startSince = since
    let overlapFrom: number | null = null
    let first = true
    for (;;) {
      assertActive()
      const page = await transport.pull(since, from, PULL_LIMIT)
      assertActive()
      const reset = first && page.reset
      const pageStart = reset ? 0 : startSince
      if (await applyPage(page, from, reset, pageStart, watch)) {
        overlapFrom ??= pageStart
      }
      first = false
      since = page.cursor
      if (!page.hasMore) break
    }
    if (checked) {
      // Done: the next checked pull starts from here again only when this one met a change waiting.
      await writeMeta({ recheckFrom: overlapFrom, recheckWatch: null })
    }
    await pruneWindow(from)
    notifyDataChanged()
    for (const event of watch?.events ?? []) options.onOverwritten?.(event)
  }

  async function writeMeta(change: Partial<SyncMeta>): Promise<void> {
    await transact(async (tx) => {
      const meta = await tx.objectStore('meta').get(META_KEY)
      await tx.objectStore('meta').put({ cursor: 0, entriesFrom: null, ...meta, ...change }, META_KEY)
    })
  }

  /** True when a `recheckFrom` is stored and no change waits to be sent. */
  async function recheckWaiting(): Promise<boolean> {
    return readTx(async (tx) => {
      const meta = await tx.objectStore('meta').get(META_KEY)
      if (meta?.recheckFrom == null) return false
      return (await tx.objectStore('outbox').getAll()).every((r) => r.status !== 'pending')
    })
  }

  /** Pushes waiting changes in batches; returns whether anything was sent. */
  async function pushAll(): Promise<boolean> {
    let sent = false
    for (;;) {
      const records = (await readTx((tx) => tx.objectStore('outbox').getAll()))
        .filter((r) => r.status === 'pending')
        .slice(0, PUSH_LIMIT)
      if (records.length === 0) break
      assertActive()
      const view = await transport.push(records.map((r) => r.op))
      assertActive()
      if (!view || !Array.isArray(view.results) || view.results.length !== records.length) {
        throw new ApiError('server', 'The server answered the push with an unexpected body.')
      }
      const settled = await settle(records, view.results)
      sent = true
      notifyDataChanged()
      for (const event of settled.overwritten) options.onOverwritten?.(event)
      for (const change of settled.rejected) options.onRejected?.(change)
      if (records.length < PUSH_LIMIT) break
    }
    return sent
  }

  function scheduleRetry(): void {
    if (retryHandle !== null) {
      timers.clearTimeout(retryHandle)
    }
    const delay = Math.min(RETRY_FIRST_MS * 2 ** failures, RETRY_MAX_MS)
    failures++
    retryHandle = timers.setTimeout(() => {
      retryHandle = null
      void syncNow()
    }, delay)
  }

  async function runOnce(): Promise<void> {
    if (blocked || stopped) return
    owner ??= localAccountId()
    state.running = true
    try {
      await pullAll(false)
      if (await pushAll()) {
        await pullAll(true)
      } else if (await recheckWaiting()) {
        // A recheck that did not run after an earlier push (its pull failed): run it now.
        await pullAll(true)
      }
      state.lastError = null
      state.lastSyncedAt = new Date().toISOString()
      failures = 0
      if (retryHandle !== null) {
        timers.clearTimeout(retryHandle)
        retryHandle = null
      }
    } catch (error) {
      if (stopped || (error instanceof ApiError && error.kind === 'session')) {
        blocked = true
        state.lastError = 'Session ended. Sign in again.'
      } else if (error instanceof ApiError && error.kind === 'reload') {
        blocked = true
        state.lastError = VERSION_MISMATCH_MESSAGE
      } else {
        state.lastError = error instanceof Error ? error.message : String(error)
        scheduleRetry()
      }
    } finally {
      if (!stopped && owner === localAccountId()) await refresh().catch(() => undefined)
      state.running = false
    }
  }

  function syncNow(): Promise<void> {
    if (stopped || blocked) return Promise.resolve()
    if (running) {
      again = true
      return running
    }
    running = (async () => {
      do {
        again = false
        await runOnce()
      } while (again && !blocked)
    })().finally(() => {
      running = null
    })
    return running
  }

  async function idle(): Promise<void> {
    while (running) {
      await running
    }
    await lastRefresh.catch(() => undefined)
  }

  const onOnline = (): void => {
    state.online = isOnline()
    void syncNow()
  }
  const onOffline = (): void => {
    state.online = isOnline()
  }
  const onVisible = (): void => {
    if (document.visibilityState === 'visible') void syncNow()
  }

  function start(): void {
    if (started) return
    stopped = false
    started = true
    state.online = isOnline()
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    document.addEventListener('visibilitychange', onVisible)
    stopWrites = onLocalWrite(() => {
      // The marks and counts show the write at once; the sync that follows (online) sends it.
      void refresh().catch(() => undefined)
      if (isOnline()) void syncNow()
    })
    intervalHandle = timers.setInterval(() => {
      if (isOnline() && state.pending > 0) void syncNow()
    }, SYNC_INTERVAL_MS)
    void syncNow()
  }

  function stop(): void {
    stopped = true
    again = false
    if (started) {
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
      document.removeEventListener('visibilitychange', onVisible)
      stopWrites?.()
      stopWrites = null
      timers.clearInterval(intervalHandle)
      intervalHandle = null
      started = false
    }
    if (retryHandle !== null) {
      timers.clearTimeout(retryHandle)
      retryHandle = null
    }
  }

  async function discardRejected(opId: string): Promise<void> {
    await transact(async (tx) => {
      const outbox = tx.objectStore('outbox')
      const record = await outbox.index('opId').get(opId)
      if (!record || record.status !== 'rejected') return
      await outbox.delete(record.seq!)
      if ((await outbox.index('itemKey').count(record.itemKey)) > 0) return
      const shadow = await tx.objectStore('shadows').get(record.itemKey)
      if (shadow) {
        await restore(tx, record.itemKey, shadow.row, shadow.pulled)
        await tx.objectStore('shadows').delete(record.itemKey)
      }
    })
    await refresh()
    notifyDataChanged()
  }

  return { state, start, stop, syncNow, idle, discardRejected, refresh }
}
