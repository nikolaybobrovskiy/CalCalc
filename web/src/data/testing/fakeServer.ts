// An in-memory stand-in for the server's sync API, for the data layer specs. It follows the rules
// of the design's Offline sync section that the device depends on: one change counter, pull after
// a cursor with an entry window, push in request order with last change wins by editedAt (then
// arrival), delete wins, idempotent results by opId, and manufacturer merge by name. It does not
// repeat the server's validation; a spec scripts a rejection with `rejectWhen`.
import { ApiError } from '@/api/client'
import type {
  EntryState,
  EntrySync,
  EntryUpdate,
  FoodState,
  FoodSync,
  ManufacturerSync,
  PushOp,
  PushResult,
  ServerDayView,
  ServerEntryView,
  SyncPullView,
  SyncPushView,
} from '@/api/types'
import type { SyncTransport } from '@/data/sync'

interface Tracked<T> {
  row: T
  seq: number
  editedAt: string
  arrivedAt: number
}

interface Tombstone {
  id: string
  deletedAt: string
  seq: number
}

function normalize(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase().replace(/ё/g, 'е')
}

function round1(value: number): number {
  return Math.sign(value) * Math.round(Math.abs(value) * 10 + 1e-9) / 10
}

export class FakeServer {
  offline = false
  /** Number of pull and push calls, so a spec can check what the device sent. */
  pulls: { since: number; entriesFrom: string; limit: number }[] = []
  pushes: PushOp[][] = []
  /** Returns field errors to reject an operation, or null to apply it. */
  rejectWhen: ((op: PushOp) => Record<string, string[]> | null) | null = null
  /** When set, every request answers like a server with another API version. */
  versionMismatch = false
  /** When set, the next push is applied but its answer is lost on the way back. */
  loseNextPushAnswer = false
  /** When set, the next push does not reach the server. */
  failNextPush = false

  private counter = 0
  private arrival = 0
  readonly manufacturers = new Map<string, Tracked<ManufacturerSync>>()
  readonly foods = new Map<string, Tracked<FoodSync>>()
  readonly entries = new Map<string, Tracked<EntrySync>>()
  readonly tombstones = new Map<string, Tombstone>()
  private readonly results = new Map<string, PushResult>()
  private readonly merged = new Map<string, string>()
  /** The edit time and arrival of the stored favourite change per food (the one user this fake serves). */
  private readonly favoriteStamps = new Map<string, { editedAt: string; arrivedAt: number }>()

  readonly transport: SyncTransport = {
    pull: async (since, entriesFrom, limit) => {
      this.check()
      this.pulls.push({ since, entriesFrom, limit })
      return this.pull(since, entriesFrom, limit)
    },
    push: async (ops) => {
      this.check()
      if (this.failNextPush) {
        this.failNextPush = false
        throw new ApiError('unreachable', 'The server cannot be reached.')
      }
      this.pushes.push(structuredClone(ops))
      const answer = this.push(ops)
      if (this.loseNextPushAnswer) {
        this.loseNextPushAnswer = false
        throw new ApiError('unreachable', 'The connection to the server was lost.')
      }
      return answer
    },
  }

  /**
   * The older day and entry endpoints (`GET /api/days/{date}`, `PUT` and `DELETE /api/entries/{id}`)
   * that the device uses for days before its window, in the shape `configureRepo` takes. The entry
   * update covers the date and a quick entry's values, or new grams from the entry's snapshot.
   */
  readonly olderEndpoints = {
    loadServerDay: async (date: string): Promise<ServerDayView> => {
      this.check()
      const entries = [...this.entries.values()].map((e) => e.row).filter((row) => row.date === date).map((row) => this.serverView(row))
      const sum = (pick: (e: ServerEntryView) => number): number => round1(entries.reduce((total, e) => total + pick(e), 0))
      return { date, totals: { kcal: sum((e) => e.kcal), protein: sum((e) => e.protein), fat: sum((e) => e.fat), carbs: sum((e) => e.carbs) }, entries }
    },
    updateServerEntry: async (id: string, body: EntryUpdate): Promise<ServerEntryView> => {
      this.check()
      const tracked = this.entries.get(id)
      if (!tracked) {
        throw new ApiError('server', `Entry ${id} does not exist.`, 404)
      }
      const row = tracked.row
      const change: Partial<EntrySync> = { date: body.date }
      if (body.quick) {
        const note = body.quick.note?.trim() ? body.quick.note.trim() : null
        Object.assign(change, {
          kcal: body.quick.kcal ?? 0, protein: body.quick.protein ?? 0, fat: body.quick.fat ?? 0, carbs: body.quick.carbs ?? 0, note, foodName: note ?? 'Quick entry',
        })
      } else if (body.grams != null && row.kcalPer100g != null) {
        Object.assign(change, {
          grams: body.grams,
          portionFraction: null,
          kcal: round1((row.kcalPer100g * body.grams) / 100),
          protein: round1(((row.proteinPer100g ?? 0) * body.grams) / 100),
          fat: round1(((row.fatPer100g ?? 0) * body.grams) / 100),
          carbs: round1(((row.carbsPer100g ?? 0) * body.grams) / 100),
        })
      }
      this.editEntry(id, change, this.serverTime())
      return this.serverView(this.entries.get(id)!.row)
    },
    deleteServerEntry: async (id: string): Promise<void> => {
      this.check()
      this.deleteEntry(id)
    },
  }

