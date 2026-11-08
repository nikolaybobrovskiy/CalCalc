<script setup lang="ts">
import { t } from '@/locale'
import { computed, nextTick, ref, watch } from 'vue'
import { ApiError } from '@/api/client'
import type { ManufacturerView } from '@/api/types'
import { appSync } from '@/data/appSync'
import { dataVersion } from '@/data/changes'
import { manufacturerKey } from '@/data/db'
import { getManufacturer, renameManufacturer } from '@/data/repo'
import { rejectedMessage } from '@/data/sync'
import { rejectionOf } from '@/data/syncStatus'

// The pencil next to the food form's manufacturer picker (design item 76): renames the chosen
// manufacturer as its own write, separate from the food's Save.
const props = defineProps<{ manufacturer: ManufacturerView; disabled?: boolean }>()
const emit = defineEmits<{ renamed: [manufacturer: ManufacturerView] }>()

const editing = ref(false)
const name = ref('')
const error = ref('')
const saving = ref(false)
const discarding = ref(false)
const input = ref<HTMLInputElement | null>(null)

/** A rename of this manufacturer the server did not accept; a new rename replaces it. */
const rejection = computed(() => rejectionOf(appSync.state, manufacturerKey(props.manufacturer.id)))
const pending = computed(() => appSync.state.marks[manufacturerKey(props.manufacturer.id)] === 'pending')

// The form follows the device's copy: a discard (here or in the sync status list) or a rename
// overwritten by sync changes the stored name, and the form shows it.
let reading = 0
watch(dataVersion, async () => {
  const mine = ++reading
  const stored = await getManufacturer(props.manufacturer.id)
  if (mine === reading && stored && stored.name !== props.manufacturer.name) {
    emit('renamed', stored)
  }
})

async function start(): Promise<void> {
  name.value = props.manufacturer.name
  error.value = ''
  editing.value = true
  await nextTick()
  input.value?.focus()
  input.value?.select()
}

function cancel(): void {
  editing.value = false
  error.value = ''
}

async function save(): Promise<void> {
  if (saving.value) {
    return
  }
  saving.value = true
  error.value = ''
  try {
    const renamed = await renameManufacturer(props.manufacturer.id, name.value)
    editing.value = false
    emit('renamed', renamed)
  } catch (e) {
    error.value = e instanceof ApiError ? (e.fieldErrors?.name?.[0] ?? e.message) : 'Could not rename the manufacturer.'
  } finally {
    saving.value = false
  }
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter') {
    // Enter must not submit the food form.
    event.preventDefault()
    void save()
  } else if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    cancel()
  }
}

async function discard(): Promise<void> {
  const change = rejection.value
  if (!change || discarding.value) {
    return
  }
  discarding.value = true
  try {
    await appSync.discardRejected(change.opId)
  } finally {
    discarding.value = false
  }
}
</script>

<template>
  <button
    v-if="!editing"
    type="button"
    class="btn btn-icon"
    :aria-label="t('Edit manufacturer name')"
    :title="t('Edit manufacturer name')"
    :disabled="disabled"
    data-test="manufacturer-rename"
    @click="start"
  >
    ✎
  </button>
  <div v-if="editing" class="rename" role="group" :aria-label="t('Edit manufacturer name')" data-test="manufacturer-rename-editor">
    <label class="muted small" for="manufacturer-rename-name">{{ t('New name. It applies to all foods of this manufacturer.') }}</label>
    <div class="row">
      <input
        id="manufacturer-rename-name"
        ref="input"
        v-model="name"
        class="input"
        :class="{ invalid: error !== '' }"
        type="text"
        maxlength="200"
        autocomplete="off"
        :disabled="saving"
        data-test="manufacturer-rename-input"
        @keydown="onKeydown"
      />
      <button type="button" class="btn btn-small btn-primary" :disabled="saving" data-test="manufacturer-rename-save" @click="save">{{ t('Save') }}</button>
      <button type="button" class="btn btn-small" :disabled="saving" data-test="manufacturer-rename-cancel" @click="cancel">{{ t('Cancel') }}</button>
    </div>
    <span v-if="error" class="field-error" data-test="manufacturer-rename-error">{{ t(error) }}</span>
  </div>
  <div v-if="rejection" class="rejected" role="alert" data-test="manufacturer-rename-rejected">
    <span class="error-text">{{ rejectedMessage(rejection, t) }}</span>
    <span class="muted small">{{ t('Rename it again to fix it, or discard the change.') }}</span>
    <button type="button" class="btn btn-small btn-danger" :disabled="discarding" data-test="manufacturer-rename-discard" @click="discard">{{ t('Discard change') }}</button>
  </div>
  <span v-else-if="pending" class="muted small pending" data-test="manufacturer-rename-pending">{{ t('Manufacturer change not synced yet.') }}</span>
</template>

<style scoped>
.rename,
.rejected,
.pending {
  display: flex;
  flex-direction: column;
  flex-basis: 100%;
  gap: var(--space-1);
  margin-top: var(--space-1);
}

.rename .row {
  display: flex;
  gap: var(--space-2);
  align-items: center;
}

.rename .input {
  flex: 1;
  min-width: 0;
}
</style>
