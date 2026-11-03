<script setup lang="ts">
import { rejectedMessage, type RejectedChange } from '@/data/sync'

defineProps<{ change: RejectedChange; busy?: boolean }>()
const emit = defineEmits<{ discard: [] }>()
</script>

<template>
  <div class="rejected-notice" role="alert" data-test="rejected-notice">
    <p>{{ rejectedMessage(change) }}</p>
    <p class="muted">Fix it below and save, or discard the change to go back to the version on the server.</p>
    <button type="button" class="btn btn-small btn-danger" :disabled="busy" data-test="rejected-notice-discard" @click="emit('discard')">
      Discard change
    </button>
  </div>
</template>

<style scoped>
.rejected-notice {
  margin: var(--space-2) 0 var(--space-3);
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--color-danger);
  border-radius: var(--radius);
}

.rejected-notice p {
  margin: 0 0 var(--space-2);
}

.rejected-notice p:first-child {
  color: var(--color-danger);
}
</style>