  private serverView(row: EntrySync): ServerEntryView {
    // The day endpoint does not send loggedAt and editedAt; extra fields would not matter here.
    return { ...structuredClone(row), foodId: null, manufacturerName: null }
  }

  private check(): void {
    if (this.offline) {
      throw new ApiError('unreachable', 'The server cannot be reached.')
    }
    if (this.versionMismatch) {
      throw new ApiError('reload', 'A new version of the app is available; reloading.', 409)
    }
  }

  private next(): number {
    return ++this.counter
  }

  /** The time a change made directly on the server (another device) gets: before the specs' device time. */
  private serverTime(): string {
    return new Date(Date.UTC(2026, 10, 1, 12, 0, 0) + this.counter * 1000).toISOString()
  }

  // ---- changes made by "another device" ---------------------------------------------------

  addManufacturer(uid: string, name: string, editedAt = this.serverTime()): void {
    this.manufacturers.set(uid, { row: { uid, name, isArchived: false, editedAt }, seq: this.next(), editedAt, arrivedAt: ++this.arrival })
  }

  addFood(food: Partial<FoodSync> & Pick<FoodSync, 'uid' | 'name'>, editedAt = this.serverTime()): void {
    const row: FoodSync = {
      manufacturerUid: null,
      isFavorite: false,
      basis: 'Per100g',
      kcal: 100,
      protein: 5,
      fat: 3,
      carbs: 10,
      standardPortionGrams: null,
      source: 'Manual',
      useCount: 0,
      lastUsedAt: null,
      isArchived: false,
      portions: [],
      barcode: null,
      ...food,
      editedAt,
    }
    this.foods.set(row.uid, { row, seq: this.next(), editedAt, arrivedAt: ++this.arrival })
  }

  /** Another device of the same user sets the favourite flag of a food with the given edit time. */
  setFavoriteElsewhere(uid: string, isFavorite: boolean, editedAt = this.serverTime()): void {
    const food = this.foods.get(uid)
    if (!food) {
      throw new Error(`No food ${uid}`)
    }
    food.row = { ...food.row, isFavorite }
    food.seq = this.next()
    this.favoriteStamps.set(uid, { editedAt, arrivedAt: ++this.arrival })
  }

  addEntry(entry: Partial<EntrySync> & Pick<EntrySync, 'id' | 'date'>, editedAt = this.serverTime()): void {
    const row: EntrySync = {
      kind: 'Quick',
      foodUid: null,
      foodName: 'Quick entry',
      note: null,
      grams: null,
      portionFraction: null,
      kcal: 300,
      protein: 0,
      fat: 0,
      carbs: 0,
      kcalPerPortion: null,
      proteinPerPortion: null,
      fatPerPortion: null,
      carbsPerPortion: null,
      kcalPer100g: null,
      proteinPer100g: null,
      fatPer100g: null,
      carbsPer100g: null,
      loggedAt: editedAt,
      ...entry,
      editedAt,
    }
    this.entries.set(row.id, { row, seq: this.next(), editedAt, arrivedAt: ++this.arrival })
  }

  /** Another device changes an entry with the given edit time. */
  editEntry(id: string, change: Partial<EntrySync>, editedAt: string): void {
    const tracked = this.entries.get(id)
    if (!tracked) {
      throw new Error(`No entry ${id}`)
    }
    tracked.row = { ...tracked.row, ...change, editedAt }
    tracked.editedAt = editedAt
    tracked.arrivedAt = ++this.arrival
    tracked.seq = this.next()
  }

