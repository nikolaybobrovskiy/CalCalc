// The device's own copy of the data, in IndexedDB (design: Offline sync). It holds all foods (with
// their portions) and manufacturers, the entries of the 30-day window, the outbox of changes not yet
// sent, server copies held back while an item has changes waiting ("shadows"), and the sync cursor.
//
// `idb` is a small promise wrapper over IndexedDB (about 1 kB, no other dependencies); the plain
// IndexedDB API is callback based, which makes multi-step transactions hard to read.
import { openDB, type DBSchema, type IDBPDatabase, type IDBPTransaction } from 'idb'
import type { CalorieGoal, EntrySync, FoodSync, ManufacturerSync, PushOp, SyncOpType } from '@/api/types'

export const DB_NAME = 'calcalc'
/** 1: the first stores; 2: the `barcode` index on foods. */
export const DB_VERSION = 2

export interface LocalManufacturer extends ManufacturerSync {
  /** The name normalised for search and for the unique-name rule (see lib text normalisation). */
  searchName: string
}

export interface LocalFood extends FoodSync {
  searchName: string
}

/**
 * An entry of the window, or one that left it while a change of it waited to be sent. `deletedAt`
 * is set on a deleted entry, kept as a tombstone so the id can't be logged again; reads skip it.
 * Days before the window are never stored: they load from the server (see repo `getDay`).
 */
export interface LocalEntry extends EntrySync {
  deletedAt?: string | null
}

/** `entry:<id>`, `food:<uid>`, `favorite:<food uid>` or `manufacturer:<uid>`: the item an operation changes. */
export type ItemKey = string

export interface OutboxRecord {
  /** Order of the changes on this device; the push sends them in this order. */
  seq?: number
  opId: string
  itemKey: ItemKey
  /** The item's name when the change was made, for toasts and lists. */
  name: string
  op: PushOp
  /** `rejected` operations stay until the user fixes or discards them; they are not sent again. */
  status: 'pending' | 'rejected'
  errors: Record<string, string[]> | null
}

/**
 * A server copy that arrived while the item had changes waiting. It is applied once those changes
 * are settled and the server kept its own version (superseded or deleted); `row` null means the
 * server no longer has the item in the window (deleted, or dated before the window).
 */
export interface ShadowRecord {
  itemKey: ItemKey
  row: LocalFood | LocalManufacturer | LocalEntry | null
  /**
   * True when the row came from a pull (the server's copy as last seen); false or missing when it
   * is the device's copy from before its first waiting change.
   */
  pulled?: boolean
}

export const META_KEY = 'sync'

export interface SyncMeta {
  /** The prefix ends immediately before `from`, fixed until the next complete pull. */
  balance?: { goal: CalorieGoal; from: string; prior: number } | null
  /** The server cursor after the last applied pull page. */
  cursor: number
  /** The first day of the window the copy was pulled for. */
  entriesFrom: string | null
  /**
   * Where the next checked pull starts (see sync `pullAll`). Set when a pull brought a server change
   * of an item whose change waited to be sent: the cursor that pull started from. Also set while
   * the pull after a push runs, and kept when that pull fails. The checked pull starts from here
   * again, so the device ends up with the server's copy even when the push answer is a stored one
   * from an earlier attempt (sent, but the answer was lost), which says nothing about changes made
   * since.
   */
  recheckFrom?: number | null
  /**
   * The changes the server answered as applied whose checked pull has not finished yet (it
   * failed, or a later push batch failed first). Stored when each batch is settled. The next
   * checked pull watches them too, so an overwrite still gets its toast.
   */
  recheckWatch?: AppliedChange[] | null
}

/** A change the server answered as applied: the last one sent for its item. */
export interface AppliedChange {
  itemKey: ItemKey
  name: string
  type: SyncOpType
  /** The operation as sent, with the item's state after the change. */
  op: PushOp
  /** The entry's date in the change, for an entry. */
  date: string | null
}

export interface CalCalcDb extends DBSchema {
  manufacturers: { key: string; value: LocalManufacturer; indexes: { searchName: string } }
  foods: { key: string; value: LocalFood; indexes: { manufacturerUid: string; barcode: string } }
  entries: { key: string; value: LocalEntry; indexes: { date: string } }
  outbox: { key: number; value: OutboxRecord; indexes: { itemKey: string; opId: string } }
  shadows: { key: string; value: ShadowRecord }
  meta: { key: string; value: SyncMeta }
}

export const ALL_STORES = ['manufacturers', 'foods', 'entries', 'outbox', 'shadows', 'meta'] as const

let opening: Promise<IDBPDatabase<CalCalcDb>> | null = null
let account: { id: string; isLegacyOwner: boolean } | null = null

