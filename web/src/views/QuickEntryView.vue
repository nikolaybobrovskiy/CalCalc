<script setup lang="ts">
import { t } from '@/locale'
import { computed, nextTick, onMounted, ref, shallowRef } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import RejectedNotice from '@/components/RejectedNotice.vue'
import RetiredNotice from '@/components/RetiredNotice.vue'
import SaveStatus from '@/components/SaveStatus.vue'
import { ApiError } from '@/api/client'
import { appSync } from '@/data/appSync'
import { entryKey, localAccountId } from '@/data/db'
import { deleteEntry, getDay, updateEntry } from '@/data/repo'
import { formErrorsOf, rejectionOf } from '@/data/syncStatus'
import type { EntryView } from '@/api/types'
import { useRetireOnLeave } from '@/composables/useRetireOnLeave'
import { useSave } from '@/composables/useSave'
import { useToasts } from '@/composables/useToasts'
import { useUnsavedChanges } from '@/composables/useUnsavedChanges'
import { dateLabel, isValidDate, todayLocal } from '@/lib/date'
import { goBack } from '@/lib/navigation'
import { buildQuick, emptyQuickDraft, quickDraftFrom, QUICK_MAX_NOTE, type QuickDraft } from '@/lib/quickEntry'

const route = useRoute()
const router = useRouter()
const { show } = useToasts()

/** Set when an existing quick entry is edited; a new one is created otherwise. */
const entryId = typeof route.params.id === 'string' && route.params.id !== '' ? route.params.id : null
const editing = entryId !== null

const entry = shallowRef<EntryView | null>(null)
const loadError = ref<string | null>(null)
const draft = ref<QuickDraft>(emptyQuickDraft())
const initial = ref<QuickDraft>(emptyQuickDraft())
const date = ref(typeof route.query.date === 'string' && isValidDate(route.query.date) ? route.query.date : todayLocal())
const clientErrors = ref<Record<string, string[]>>({})
const deleting = ref(false)
const kcalInput = ref<HTMLInputElement | null>(null)

const saver = useSave()
const { retired } = useRetireOnLeave(() => saver)
/** True while the form must not save or change: a save runs, or this screen was left. */
const busy = computed(() => retired.value || saver.state.value === 'saving')
const ready = computed(() => !editing || entry.value !== null)
/** A change of this entry that the server did not accept: saving the entry again replaces it. */
const rejection = computed(() => (entryId !== null ? rejectionOf(appSync.state, entryKey(entryId)) : null))
const discardingRejected = ref(false)

const dirty = computed(() => !retired.value && ready.value && (
  JSON.stringify(draft.value) !== JSON.stringify(initial.value)
  || (entry.value !== null && date.value !== entry.value.date)
  || saver.state.value === 'uncertain' || saver.state.value === 'failed'))
useUnsavedChanges(dirty)

/** Errors arrive keyed `quick.kcal`; the form uses the bare field name. */
const errors = computed(() => {
  const result: Record<string, string[]> = {}
  const all = { ...formErrorsOf(rejection.value), ...saver.error.value?.fieldErrors }
  for (const [key, messages] of Object.entries(all)) {
    result[key.startsWith('quick.') ? key.slice('quick.'.length) : key] = messages
  }
  return { ...result, ...clientErrors.value }
})

function fieldErrors(key: string): string[] {
  return errors.value[key] ?? []
}

function readHistoryEntry(): EntryView | null {
  const state = window.history.state as { entry?: string; calcalcUserId?: string } | null
  const owner = localAccountId()
  if (!owner || state?.calcalcUserId !== owner || typeof state.entry !== 'string') {
    return null
  }
  try {
    const parsed = JSON.parse(state.entry) as EntryView
    return parsed.id === entryId && parsed.kind === 'Quick' ? parsed : null
  } catch {
    return null
  }
}

