<script setup lang="ts">
import type { EntryView } from '@/api/types'
import { formatAmount } from '@/lib/nutrition'

defineProps<{ entries: EntryView[]; deleting?: string | null }>()
const emit = defineEmits<{ open: [entry: EntryView]; delete: [entry: EntryView] }>()

function fractionLabel(fraction: number): string {
  return `${formatAmount(fraction)} portion`
}
</script>

<template>
  <ul class="entry-list">
    <li v-for="entry in entries" :key="entry.id" class="entry" data-test="entry-row">
      <button type="button" class="open" @click="emit('open', entry)">
        <span class="name">
          {{ entry.foodName }}<span v-if="entry.manufacturerName" class="muted"> · {{ entry.manufacturerName }}</span>
        </span>
        <span class="amount muted">
          {{ formatAmount(entry.grams) }} g<template v-if="entry.portionFraction != null"> ({{ fractionLabel(entry.portionFraction) }})</template>
        </span>
        <span class="kcal" data-test="entry-kcal">{{ formatAmount(entry.kcal) }} kcal</span>
      </button>
      <button
        type="button"
        class="btn btn-icon btn-danger delete"
        :aria-label="`Delete ${entry.foodName}`"
        :disabled="deleting === entry.id"
        @click="emit('delete', entry)"
      >
        <span v-if="deleting === entry.id" class="spinner" />
        <span v-else aria-hidden="true">✕</span>
      </button>
    </li>
  </ul>
</template>

<style scoped>
.entry-list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.entry {
  display: flex;
  align-items: stretch;
  border-bottom: 1px solid var(--color-border);
}

.open {
  flex: 1;
  display: grid;
  grid-template-columns: 1fr auto;
  grid-template-areas:
    'name kcal'
    'amount kcal';
  gap: 0 var(--space-3);
  min-height: var(--touch);
  padding: var(--space-2) 0;
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.name {
  grid-area: name;
}

.amount {
  grid-area: amount;
  font-size: var(--font-small);
}

.kcal {
  grid-area: kcal;
  align-self: center;
  font-weight: 600;
}

.delete {
  width: var(--touch);
}
</style>