/** Call only after the session gate; changing accounts requires unmounting and draining sync. */
export async function selectLocalAccount(user: { id: string; isLegacyOwner: boolean }): Promise<void> {
  await closeLocalDb()
  account = user
  if (user.isLegacyOwner) {
    const target = await getLocalDb()
    if (await target.get('meta', 'legacyImported')) return
    const legacy = await openDB<CalCalcDb>(DB_NAME)
    try {
      if (!ALL_STORES.every((name) => legacy.objectStoreNames.contains(name))) return
      const source = legacy.transaction([...ALL_STORES], 'readonly')
      const snapshots = await Promise.all(ALL_STORES.map(async (name) => ({
        name, keys: await source.objectStore(name).getAllKeys(), rows: await source.objectStore(name).getAll(),
      })))
      await source.done
      // Copy and marker commit together; retry after interruption is safe. Never delete the backup.
      const copy = target.transaction([...ALL_STORES], 'readwrite')
      // Another tab may have imported and synced while this tab read the legacy snapshot.
      // Recheck under the same write lock as the copy, across all database connections.
      if (await copy.objectStore('meta').get('legacyImported')) {
        await copy.done
        return
      }
      for (const { name, keys, rows } of snapshots) {
        const store = copy.objectStore(name)
        for (let i = 0; i < rows.length; i++) {
          if (store.keyPath == null) await store.put(rows[i] as never, keys[i] as never)
          else await store.put(rows[i] as never)
        }
      }
      await copy.objectStore('meta').put({ cursor: 0, entriesFrom: null }, 'legacyImported')
      await copy.done
    } finally { legacy.close() }
  }
}

export function localAccountId(): string | null { return account?.id ?? null }

export function lockLocalAccount(): void { account = null }

/** The open database; opened on first use. */
export function getLocalDb(): Promise<IDBPDatabase<CalCalcDb>> {
  if (!account) return Promise.reject(new Error('Sign in before opening local data.'))
  opening ??= openDB<CalCalcDb>(`${DB_NAME}.user.${account.id}`, DB_VERSION, {
    upgrade(db, oldVersion, _newVersion, tx) {
      if (oldVersion < 1) {
        const manufacturers = db.createObjectStore('manufacturers', { keyPath: 'uid' })
        manufacturers.createIndex('searchName', 'searchName')
        const foods = db.createObjectStore('foods', { keyPath: 'uid' })
        foods.createIndex('manufacturerUid', 'manufacturerUid')
        const entries = db.createObjectStore('entries', { keyPath: 'id' })
        entries.createIndex('date', 'date')
        const outbox = db.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true })
        outbox.createIndex('itemKey', 'itemKey')
        outbox.createIndex('opId', 'opId', { unique: true })
        db.createObjectStore('shadows', { keyPath: 'itemKey' })
        db.createObjectStore('meta')
      }
      if (oldVersion < 2) {
        // Not unique: a pull can bring another food with a code while this device's own change of
        // a food with that code still waits (design: Barcodes, Sync). Rows without a barcode (null
        // or missing) are not valid keys and stay out of the index; existing foods are read as
        // having none until they are next written.
        tx.objectStore('foods').createIndex('barcode', 'barcode')
      }
    },
    blocking() {
      // A newer version of the app wants to upgrade the database in another tab: let it.
      void closeLocalDb()
    },
  })
  return opening
}

/** Closes the database; the next use opens it again (tests use a fresh IndexedDB each time). */
export async function closeLocalDb(): Promise<void> {
  const current = opening
  opening = null
  if (current) {
    try {
      ;(await current).close()
    } catch {
      // It never opened; nothing to close.
    }
  }
}

export const entryKey = (id: string): ItemKey => `entry:${id}`
export const foodKey = (uid: string): ItemKey => `food:${uid}`
/** The signed-in user's own favourite flag of a shared food: its changes queue apart from the food's. */
export const favoriteKey = (uid: string): ItemKey => `favorite:${uid}`
export const manufacturerKey = (uid: string): ItemKey => `manufacturer:${uid}`

export type StoreName = (typeof ALL_STORES)[number]
export type WriteTx = IDBPTransaction<CalCalcDb, StoreName[], 'readwrite'>
export type ReadTx = IDBPTransaction<CalCalcDb, StoreName[], 'readonly'>

/**
 * Runs `work` in one read-write transaction over all stores, so a change and its outbox operation
 * are stored together or not at all. When `work` throws, the transaction is aborted.
 */
export async function transact<T>(work: (tx: WriteTx) => Promise<T>): Promise<T> {
  const db = await getLocalDb()
  const tx = db.transaction([...ALL_STORES], 'readwrite')
  let result: T
  try {
    result = await work(tx)
  } catch (error) {
    try {
      tx.abort()
    } catch {
      // The transaction has already finished.
    }
    await tx.done.catch(() => undefined)
    throw error
  }
  await tx.done
  return result
}

/** Runs `work` in one read-only transaction over all stores. */
export async function readTx<T>(work: (tx: ReadTx) => Promise<T>): Promise<T> {
  const db = await getLocalDb()
  const tx = db.transaction([...ALL_STORES], 'readonly')
  const result = await work(tx)
  await tx.done
  return result
}
