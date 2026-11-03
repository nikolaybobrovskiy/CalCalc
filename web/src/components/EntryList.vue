<script setup lang="ts">
import type { EntryView } from '@/api/types'
import type { SyncMark as Mark } from '@/data/sync'
import { formatAmount, portionLabel } from '@/lib/nutrition'
import SyncMark from './SyncMark.vue'

/** `marks`: the sync mark of an entry, by entry id (see the sync engine's `marks`). */
defineProps<{ entries: EntryView[]; deleting?: string | null; marks?: Record<string, Mark> }>()
const emit = defineEmits<{ open: [entry: EntryView]; delete: [entry: EntryView] }>()

const fractionLabel = portionLabel

/** The amount as text: "quick" for a quick entry, grams, or "1 portion" / "1/2 portion" when the food has no weight. */
function amountText(entry: EntryView): string {
  if (entry.kind === 'Quick') {
    return 'quick'
  }
  if (entry.grams === null) {
    return fractionLabel(entry.portionFraction ?? 1)
  }
  return `${formatAmount(entry.grams)} g${entry.portionFraction != null ? ` (${fractionLabel(entry.portionFraction)})` : ''}`
}
</script>

<template>
  <ul class="entry-list">
    <li v-for="entry in entries" :key="entry.id" class="entry" data-test="entry-row">
      <button type="button" class="open" @click="emit('open', entry)">
        <span class="name">
          {{ entry.foodName }}<span v-if="entry.manufacturerName" class="muted"> · {{ entry.manufacturerName }}</span><SyncMark v-if="marks?.[entry.id]" :mark="marks[entry.id]" />
        </span>
        <span class="amount muted">
          {{ amountText(entry) }}<span class="pfc" data-test="entry-pfc" title="Protein, fat, carbs, g">
            · {{ formatAmount(entry.protein) }} {{ formatAmount(entry.fat) }} {{ formatAmount(entry.carbs) }}</span>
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
