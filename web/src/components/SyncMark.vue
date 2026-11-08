<script setup lang="ts">
import { t } from '@/locale'
import { computed } from 'vue'
import type { SyncMark } from '@/data/sync'

const props = defineProps<{ mark: SyncMark }>()

const title = computed(() => props.mark === 'rejected'
  ? 'Not accepted by the server: open it to fix or discard the change'
  : 'Not synced yet')
</script>

<template>
  <span class="sync-mark" :class="mark" :title="t(title)" :aria-label="t(title)" role="img" data-test="sync-mark">{{ mark === 'rejected' ? '!' : '↻' }}</span>
</template>

<style scoped>
.sync-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.1em;
  height: 1.1em;
  margin-left: var(--space-1);
  border-radius: 50%;
  font-size: var(--font-small);
  font-weight: 700;
  line-height: 1;
  vertical-align: middle;
}

.pending {
  color: var(--color-warning);
}

.rejected {
  background: var(--color-danger);
  color: var(--color-bg);
}
</style>
