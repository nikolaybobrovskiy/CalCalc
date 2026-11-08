<script setup lang="ts">
import { t } from '@/locale'
import { onBeforeUnmount, ref, watch } from 'vue'
import { createManufacturer, searchManufacturers } from '@/data/repo'
import type { ManufacturerView } from '@/api/types'

const model = defineModel<ManufacturerView | null>({ required: true })
/** `initialText`: a name to start with when no manufacturer is chosen (from a label); its list opens with "Create '<name>'". */
const props = defineProps<{ error?: string[]; initialText?: string }>()
const emit = defineEmits<{ busy: [busy: boolean]; unresolved: [unresolved: boolean] }>()

const text = ref(model.value?.name ?? props.initialText?.trim() ?? '')
const matches = ref<ManufacturerView[]>([])
// A name from a label shows its options at once, so creating it is one tap.
const open = ref(!model.value && !!props.initialText?.trim())
const creating = ref(false)
const createFailed = ref(false)

let timer: ReturnType<typeof setTimeout> | null = null
let controller: AbortController | null = null
let sequence = 0

function normalize(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase().replaceAll('ё', 'е')
}

watch(model, (value) => {
  if (value && value.name !== text.value) {
    text.value = value.name
  }
  // A renamed manufacturer (design item 76) keeps its id: its suggestion shows the new name.
  if (value && matches.value.some((m) => m.id === value.id && m.name !== value.name)) {
    matches.value = matches.value.map((m) => (m.id === value.id ? value : m))
  }
})

// Text that is not a chosen manufacturer must not be saved as "no manufacturer" by accident.
watch([text, model], () => emit('unresolved', text.value.trim() !== '' && !model.value), { immediate: true })

function onInput(event: Event): void {
  text.value = (event.target as HTMLInputElement).value
  createFailed.value = false
  if (model.value && model.value.name !== text.value) {
    model.value = null
  }
  open.value = true
  scheduleSearch()
}

function scheduleSearch(): void {
  if (timer !== null) {
    clearTimeout(timer)
  }
  timer = setTimeout(() => void search(), 150)
}

async function search(): Promise<void> {
  controller?.abort()
  const current = new AbortController()
  controller = current
  const mine = ++sequence
  const q = text.value.trim()
  if (!q) {
    matches.value = []
    return
  }
  try {
    const result = await searchManufacturers(q, current.signal)
    if (mine === sequence) {
      matches.value = result
    }
  } catch {
    if (mine === sequence) {
      matches.value = []
    }
  }
}

/** Offer "Create" when no match has exactly the typed name. */
function showCreate(): boolean {
  const q = normalize(text.value)
  return q.length > 0 && !model.value && !matches.value.some((m) => normalize(m.name) === q)
}

function pick(manufacturer: ManufacturerView): void {
  model.value = manufacturer
  text.value = manufacturer.name
  open.value = false
}

async function create(): Promise<void> {
  const name = text.value.trim()
  if (!name || creating.value) {
    return
  }
  creating.value = true
  createFailed.value = false
  emit('busy', true)
  try {
    // Idempotent on the server, so a retry after a failure cannot create a duplicate.
    pick(await createManufacturer(name))
  } catch {
    createFailed.value = true
  } finally {
    creating.value = false
    emit('busy', false)
  }
}

function clear(): void {
  model.value = null
  text.value = ''
  matches.value = []
  createFailed.value = false
}

function onBlur(): void {
  // Let a click on a list item land first.
  setTimeout(() => {
    open.value = false
  }, 200)
}

// Text given at the start (a manufacturer that could not be matched) gets its list ready.
if (text.value && !model.value) {
  scheduleSearch()
}

onBeforeUnmount(() => {
  if (timer !== null) {
    clearTimeout(timer)
  }
  controller?.abort()
})
</script>

<template>
  <div class="picker">
    <div class="row-input">
      <input
        id="manufacturer"
        class="input"
        :class="{ invalid: (props.error?.length ?? 0) > 0 }"
        type="text"
        autocomplete="off"
        :placeholder="t('None')"
        :value="text"
        :disabled="creating"
        data-test="manufacturer-input"
        @input="onInput"
        @focus="open = true"
        @blur="onBlur"
      />
      <span v-if="creating" class="spinner" :aria-label="t('Creating manufacturer')" />
      <button v-else-if="text" type="button" class="btn btn-icon" :aria-label="t('Clear manufacturer')" @click="clear">✕</button>
    </div>
    <div v-if="createFailed" class="row failed">
      <span class="error-text">{{ t('Could not create the manufacturer.') }}</span>
      <button type="button" class="btn btn-small" @click="create">{{ t('Retry') }}</button>
    </div>
    <ul v-if="open && !creating && (matches.length > 0 || showCreate())" class="options">
      <li v-for="m in matches" :key="m.id">
        <button type="button" class="option" @mousedown.prevent @click="pick(m)">{{ m.name }}</button>
      </li>
      <li v-if="showCreate() && !createFailed">
        <button type="button" class="option create" data-test="manufacturer-create" @mousedown.prevent @click="create">
          {{ t("Create '{name}'", { name: text.trim() }) }}
        </button>
      </li>
    </ul>
    <span v-for="message in props.error ?? []" :key="message" class="field-error">{{ t(message) }}</span>
  </div>
</template>

<style scoped>
.picker {
  position: relative;
}

.row-input {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.failed {
  margin-top: var(--space-1);
}

.options {
  list-style: none;
  margin: var(--space-1) 0 0;
  padding: 0;
  border: 1px solid var(--color-border);
  border-radius: var(--radius);
  background: var(--color-bg);
}

.option {
  width: 100%;
  min-height: var(--touch);
  padding: 0 var(--space-3);
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.option.create {
  color: var(--color-accent);
  font-weight: 600;
}
</style>
