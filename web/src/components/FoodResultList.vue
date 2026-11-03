<script setup lang="ts">
import type { FoodSearchItem } from '@/api/types'
import type { SyncMark as Mark } from '@/data/sync'
import { formatAmount } from '@/lib/nutrition'
import SyncMark from './SyncMark.vue'

/** `marks`: the sync mark of a food, by food id (see the sync engine's `marks`). */
defineProps<{ items: FoodSearchItem[]; createText?: string | null; marks?: Record<string, Mark> }>()
const emit = defineEmits<{ select: [item: FoodSearchItem]; toggleFavorite: [item: FoodSearchItem]; create: [text: string] }>()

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
</style>
