// The sync status in the header (design: Offline sync, UI states): the state it shows, a tap that
// syncs now or opens the details, the last error, and the fix-or-discard list of changes the
// server did not accept.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { reactive } from 'vue'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import type { RejectedChange, SyncState } from '@/data/sync'
import SyncStatus, { type SyncControl } from './SyncStatus.vue'

const FOOD = 'aaaaaaaa-0000-4000-8000-000000000001'

function rejectedFood(): RejectedChange {
  return {
    opId: 'op-1', itemKey: `food:${FOOD}`, name: 'Kefir 2.5%', type: 'UpsertFood', date: null, kind: null,
    errors: { 'food.manufacturerUid': ['The manufacturer is archived.'] },
  }
}

function rejectedEntry(): RejectedChange {
  return {
    opId: 'op-2', itemKey: 'entry:e-1', name: 'Kefir 2.5%', type: 'UpsertEntry', date: '2026-11-02', kind: 'Food',
    errors: { 'entry.foodUid': ['The food is archived.'] },
  }
}

let wrapper: VueWrapper | null = null
let router: Router

async function mountStatus(change: Partial<SyncState> = {}) {
  const state = reactive<SyncState>({
    online: true, running: false, pending: 0, rejected: [], marks: {}, lastError: null, lastSyncedAt: '2026-11-03T09:30:00.000Z', ...change,
  })
  const engine: SyncControl = {
    state,
    syncNow: vi.fn(async () => undefined),
    discardRejected: vi.fn(async (opId: string) => {
      state.rejected = state.rejected.filter((r) => r.opId !== opId)
    }),
  }
  const Stub = { template: '<p />' }
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'today', component: Stub },
      { path: '/food/:id', name: 'food', component: Stub },
      { path: '/entry/:id', name: 'entry', component: Stub },
      { path: '/quick/:id?', name: 'quick', component: Stub },
    ],
  })
  await router.push('/')
  await router.isReady()
  wrapper = mount(SyncStatus, { props: { engine }, global: { plugins: [router] }, attachTo: document.body })
  return { state, engine, wrapper }
}

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
})

