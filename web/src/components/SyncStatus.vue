<script lang="ts">
import type { SyncEngine } from '@/data/sync'

/** The part of the sync engine the status uses (the app passes its one engine). */
export type SyncControl = Pick<SyncEngine, 'state' | 'syncNow' | 'discardRejected'>
</script>

<script setup lang="ts">
import { localeTag, t } from '@/locale'
import { computed, ref } from 'vue'
import { useRouter, type RouteLocationRaw } from 'vue-router'
import { rejectedMessage, type RejectedChange } from '@/data/sync'
import { fixRoute, syncStatus } from '@/data/syncStatus'
import { goBack } from '@/lib/navigation'

const props = defineProps<{ engine: SyncControl }>()

const router = useRouter()
const open = ref(false)
const discarding = ref<string | null>(null)

const status = computed(() => syncStatus(props.engine.state))

const lastSynced = computed(() => {
  const at = props.engine.state.lastSyncedAt
  return at ? new Date(at).toLocaleString(localeTag.value, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : null
})

function tap(): void {
  const action = status.value.tap
  if (action === 'sync' && !open.value) {
    void props.engine.syncNow()
    return
  }
  if (action === 'both' && !open.value) {
    void props.engine.syncNow()
    open.value = true
    return
  }
  open.value = !open.value
}

function fixOf(change: RejectedChange): RouteLocationRaw | null {
  return fixRoute(change)
}

async function fix(change: RejectedChange): Promise<void> {
  const to = fixRoute(change)
  if (!to) return
  open.value = false
  await router.push(to)
}

async function discard(change: RejectedChange): Promise<void> {
  discarding.value = change.opId
  try {
    await props.engine.discardRejected(change.opId)
  } finally {
    discarding.value = null
  }
  // The item's editor still shows the refused values: leave it, as its own Discard does.
  const to = fixRoute(change)
  if (to && router.resolve(to).path === router.currentRoute.value.path) {
    open.value = false
    goBack(router)
  }
}
</script>

<template>
  <div class="sync">
    <button
      type="button"
      class="status"
      :class="status.kind"
      :aria-expanded="open"
      :title="t(status.tap === 'details' ? 'Sync details' : 'Tap to sync now')"
      data-test="sync-status"
      @click="tap"
    >
      <span class="dot" aria-hidden="true" /><span>{{ t(status.label) }}</span>
    </button>

    <div v-if="open" class="panel" role="dialog" :aria-label="t('Sync')" data-test="sync-panel">
      <p class="line">{{ t(status.label) }}</p>
      <p class="muted line">{{ lastSynced ? t('Last synced {time}', { time: lastSynced }) : t('Not synced yet') }}</p>
      <p v-if="engine.state.lastError" class="error-text line" data-test="sync-last-error">{{ t('Last error:') }} {{ t(engine.state.lastError) }}</p>
      <p v-if="!engine.state.online" class="muted line">{{ t('Changes are saved on this device and sent when the connection is back.') }}</p>

      <ul v-if="engine.state.rejected.length > 0" class="rejected-list">
        <li v-for="change in engine.state.rejected" :key="change.opId" class="rejected-row" data-test="rejected-change">
          <span data-test="rejected-text">{{ rejectedMessage(change, t) }}</span>
          <span class="row actions">
            <button v-if="fixOf(change)" type="button" class="btn btn-small" data-test="rejected-fix" @click="fix(change)">{{ t('Fix') }}</button>
            <button
              type="button"
              class="btn btn-small btn-danger"
              :disabled="discarding === change.opId"
              data-test="rejected-discard"
              @click="discard(change)"
            > {{ t('Discard') }} </button>
          </span>
        </li>
      </ul>

      <div class="row actions">
        <button
          type="button"
          class="btn btn-small btn-primary"
          :disabled="engine.state.running || !engine.state.online"
          data-test="sync-now"
          @click="engine.syncNow()"
        >
          {{ t('Sync now') }}
        </button>
        <button type="button" class="btn btn-small" @click="open = false">{{ t('Close') }}</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.sync {
  position: relative;
}

.status {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  min-height: 32px;
  padding: 0 var(--space-2);
  border: 1px solid var(--color-border);
  border-radius: 999px;
  background: var(--color-bg);
  color: var(--color-muted);
  font: inherit;
  font-size: var(--font-small);
  cursor: pointer;
}

.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--color-accent);
}

.offline .dot {
  background: var(--color-muted);
}

.pending .dot,
.syncing .dot {
  background: var(--color-warning);
}

.status.error,
.status.rejected {
  color: var(--color-danger);
}

.status.error .dot,
.status.rejected .dot {
  background: var(--color-danger);
}

.panel {
  position: absolute;
  right: 0;
  top: calc(100% + var(--space-1));
  z-index: 20;
  width: min(92vw, 360px);
  padding: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius);
  background: var(--color-bg);
  box-shadow: 0 4px 16px rgb(0 0 0 / 15%);
}

.line {
  margin: 0 0 var(--space-2);
}

.rejected-list {
  list-style: none;
  margin: 0 0 var(--space-2);
  padding: 0;
  color: inherit;
}

.rejected-row {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-2) 0;
  border-top: 1px solid var(--color-border);
}

.actions {
  gap: var(--space-2);
  justify-content: flex-end;
}
</style>