  /** Another device deletes an entry. */
  deleteEntry(id: string, deletedAt = this.serverTime()): void {
    this.entries.delete(id)
    this.tombstones.set(id, { id, deletedAt, seq: this.next() })
  }

  /** Forgets everything after the given counter value, as if an older backup was restored. */
  restoreBackup(): void {
    this.counter = 0
    for (const map of [this.manufacturers, this.foods, this.entries] as Map<string, { seq: number }>[]) {
      for (const tracked of map.values()) {
        tracked.seq = this.next()
      }
    }
  }

  // ---- pull -------------------------------------------------------------------------------

  private pull(since: number, entriesFrom: string, limit: number): SyncPullView {
    const reset = since > this.counter
    const from = reset ? 0 : since
    const top = this.counter
    type Change = { seq: number; apply: (view: SyncPullView) => void }
    const changes: Change[] = []
    for (const m of this.manufacturers.values()) {
      changes.push({ seq: m.seq, apply: (v) => v.manufacturers.push(structuredClone(m.row)) })
    }
    for (const f of this.foods.values()) {
      changes.push({ seq: f.seq, apply: (v) => v.foods.push(structuredClone(f.row)) })
    }
    for (const e of this.entries.values()) {
      changes.push({
        seq: e.seq,
        apply: (v) => (e.row.date >= entriesFrom ? v.entries.push(structuredClone(e.row)) : v.entriesOutsideWindow.push(e.row.id)),
      })
    }
    for (const t of this.tombstones.values()) {
      changes.push({ seq: t.seq, apply: (v) => v.deletedEntries.push({ id: t.id, deletedAt: t.deletedAt }) })
    }
    const page = changes.filter((c) => c.seq > from && c.seq <= top).sort((a, b) => a.seq - b.seq)
    const taken = page.slice(0, limit)
    const view: SyncPullView = {
      cursor: taken.length > 0 ? taken[taken.length - 1].seq : top,
      hasMore: page.length > limit,
      reset,
      manufacturers: [],
      foods: [],
      entries: [],
      deletedEntries: [],
      entriesOutsideWindow: [],
    }
    for (const change of taken) {
      change.apply(view)
    }
    return view
  }

  // ---- push -------------------------------------------------------------------------------

  private push(ops: PushOp[]): SyncPushView {
    const results: PushResult[] = []
    for (const op of ops) {
      const stored = this.results.get(op.opId)
      if (stored) {
        results.push(stored)
        continue
      }
      const errors = this.rejectWhen?.(op) ?? null
      if (errors) {
        results.push({ opId: op.opId, status: 'Rejected', errors, mergedInto: null })
        continue
      }
      const arrivedAt = ++this.arrival
      const result = this.applyOp(op, arrivedAt)
      this.results.set(op.opId, result)
      results.push(result)
    }
    return { results }
  }

  private wins(stored: { editedAt: string; arrivedAt: number }, editedAt: string, arrivedAt: number): boolean {
    return stored.editedAt > editedAt || (stored.editedAt === editedAt && stored.arrivedAt > arrivedAt)
  }

