<script setup lang="ts">
import { computed, onMounted, ref, shallowRef } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import FoodForm from '@/components/FoodForm.vue'
import SaveStatus from '@/components/SaveStatus.vue'
import { ApiError, archiveFood, getFood, updateFood } from '@/api/client'
import type { FoodView, ManufacturerView } from '@/api/types'
import { useSave } from '@/composables/useSave'
import { useToasts } from '@/composables/useToasts'
import { useUnsavedChanges } from '@/composables/useUnsavedChanges'
import { draftFromFood, draftToInput, type FoodDraft } from '@/lib/foodDraft'
import { goBack } from '@/lib/navigation'

const route = useRoute()
const router = useRouter()
const { show } = useToasts()

const id = computed(() => Number(route.params.id))
const food = shallowRef<FoodView | null>(null)
const draft = ref<FoodDraft | null>(null)
const original = ref('')
const loadError = shallowRef<ApiError | null>(null)
const clientErrors = ref<Record<string, string[]>>({})
const archiving = ref(false)

const saver = useSave()
/** The form's manufacturer picker is creating one or holds text that is not a chosen manufacturer. */
const formBlocked = ref(false)
const dirty = computed(() => draft.value !== null && (formBlocked.value || JSON.stringify(draft.value) !== original.value))
useUnsavedChanges(dirty)

const errors = computed(() => ({ ...saver.error.value?.fieldErrors, ...clientErrors.value }))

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
  loadError.value = null
  try {
    const loaded = await getFood(id.value)
    food.value = loaded
    draft.value = draftFromFood(loaded, manufacturerOf(loaded))
    original.value = JSON.stringify(draft.value)
  } catch (e) {
    loadError.value = e instanceof ApiError ? e : new ApiError('server', String(e))
  }
}

async function save(): Promise<void> {
  // The same gate as the form's Save button, so Retry cannot bypass it.
  if (!draft.value || formBlocked.value || saver.state.value === 'saving') {
    return
  }
  const { input, errors: found } = draftToInput(draft.value)
  clientErrors.value = found
  if (Object.keys(found).length > 0) {
    return
  }
  const updated = await saver.run((signal) => updateFood(id.value, input, signal))
  if (updated) {
    food.value = updated
    original.value = JSON.stringify(draft.value)
    show('Food saved. Logged entries keep their values.')
    goBack(router)
  }
}

async function archive(): Promise<void> {
  if (!food.value || !window.confirm(`Delete "${food.value.name}"? It disappears from search; logged entries stay.`)) {
    return
  }
  archiving.value = true
  try {
    await archiveFood(id.value)
    original.value = JSON.stringify(draft.value)
    show('Food deleted')
    goBack(router)
  } catch (e) {
    show(e instanceof ApiError ? `Not deleted: ${e.message}` : 'Not deleted')
  } finally {
    archiving.value = false
  }
}

onMounted(load)
</script>

<template>
  <main class="page">
    <header class="page-header">
      <button type="button" class="btn btn-icon" aria-label="Back" @click="goBack(router)">←</button>
      <h1>Edit food</h1>
    </header>

    <p v-if="loadError" class="error-text">
      {{ loadError.kind === 'unreachable' ? 'Server unreachable.' : loadError.message }}
      <button type="button" class="btn btn-small" @click="load">Retry</button>
    </p>
    <p v-else-if="!draft" class="muted">Loading…</p>

    <template v-if="draft && food">
      <p v-if="food.isArchived" class="muted">This food is deleted and hidden from search.</p>
      <FoodForm
        v-model="draft"
        mode="edit"
        :errors="errors"
        :busy="saver.state.value === 'saving'"
        @blocked="formBlocked = $event"
        @save="save"
      >
        <SaveStatus :state="saver.state.value" :error="saver.error.value" @retry="save" />
      </FoodForm>
      <button v-if="!food.isArchived" type="button" class="btn btn-danger archive" :disabled="archiving" data-test="food-archive" @click="archive">
        Delete food
      </button>
    </template>
  </main>
</template>

<style scoped>
.archive {
  width: 100%;
  margin-top: var(--space-3);
}
</style>