describe('SyncStatus', () => {
  it('shows synced, offline, pending and syncing as the engine state changes', async () => {
    const { state, wrapper: w } = await mountStatus()
    const status = () => w.find('[data-test="sync-status"]')
    expect(status().text()).toBe('Synced')
    expect(status().classes()).toContain('synced')

    state.online = false
    state.pending = 2
    await flushPromises()
    expect(status().text()).toBe('Offline · 2 changes pending')
    expect(status().classes()).toContain('offline')

    state.online = true
    await flushPromises()
    expect(status().text()).toBe('2 changes pending')

    state.running = true
    await flushPromises()
    expect(status().text()).toBe('Syncing…')

    state.running = false
    state.pending = 0
    await flushPromises()
    expect(status().text()).toBe('Synced')
  })

  it('syncs now when the pending status is tapped', async () => {
    const { engine, wrapper: w } = await mountStatus({ pending: 3 })

    await w.find('[data-test="sync-status"]').trigger('click')

    expect(engine.syncNow).toHaveBeenCalledTimes(1)
    expect(w.find('[data-test="sync-panel"]').exists()).toBe(false)
  })

  it('shows the last error when the error status is tapped, with Sync now', async () => {
    const { engine, wrapper: w } = await mountStatus({ lastError: 'The server cannot be reached.' })
    expect(w.find('[data-test="sync-status"]').text()).toBe('Sync error')

    await w.find('[data-test="sync-status"]').trigger('click')

    expect(engine.syncNow).not.toHaveBeenCalled()
    const panel = w.find('[data-test="sync-panel"]')
    expect(panel.find('[data-test="sync-last-error"]').text()).toBe('Last error: The server cannot be reached.')
    await panel.find('[data-test="sync-now"]').trigger('click')
    expect(engine.syncNow).toHaveBeenCalledTimes(1)
  })

  it('syncs now and shows the details when changes wait after a failed sync', async () => {
    const { engine, wrapper: w } = await mountStatus({ pending: 2, lastError: 'The server cannot be reached.' })
    expect(w.find('[data-test="sync-status"]').text()).toBe('2 changes pending · sync error')

    await w.find('[data-test="sync-status"]').trigger('click')

    expect(engine.syncNow).toHaveBeenCalledTimes(1)
    expect(w.find('[data-test="sync-last-error"]').text()).toBe('Last error: The server cannot be reached.')
  })

  it('does not offer Sync now while offline', async () => {
    const { wrapper: w } = await mountStatus({ online: false, pending: 1 })

    await w.find('[data-test="sync-status"]').trigger('click')

    expect(w.find('[data-test="sync-now"]').attributes('disabled')).toBeDefined()
  })

  it('lists the changes the server did not accept, with what was wrong', async () => {
    const { wrapper: w } = await mountStatus({ rejected: [rejectedFood(), rejectedEntry()] })
    expect(w.find('[data-test="sync-status"]').text()).toBe('2 changes not accepted')

    await w.find('[data-test="sync-status"]').trigger('click')

    const rows = w.findAll('[data-test="rejected-change"]')
    expect(rows.map((r) => r.find('[data-test="rejected-text"]').text())).toEqual([
      'Your change to Kefir 2.5% was not accepted: The manufacturer is archived.',
      'Your change to Kefir 2.5% was not accepted: The food is archived.',
    ])
  })

  it('opens the editor of the item from Fix and closes the details', async () => {
    const { wrapper: w } = await mountStatus({ rejected: [rejectedFood(), rejectedEntry()] })
    await w.find('[data-test="sync-status"]').trigger('click')

    await w.findAll('[data-test="rejected-fix"]')[1].trigger('click')
    await flushPromises()

    expect(router.currentRoute.value.fullPath).toBe('/entry/e-1?date=2026-11-02')
    expect(w.find('[data-test="sync-panel"]').exists()).toBe(false)
  })

  it('discards a change from the list', async () => {
    const { engine, wrapper: w } = await mountStatus({ rejected: [rejectedFood(), rejectedEntry()] })
    await w.find('[data-test="sync-status"]').trigger('click')

    await w.findAll('[data-test="rejected-discard"]')[0].trigger('click')
    await flushPromises()

    expect(engine.discardRejected).toHaveBeenCalledWith('op-1')
    expect(w.findAll('[data-test="rejected-change"]')).toHaveLength(1)
  })

  it('leaves the editor of the item when its change is discarded from the details', async () => {
    const { engine, wrapper: w } = await mountStatus({ rejected: [rejectedFood(), rejectedEntry()] })
    await router.push('/entry/e-1?date=2026-11-02')
    await w.find('[data-test="sync-status"]').trigger('click')

    await w.findAll('[data-test="rejected-discard"]')[1].trigger('click')
    await flushPromises()

    expect(engine.discardRejected).toHaveBeenCalledWith('op-2')
    expect(router.currentRoute.value.name).toBe('today')
  })

  it('stays on another screen when a change is discarded from the details', async () => {
    const { wrapper: w } = await mountStatus({ rejected: [rejectedFood(), rejectedEntry()] })
    await router.push(`/food/${FOOD}`)
    await w.find('[data-test="sync-status"]').trigger('click')

    await w.findAll('[data-test="rejected-discard"]')[1].trigger('click')
    await flushPromises()

    expect(router.currentRoute.value.path).toBe(`/food/${FOOD}`)
  })

  it('offers only Discard for a change that has no editor', async () => {
    const maker: RejectedChange = { ...rejectedFood(), opId: 'op-3', itemKey: 'manufacturer:m-1', name: 'Grow Food', type: 'UpsertManufacturer', errors: { 'manufacturer.name': ['Taken.'] } }
    const { wrapper: w } = await mountStatus({ rejected: [maker] })
    await w.find('[data-test="sync-status"]').trigger('click')

    expect(w.find('[data-test="rejected-fix"]').exists()).toBe(false)
    expect(w.find('[data-test="rejected-discard"]').exists()).toBe(true)
  })
})
