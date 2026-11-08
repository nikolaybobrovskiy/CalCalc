<script setup lang="ts">
import { t } from '@/locale'
import type { FoodSearchItem, RecognitionProposal } from '@/api/types'
import { formatAmount } from '@/lib/nutrition'

// Shown in place of the search results while a label photo is read (design items 53, 54):
// the spinner with Cancel, then the matching foods and "Create new from label", or an error
// with "Type it instead".
export type RecognitionState =
  | { kind: 'recognizing' }
  | { kind: 'result'; proposal: RecognitionProposal; candidates: FoodSearchItem[] }
  | { kind: 'error'; message: string }

defineProps<{ state: RecognitionState; disabled?: boolean }>()
const emit = defineEmits<{ select: [item: FoodSearchItem]; create: []; cancel: []; typeInstead: [] }>()

function labelValues(p: RecognitionProposal): string {
  const basis = p.basis === 'PerPortion'
    ? (p.portionGrams != null ? t('per portion {grams} g', { grams: formatAmount(p.portionGrams) }) : t('per portion'))
    : t('per 100 g')
  return t('{kcal} kcal · P {protein} · F {fat} · C {carbs} {basis}', {
    kcal: formatAmount(p.kcal ?? 0), protein: formatAmount(p.protein ?? 0),
    fat: formatAmount(p.fat ?? 0), carbs: formatAmount(p.carbs ?? 0), basis,
  })
}
</script>

<template>
  <section class="recognition" data-test="recognition">
    <p v-if="state.kind === 'recognizing'" class="row" role="status">
      <span class="spinner" aria-hidden="true" />
      <span>{{ t('Reading the label…') }}</span>
      <button type="button" class="btn btn-small" data-test="recognition-cancel" @click="emit('cancel')">{{ t('Cancel') }}</button>
    </p>

    <template v-else-if="state.kind === 'result'">
      <p class="label">
        <strong>{{ state.proposal.name }}</strong><span v-if="state.proposal.manufacturer" class="muted"> · {{ state.proposal.manufacturer }}</span><br />
        <span class="muted small">{{ t(labelValues(state.proposal)) }}</span>
      </p>
      <ul class="options">
        <li v-for="item in state.candidates" :key="item.id">
          <button type="button" class="option" :disabled="disabled" data-test="recognition-match" @click="emit('select', item)">
            {{ t('Match:') }} {{ item.name }}<span v-if="item.manufacturerName"> · {{ item.manufacturerName }}</span>
          </button>
        </li>
        <li>
          <button type="button" class="option create" :disabled="disabled" data-test="recognition-create" @click="emit('create')">{{ t('Create new from label') }}</button>
        </li>
      </ul>
      <button type="button" class="btn btn-small" data-test="recognition-type" @click="emit('typeInstead')">{{ t('Type it instead') }}</button>
    </template>

    <div v-else class="row" role="alert">
      <span class="error-text" data-test="recognition-error">{{ t(state.message) }}</span>
      <button type="button" class="btn btn-small" data-test="recognition-type" @click="emit('typeInstead')">{{ t('Type it instead') }}</button>
    </div>
  </section>
</template>

<style scoped>
.recognition {
  margin-top: var(--space-2);
}

.row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.options {
  list-style: none;
  margin: var(--space-2) 0;
  padding: 0;
}

.option {
  width: 100%;
  min-height: var(--touch);
  padding: 0 var(--space-3);
  border: none;
  border-bottom: 1px solid var(--color-border);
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