async function load(): Promise<void> {
  if (retired.value || !editing) {
    return
  }
  loadError.value = null
  try {
    let found = readHistoryEntry()
    if (!found) {
      // Opened directly (for example after a page refresh): find it in its day.
      const day = typeof route.query.date === 'string' && isValidDate(route.query.date) ? route.query.date : null
      if (day) {
        found = (await getDay(day)).entries.find((e) => e.id === entryId) ?? null
      }
    }
    if (retired.value) {
      return
    }
    if (!found || found.kind !== 'Quick') {
      loadError.value = 'This entry was not found.'
      return
    }
    entry.value = found
    date.value = found.date
    draft.value = quickDraftFrom(found)
    initial.value = quickDraftFrom(found)
    void nextTick(() => kcalInput.value?.focus())
  } catch (e) {
    loadError.value = e instanceof ApiError ? (e.kind === 'unreachable' ? 'Server unreachable.' : e.message) : String(e)
  }
}

async function save(): Promise<void> {
  // Nothing is sent while a save runs or after the screen was left.
  if (busy.value || !ready.value) {
    return
  }
  if (!isValidDate(date.value)) {
    clientErrors.value = { date: ['Pick a date.'] }
    return
  }
  const built = buildQuick(draft.value)
  clientErrors.value = built.errors
  if (Object.keys(built.errors).length > 0) {
    return
  }
  let saved: EntryView | null
  if (editing) {
    const body = { date: date.value, grams: null, portionFraction: null, quick: built.input }
    saved = await saver.run((signal) => updateEntry(entryId, body, signal))
  } else {
    saved = await saver.saveEntry({ date: date.value, foodId: null, newFood: null, grams: null, portionFraction: null, quick: built.input })
  }
  // A leave accepted while this answer was on its way has retired the screen: it says and does nothing.
  if (!saved || retired.value) {
    return
  }
  initial.value = { ...draft.value }
  show(editing ? 'Entry saved' : 'Saved')
  if (editing) {
    goBack(router)
  } else {
    void router.push(date.value === todayLocal() ? { name: 'today' } : { name: 'day', params: { date: date.value } })
  }
}

async function remove(): Promise<void> {
  const current = entry.value
  if (!current || retired.value) {
    return
  }
  deleting.value = true
  try {
    await deleteEntry(current.id)
    if (retired.value) {
      return
    }
    initial.value = { ...draft.value }
    date.value = current.date
    show(`Deleted ${current.foodName}`)
    goBack(router)
  } catch (e) {
    if (!retired.value) {
      show(e instanceof ApiError ? () => t('Not deleted: {error}', { error: t(e.message) }) : 'Not deleted')
    }
  } finally {
    deleting.value = false
  }
}

/** Drops the change the server did not accept; the entry goes back to the server's version. */
async function discardRejected(): Promise<void> {
  const change = rejection.value
  if (!change || retired.value || discardingRejected.value) {
    return
  }
  discardingRejected.value = true
  try {
    await appSync.discardRejected(change.opId)
    if (retired.value) {
      return
    }
    // The form shows the dropped change; leaving it is not losing input.
    initial.value = { ...draft.value }
    if (entry.value) {
      date.value = entry.value.date
    }
    show('Change discarded')
    goBack(router)
  } finally {
    discardingRejected.value = false
  }
}

onMounted(() => {
  if (editing) {
    void load()
  } else {
    void nextTick(() => kcalInput.value?.focus())
  }
})
</script>

