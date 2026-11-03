<script setup lang="ts">
import type { FoodSearchItem } from '@/api/types'
import type { SyncMark as Mark } from '@/data/sync'
import { formatAmount } from '@/lib/nutrition'
import SyncMark from './SyncMark.vue'

/**
 * `marks`: the sync mark of a food, by food id (see the sync engine's `marks`). `barcode`: a typed
 * barcode that no own food has; the list then ends with the Open Food Facts lookup row (greyed
 * when `online` is false) and "Create food with barcode <code>".
 */
defineProps<{ items: FoodSearchItem[]; createText?: string | null; marks?: Record<string, Mark>; barcode?: string | null; online?: boolean }>()
const emit = defineEmits<{
  select: [item: FoodSearchItem]
  toggleFavorite: [item: FoodSearchItem]
  create: [text: string]
  lookup: [code: string]
  createWithBarcode: [code: string]
}>()

function basisLabel(item: FoodSearchItem): string {
  if (item.basis === 'Per100g') {
    return `${formatAmount(item.kcal)} kcal / 100 g`
  }
  // A per-portion food without a weight is shown per portion only.
  return item.standardPortionGrams == null
    ? `${formatAmount(item.kcal)} kcal / 1 portion`
    : `${formatAmount(item.kcal)} kcal / portion ${formatAmount(item.standardPortionGrams)} g`
}
</script>

<template>
  <ul class="results">
    <li v-for="item in items" :key="item.id" class="result" data-test="food-result">
      <button
        type="button"
        class="btn btn-icon star"
        :class="{ on: item.isFavorite }"
        :aria-pressed="item.isFavorite"
        :aria-label="item.isFavorite ? `Remove ${item.name} from favourites` : `Add ${item.name} to favourites`"
        @click="emit('toggleFavorite', item)"
      >
        {{ item.isFavorite ? '★' : '☆' }}
      </button>
      <button type="button" class="pick" @click="emit('select', item)">
        <span class="name">
          {{ item.name }}<span v-if="item.manufacturerName" class="muted"> · {{ item.manufacturerName }}</span><SyncMark v-if="marks?.[item.id]" :mark="marks[item.id]" />
        </span>
        <span class="kcal muted">{{ basisLabel(item) }}</span>
      </button>
    </li>
    <li v-if="createText" class="result">
      <button type="button" class="pick create" data-test="create-food" @click="emit('create', createText)">
        <span class="name">Create '{{ createText }}'</span>
      </button>
    </li>
    <template v-if="barcode">
      <li class="result">
        <button type="button" class="pick create" :disabled="!online" data-test="barcode-lookup" @click="emit('lookup', barcode)">
          <span class="name">Look up {{ barcode }} in Open Food Facts</span>
          <span v-if="!online" class="kcal muted">needs a connection</span>
        </button>
      </li>
      <li class="result">
        <button type="button" class="pick create" data-test="barcode-create" @click="emit('createWithBarcode', barcode)">
          <span class="name">Create food with barcode {{ barcode }}</span>
        </button>
      </li>
    </template>
  </ul>
</template>

<style scoped>
.results {
  list-style: none;
  margin: var(--space-2) 0 0;
  padding: 0;
}

.result {
  display: flex;
  align-items: stretch;
  border-bottom: 1px solid var(--color-border);
}

.star {
  width: var(--touch);
  font-size: var(--font-large);
  color: var(--color-muted);
}

.star.on {
  color: var(--color-star);
}

.pick {
  flex: 1;
  display: flex;
  flex-direction: column;
  justify-content: center;
  min-height: var(--touch);
  padding: var(--space-2) 0;
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.kcal {
  font-size: var(--font-small);
}

.create {
  padding-left: var(--space-3);
  color: var(--color-accent);
  font-weight: 600;
}

.create:disabled {
  color: var(--color-muted);
  cursor: default;
}
</style>
