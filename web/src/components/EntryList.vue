<script setup lang="ts">
import { t } from '@/locale'
import { ref, watch } from 'vue'
import type { EntryView } from '@/api/types'
import type { SyncMark as Mark } from '@/data/sync'
import { formatAmount, portionLabel } from '@/lib/nutrition'
import SyncMark from './SyncMark.vue'

/** `marks`: the sync mark of an entry, by entry id (see the sync engine's `marks`). */
const props = defineProps<{ entries: EntryView[]; deleting?: string | null; marks?: Record<string, Mark> }>()
const emit = defineEmits<{ open: [entry: EntryView]; delete: [entry: EntryView] }>()
const revealed = ref<string | null>(null)
let suppressClick = false
let gesture: { pointerId: number; id: string; x: number; y: number; horizontal: boolean } | null = null

function cancelSwipe() {
  gesture = null
}

watch(() => [props.entries, props.deleting, props.marks], () => {
  cancelSwipe()
  revealed.value = null
}, { deep: true })

function startSwipe(event: PointerEvent, id: string) {
  suppressClick = false
  if (gesture || !event.isPrimary || event.button !== 0) {
    cancelSwipe()
    return
  }
  if ((event.target as Element).closest('.delete')) return
  gesture = { pointerId: event.pointerId, id, x: event.clientX, y: event.clientY, horizontal: false }
}

function moveSwipe(event: PointerEvent) {
  if (!gesture || gesture.pointerId !== event.pointerId) return
  const dx = Math.abs(event.clientX - gesture.x)
  const dy = Math.abs(event.clientY - gesture.y)
  if (!gesture.horizontal && dy > 10 && dy >= dx) {
    cancelSwipe()
    return
  }
  if (dx > 12 && dx > dy * 1.5) gesture.horizontal = true
  if (gesture.horizontal) {
    suppressClick = true
    event.preventDefault()
    const row = event.currentTarget as HTMLElement
    row.setPointerCapture?.(event.pointerId)
  }
}

function finishSwipe(event: PointerEvent, id: string) {
  if (!gesture || gesture.pointerId !== event.pointerId || gesture.id !== id) return
  const dx = event.clientX - gesture.x
  if (gesture.horizontal && Math.abs(dx) >= 40) revealed.value = dx < 0 ? id : null
  cancelSwipe()
}

function onKey(event: KeyboardEvent, id: string) {
  if (event.key === 'ArrowLeft') {
    event.preventDefault()
    revealed.value = id
  } else if (event.key === 'ArrowRight' || event.key === 'Escape') {
    event.preventDefault()
    revealed.value = null
    const row = event.currentTarget as HTMLElement
    row.querySelector<HTMLButtonElement>('.open')?.focus()
  }
}

const fractionLabel = portionLabel

function displayName(entry: EntryView): string {
  return entry.kind === 'Quick' && !entry.note ? t('Quick entry') : entry.foodName
}

function onClick(event: MouseEvent, entry: EntryView, action: 'open' | 'delete') {
  if (suppressClick && event.detail !== 0) {
    event.preventDefault()
    return
  }
  if (action === 'open') emit('open', entry)
  else if (!props.deleting) emit('delete', entry)
}

/** The amount as text: "quick" for a quick entry, grams, or "1 portion" / "1/2 portion" when the food has no weight. */
function amountText(entry: EntryView): string {
  if (entry.kind === 'Quick') {
    return 'quick'
  }
  if (entry.grams === null) {
    return t(fractionLabel(entry.portionFraction ?? 1))
  }
  return `${formatAmount(entry.grams)} ${t('g')}${entry.portionFraction != null ? ` (${t(fractionLabel(entry.portionFraction))})` : ''}`
}
</script>

<template>
  <ul class="entry-list">
    <li
      v-for="entry in entries"
      :key="entry.id"
      class="entry"
      data-test="entry-row"
      @keydown="onKey($event, entry.id)"
      @pointerdown="startSwipe($event, entry.id)"
      @pointermove="moveSwipe"
      @pointerup="finishSwipe($event, entry.id)"
      @pointercancel="cancelSwipe"
      @lostpointercapture.self="cancelSwipe"
    >
      <button
        type="button"
        class="open"
        :aria-expanded="revealed === entry.id"
        aria-keyshortcuts="ArrowLeft ArrowRight Escape"
        @click="onClick($event, entry, 'open')"
      >
        <span class="name">
          {{ displayName(entry) }}<span v-if="entry.manufacturerName" class="muted"> · {{ entry.manufacturerName }}</span><SyncMark v-if="marks?.[entry.id]" :mark="marks[entry.id]" />
        </span>
        <span class="amount muted">
          {{ t(amountText(entry)) }}<span class="pfc" data-test="entry-pfc" :title="t('Protein, fat, carbs, g')">
            · {{ formatAmount(entry.protein) }} {{ formatAmount(entry.fat) }} {{ formatAmount(entry.carbs) }}</span>
        </span>
        <span class="kcal" data-test="entry-kcal">{{ formatAmount(entry.kcal) }} {{ t('kcal') }}</span>
      </button>
      <button
        v-if="revealed === entry.id"
        type="button"
        class="btn btn-danger delete"
        :aria-label="t('Delete {name}', { name: displayName(entry) })"
        :disabled="!!deleting"
        @click="onClick($event, entry, 'delete')"
      >
        <span v-if="deleting === entry.id" class="spinner" />
        <span v-else>{{ t('Delete') }}</span>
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
  touch-action: pan-y;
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
  min-width: var(--touch);
}
</style>
