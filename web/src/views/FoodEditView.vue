<script setup lang="ts">
import { t } from '@/locale'
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import FoodForm from '@/components/FoodForm.vue'
import RejectedNotice from '@/components/RejectedNotice.vue'
import RetiredNotice from '@/components/RetiredNotice.vue'
import SaveStatus from '@/components/SaveStatus.vue'
import { ApiError, getHealth } from '@/api/client'
import { appSync } from '@/data/appSync'
import { favoriteKey, foodKey } from '@/data/db'
import { archiveFood, getFood, updateFood } from '@/data/repo'
import { formErrorsOf, rejectionOf } from '@/data/syncStatus'
import type { FoodView, ManufacturerView } from '@/api/types'
import { useRetireOnLeave } from '@/composables/useRetireOnLeave'
import { useSave } from '@/composables/useSave'
import { useToasts } from '@/composables/useToasts'
import { useUnsavedChanges } from '@/composables/useUnsavedChanges'
import { draftFromFood, draftToInput, type FoodDraft } from '@/lib/foodDraft'
import { goBack } from '@/lib/navigation'

const route = useRoute()
const router = useRouter()
const { show } = useToasts()

const id = computed(() => String(route.params.id))
const food = shallowRef<FoodView | null>(null)
const draft = ref<FoodDraft | null>(null)
const original = ref('')
const loadError = shallowRef<ApiError | null>(null)
const clientErrors = ref<Record<string, string[]>>({})
const archiving = ref(false)

const saver = useSave()

// Once a leave of this screen is accepted, the screen is finished (see useRetireOnLeave): a save or
// delete that answers later must not toast or navigate, and nothing is sent from it again.
const { retired } = useRetireOnLeave(() => saver)
/** True while the form must not save or change: a save runs, or this screen was left. */
const busy = computed(() => retired.value || saver.state.value === 'saving')

/** The form's manufacturer picker is creating one or holds text that is not a chosen manufacturer. */
const formBlocked = ref(false)
/**
 * The form's state for the unsaved-changes check. The manufacturer counts by id only: renaming
 * it (design item 76) is its own write and leaves the food unchanged.
 */
function fingerprint(value: FoodDraft | null): string {
  return JSON.stringify(value && { ...value, manufacturer: value.manufacturer?.id ?? null })
}
const dirty = computed(() => !retired.value && draft.value !== null && (formBlocked.value || fingerprint(draft.value) !== original.value))
useUnsavedChanges(dirty)

/** A change of this food that the server did not accept: saving the food again replaces it. */
const rejection = computed(() => rejectionOf(appSync.state, foodKey(id.value)) ?? rejectionOf(appSync.state, favoriteKey(id.value)))
const discardingRejected = ref(false)

const errors = computed(() => ({ ...formErrorsOf(rejection.value), ...saver.error.value?.fieldErrors, ...clientErrors.value }))

/**
 * The food's current manufacturer, from its id and name. It may be archived: the server
 * accepts an archived manufacturer that the food already has, so saving keeps it.
 */
function manufacturerOf(food: FoodView): ManufacturerView | null {
  return food.manufacturerId != null && food.manufacturerName != null
    ? { id: food.manufacturerId, name: food.manufacturerName }
    : null
}

async function load(): Promise<void> {
  // A screen that was left loads nothing more.
  if (retired.value) {
    return
  }
  loadError.value = null
  try {
    const loaded = await getFood(id.value)
    food.value = loaded
    draft.value = draftFromFood(loaded, manufacturerOf(loaded))
    original.value = fingerprint(draft.value)
  } catch (e) {
    loadError.value = e instanceof ApiError ? e : new ApiError('server', String(e))
  }
}

async function save(): Promise<void> {
  // The same gate as the form's Save button, so Retry cannot bypass it. Nothing is sent while a
  // save runs or after the screen was left.
  if (!draft.value || formBlocked.value || busy.value) {
    return
  }
  const { input, errors: found } = draftToInput(draft.value)
  clientErrors.value = found
  if (Object.keys(found).length > 0) {
    return
  }
  const updated = await saver.run((signal) => updateFood(id.value, input, signal))
  // A leave accepted while this answer was on its way has retired the screen: it says and does nothing.
  if (updated && !retired.value) {
    food.value = updated
    original.value = fingerprint(draft.value)
    show('Food saved. Logged entries keep their values.')
    goBack(router)
  }
}

async function archive(): Promise<void> {
  // Nothing is sent after the screen was left.
  if (!food.value || retired.value || !window.confirm(t('Delete "{name}"? It disappears from search; logged entries stay.', { name: food.value.name }))) {
    return
  }
  archiving.value = true
  try {
    await archiveFood(id.value)
    if (retired.value) {
      return
    }
    original.value = fingerprint(draft.value)
    show('Food deleted')
    goBack(router)
  } catch (e) {
    if (!retired.value) {
      show(e instanceof ApiError ? () => t('Not deleted: {error}', { error: t(e.message) }) : 'Not deleted')
    }
  } finally {
    archiving.value = false
  }
}

/** Drops the change the server did not accept; the food goes back to the server's version. */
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
    original.value = fingerprint(draft.value)
    formBlocked.value = false
    show('Change discarded')
    goBack(router)
  } finally {
    discardingRejected.value = false
  }
}

onMounted(load)

/** Whether the server has Hermes settings; the form's photo button shows only then. */
const recognitionEnabled = ref(false)
const healthController = new AbortController()
onMounted(async () => {
  try {
    recognitionEnabled.value = (await getHealth(healthController.signal)).recognitionEnabled === true
  } catch {
    // Offline or no answer: label photos need the server, so the button stays hidden.
  }
})
onBeforeUnmount(() => healthController.abort())
</script>

<template>
  <main class="page">
    <header class="page-header">
      <button type="button" class="btn btn-icon" :aria-label="t('Back')" @click="goBack(router)">←</button>
      <h1>{{ t('Edit food') }}</h1>
    </header>

    <RetiredNotice v-if="retired" />

    <p v-if="loadError" class="error-text">
      {{ t(loadError.kind === 'unreachable' ? 'Server unreachable.' : loadError.message) }}
      <button type="button" class="btn btn-small" :disabled="retired" @click="load">{{ t('Retry') }}</button>
    </p>
    <p v-else-if="!draft" class="muted">{{ t('Loading…') }}</p>

    <template v-if="draft && food">
      <RejectedNotice v-if="rejection" :change="rejection" :busy="busy || discardingRejected" @discard="discardRejected" />
      <p v-if="food.isArchived" class="muted">{{ t('This food is deleted and hidden from search.') }}</p>
      <FoodForm
        v-model="draft"
        mode="edit"
        :errors="errors"
        :busy="busy"
        :lock-food="retired"
        :recognition-enabled="recognitionEnabled"
        @blocked="formBlocked = $event"
        @save="save"
      >
        <SaveStatus :state="saver.state.value" :error="saver.error.value" @retry="save" />
      </FoodForm>
      <button v-if="!food.isArchived" type="button" class="btn btn-danger archive" :disabled="archiving || busy" data-test="food-archive" @click="archive"> {{ t('Delete food') }} </button>
    </template>
  </main>
</template>

<style scoped>
.archive {
  width: 100%;
  margin-top: var(--space-3);
}
</style>