<template>
  <main class="page">
    <header class="page-header">
      <button type="button" class="btn btn-icon" :aria-label="t('Back')" @click="goBack(router)">←</button>
      <h1>{{ t(editing ? 'Edit quick entry' : 'Quick entry') }}<template v-if="!editing"> · {{ dateLabel(date) }}</template></h1>
    </header>

    <RetiredNotice v-if="retired" />

    <p v-if="loadError" class="error-text">
      {{ t(loadError) }}
      <button type="button" class="btn btn-small" :disabled="retired" @click="load">{{ t('Retry') }}</button>
    </p>
    <p v-else-if="!ready" class="muted">{{ t('Loading…') }}</p>

    <RejectedNotice v-if="ready && rejection" :change="rejection" :busy="busy || discardingRejected" @discard="discardRejected" />
    <form v-if="ready" class="quick-form" novalidate @submit.prevent="save">
      <div class="field">
        <label for="quick-kcal">{{ t('Kcal') }}</label>
        <input
          id="quick-kcal"
          ref="kcalInput"
          v-model="draft.kcal"
          class="input"
          :class="{ invalid: fieldErrors('kcal').length > 0 }"
          type="text"
          inputmode="decimal"
          autocomplete="off"
          :disabled="busy"
          data-test="quick-kcal"
        />
        <span v-for="m in fieldErrors('kcal')" :key="m" class="field-error">{{ t(m) }}</span>
      </div>

      <div class="macros">
        <div class="field">
          <label for="quick-protein">{{ t('Protein, g') }}</label>
          <input id="quick-protein" v-model="draft.protein" class="input" :class="{ invalid: fieldErrors('protein').length > 0 }" type="text" inputmode="decimal" autocomplete="off" :disabled="busy" data-test="quick-protein" />
          <span v-for="m in fieldErrors('protein')" :key="m" class="field-error">{{ t(m) }}</span>
        </div>
        <div class="field">
          <label for="quick-fat">{{ t('Fat, g') }}</label>
          <input id="quick-fat" v-model="draft.fat" class="input" :class="{ invalid: fieldErrors('fat').length > 0 }" type="text" inputmode="decimal" autocomplete="off" :disabled="busy" data-test="quick-fat" />
          <span v-for="m in fieldErrors('fat')" :key="m" class="field-error">{{ t(m) }}</span>
        </div>
        <div class="field">
          <label for="quick-carbs">{{ t('Carbs, g') }}</label>
          <input id="quick-carbs" v-model="draft.carbs" class="input" :class="{ invalid: fieldErrors('carbs').length > 0 }" type="text" inputmode="decimal" autocomplete="off" :disabled="busy" data-test="quick-carbs" />
          <span v-for="m in fieldErrors('carbs')" :key="m" class="field-error">{{ t(m) }}</span>
        </div>
      </div>

      <div class="field">
        <label for="quick-note">{{ t('Note (optional)') }}</label>
        <input
          id="quick-note"
          v-model="draft.note"
          class="input"
          :class="{ invalid: fieldErrors('note').length > 0 }"
          type="text"
          :maxlength="QUICK_MAX_NOTE + 50"
          :placeholder="t('Lunch at work')"
          autocomplete="off"
          :disabled="busy"
          data-test="quick-note"
        />
        <span v-for="m in fieldErrors('note')" :key="m" class="field-error">{{ t(m) }}</span>
      </div>

      <div v-if="editing" class="field">
        <label for="quick-date">{{ t('Date') }}</label>
        <input id="quick-date" v-model="date" class="input" type="date" :disabled="busy" data-test="quick-date" />
        <span v-for="m in fieldErrors('date')" :key="m" class="field-error">{{ t(m) }}</span>
      </div>

      <SaveStatus :state="saver.state.value" :error="saver.error.value" @retry="save" />

      <button type="submit" class="btn btn-primary save" :disabled="busy" data-test="quick-save">{{ t('Save') }}</button>

      <div v-if="editing" class="row actions">
        <button type="button" class="btn btn-danger" :disabled="deleting || busy" data-test="quick-delete" @click="remove">{{ t('Delete entry') }}</button>
      </div>
    </form>
  </main>
</template>

<style scoped>
.quick-form {
  padding: var(--space-3) 0;
}

.macros {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: var(--space-3);
}

.save {
  width: 100%;
}

.actions {
  justify-content: flex-end;
  margin-top: var(--space-3);
}
</style>