  private applyOp(op: PushOp, arrivedAt: number): PushResult {
    const done = (status: PushResult['status'], mergedInto: string | null = null): PushResult =>
      ({ opId: op.opId, status, errors: null, mergedInto })
    switch (op.type) {
      case 'UpsertManufacturer': {
        const state = op.manufacturer!
        const uid = this.merged.get(state.uid) ?? state.uid
        const existing = this.manufacturers.get(uid)
        if (!existing) {
          const sameName = [...this.manufacturers.values()].find((m) => normalize(m.row.name) === normalize(state.name))
          if (sameName) {
            this.merged.set(state.uid, sameName.row.uid)
            return done('Merged', sameName.row.uid)
          }
        } else if (this.wins(existing, op.editedAt, arrivedAt)) {
          return done('Superseded', uid === state.uid ? null : uid)
        }
        this.manufacturers.set(uid, { row: { uid, name: state.name.trim(), isArchived: state.isArchived, editedAt: op.editedAt }, seq: this.next(), editedAt: op.editedAt, arrivedAt })
        return done('Applied', uid === state.uid ? null : uid)
      }
      case 'UpsertFood': {
        const state: FoodState = op.food!
        const existing = this.foods.get(state.uid)
        if (existing && this.wins(existing, op.editedAt, arrivedAt)) {
          return done('Superseded')
        }
        const manufacturerUid = state.manufacturerUid ? (this.merged.get(state.manufacturerUid) ?? state.manufacturerUid) : null
        const row: FoodSync = {
          ...state,
          manufacturerUid,
          // The favourite flag and the counters are the user's own: a food edit does not carry them.
          isFavorite: existing?.row.isFavorite ?? false,
          useCount: existing?.row.useCount ?? 0,
          lastUsedAt: existing?.row.lastUsedAt ?? null,
          editedAt: op.editedAt,
        }
        this.foods.set(state.uid, { row, seq: this.next(), editedAt: op.editedAt, arrivedAt })
        return done('Applied')
      }
      case 'SetFavorite': {
        const state = op.favorite!
        const food = this.foods.get(state.foodUid)
        if (!food) {
          return { opId: op.opId, status: 'Rejected', errors: { 'favorite.foodUid': ['The food does not exist.'] }, mergedInto: null }
        }
        const stamp = this.favoriteStamps.get(state.foodUid)
        if (stamp && this.wins(stamp, op.editedAt, arrivedAt)) {
          return done('Superseded')
        }
        // Only the user's flag changes; the food's own edit time stays, so catalogue changes are not affected.
        food.row = { ...food.row, isFavorite: state.isFavorite }
        food.seq = this.next()
        this.favoriteStamps.set(state.foodUid, { editedAt: op.editedAt, arrivedAt })
        return done('Applied')
      }
      case 'UpsertEntry': {
        const state: EntryState = op.entry!
        if (this.tombstones.has(state.id)) {
          return done('Deleted')
        }
        const existing = this.entries.get(state.id)
        if (existing && this.wins(existing, op.editedAt, arrivedAt)) {
          return done('Superseded')
        }
        if (state.kind === 'Food' && (!state.foodUid || !this.foods.has(state.foodUid))) {
          return { opId: op.opId, status: 'Rejected', errors: { 'entry.foodUid': ['The food does not exist.'] }, mergedInto: null }
        }
        const row = this.entryRow(state, op.editedAt, existing?.row.loggedAt ?? op.editedAt)
        this.entries.set(state.id, { row, seq: this.next(), editedAt: op.editedAt, arrivedAt })
        if (!existing && state.foodUid) {
          const food = this.foods.get(state.foodUid)!
          food.row = { ...food.row, useCount: food.row.useCount + 1, lastUsedAt: op.editedAt }
          food.seq = this.next()
        }
        return done('Applied')
      }
      case 'DeleteEntry': {
        const id = op.entryId!
        if (!this.tombstones.has(id)) {
          this.entries.delete(id)
          this.tombstones.set(id, { id, deletedAt: op.editedAt, seq: this.next() })
        }
        return done('Applied')
      }
    }
  }

  private entryRow(state: EntryState, editedAt: string, loggedAt: string): EntrySync {
    const base = {
      id: state.id,
      date: state.date,
      kind: state.kind,
      loggedAt,
      editedAt,
      kcalPer100g: state.kcalPer100g,
      proteinPer100g: state.proteinPer100g,
      fatPer100g: state.fatPer100g,
      carbsPer100g: state.carbsPer100g,
      kcalPerPortion: state.kcalPerPortion,
      proteinPerPortion: state.proteinPerPortion,
      fatPerPortion: state.fatPerPortion,
      carbsPerPortion: state.carbsPerPortion,
    }
    if (state.kind === 'Quick') {
      const quick = state.quick!
      const note = quick.note?.trim() ? quick.note.trim() : null
      return {
        ...base,
        foodUid: null,
        foodName: note ?? 'Quick entry',
        note,
        grams: null,
        portionFraction: null,
        kcal: quick.kcal ?? 0,
        protein: quick.protein ?? 0,
        fat: quick.fat ?? 0,
        carbs: quick.carbs ?? 0,
      }
    }
    const totals = state.grams != null
      ? (['kcal', 'protein', 'fat', 'carbs'] as const).map((k) => round1(((state[`${k}Per100g`] ?? 0) * state.grams!) / 100))
      : (['kcal', 'protein', 'fat', 'carbs'] as const).map((k) => round1((state[`${k}PerPortion`] ?? 0) * (state.portionFraction ?? 0)))
    return {
      ...base,
      foodUid: state.foodUid,
      foodName: state.foodName ?? '',
      note: null,
      grams: state.grams,
      portionFraction: state.portionFraction,
      kcal: totals[0],
      protein: totals[1],
      fat: totals[2],
      carbs: totals[3],
    }
  }
}
