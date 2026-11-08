<script setup lang="ts">
import { t } from '@/locale'
import { computed } from 'vue'
import type { ApiError } from '@/api/client'
import type { SaveState } from '@/composables/useSave'

const props = defineProps<{ state: SaveState; error?: ApiError | null }>()
const emit = defineEmits<{ retry: [] }>()

const text = computed(() => {
  switch (props.state) {
    case 'saving':
      return 'Saving…'
    case 'saved':
      return 'Saved on this device'
    case 'failed':
      return props.error?.kind === 'validation' ? 'Not saved: check the highlighted fields.' : t('Not saved: {error}', { error: t(props.error?.message ?? 'error') })
    case 'uncertain':
      return props.error?.kind === 'unreachable'
        ? 'Server unreachable. Not sure it saved.'
        : 'No answer in time. Not sure it saved.'
    default:
      return ''
  }
})

// A validation error is fixed in the form, not by repeating the save.
const canRetry = computed(() => props.state === 'uncertain'
  || (props.state === 'failed' && props.error?.kind !== 'validation'))
</script>

<template>
  <div v-if="state !== 'idle'" class="save-status" :class="state" role="status" data-test="save-status">
    <span v-if="state === 'saving'" class="spinner" />
    <span>{{ t(text) }}</span>
    <button v-if="canRetry" type="button" class="btn btn-small" @click="emit('retry')">{{ t('Retry') }}</button>
  </div>
</template>

<style scoped>
.save-status {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: var(--touch);
  margin: var(--space-2) 0;
}

.failed {
  color: var(--color-danger);
}

.uncertain {
  color: var(--color-warning);
}

.saved {
  color: var(--color-accent);
}
</style>
