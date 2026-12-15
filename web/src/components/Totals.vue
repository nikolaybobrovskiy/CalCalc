<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue'
import { t } from '@/locale'
import type { GoalBalance, NutritionValues } from '@/api/types'
import { formatAmount } from '@/lib/nutrition'

const props = defineProps<{ totals: NutritionValues | null; balance?: GoalBalance | null }>()
const showDetails = ref(false)
const detailsId = useId()

watch(
  () => [props.balance?.startDate, props.balance?.daysElapsed],
  () => {
    showDetails.value = false
  },
)

const compactDelta = computed(() => {
  const balance = props.balance
  if (!balance) return ''
  const unit = t('kcal')
  if (balance.deltaKcal === 0) return `0 ${unit}`
  const sign = balance.deltaKcal > 0 ? '+' : '−'
  return `${sign}${formatAmount(Math.abs(balance.deltaKcal))} ${unit}`
})

const deltaClass = computed(() => {
  const delta = props.balance?.deltaKcal ?? 0
  return delta > 0 ? 'goal-over' : 'goal-under'
})

const balanceAriaLabel = computed(() => {
  const balance = props.balance
  if (!balance) return ''
  if (balance.deltaKcal === 0) return t('On plan')
  const label = balance.deltaKcal > 0 ? t('Over plan') : t('Under plan')
  return `${label}: ${formatAmount(Math.abs(balance.deltaKcal))} ${t('kcal')}`
})
</script>

<template>
  <section class="totals" :aria-label="t('Day totals')">
    <div class="top-row">
      <div class="kcal">
        <span class="value" data-test="total-kcal">{{ totals ? formatAmount(totals.kcal) : '–' }}</span>
        <span class="unit">{{ t('kcal') }}</span>
      </div>
      <button
        v-if="balance"
        type="button"
        class="goal-badge"
        :class="deltaClass"
        data-test="goal-balance"
        :aria-label="balanceAriaLabel"
        :aria-expanded="showDetails"
        :aria-controls="detailsId"
        @click="showDetails = !showDetails"
      >
        {{ compactDelta }}
      </button>
    </div>

    <p v-if="balance && showDetails" :id="detailsId" class="goal-details" data-test="goal-details">
      {{ t('Synced since') }} {{ balance.startDate }} · {{ t('Actual') }}: {{ formatAmount(balance.actualKcal) }} {{ t('kcal') }}
      · {{ t('Planned') }}: {{ formatAmount(balance.plannedKcal) }} {{ t('kcal') }}
      · {{ t('Day plan') }}: {{ formatAmount(balance.dayKcal) }} {{ t('kcal') }}
    </p>

    <dl class="macros">
      <div>
        <dt>{{ t('Protein') }}</dt>
        <dd data-test="total-protein">{{ totals ? formatAmount(totals.protein) : '–' }} {{ t('g') }}</dd>
      </div>
      <div>
        <dt>{{ t('Fat') }}</dt>
        <dd data-test="total-fat">{{ totals ? formatAmount(totals.fat) : '–' }} {{ t('g') }}</dd>
      </div>
      <div>
        <dt>{{ t('Carbs') }}</dt>
        <dd data-test="total-carbs">{{ totals ? formatAmount(totals.carbs) : '–' }} {{ t('g') }}</dd>
      </div>
    </dl>
  </section>
</template>

<style scoped>
.totals {
  padding: var(--space-3) var(--space-4);
  border-radius: var(--radius);
  border: var(--totals-border);
  background: var(--totals-background);
  box-shadow: var(--totals-shadow);
  color: var(--totals-color);
  margin-bottom: var(--space-3);
}

.top-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.kcal {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
}

.value {
  font-size: var(--font-huge);
  font-weight: 700;
  color: var(--totals-value-color);
  text-shadow: var(--totals-value-shadow);
}

.unit {
  color: var(--totals-muted);
}

.goal-badge {
  border: none;
  background: var(--totals-goal-bg);
  border-radius: var(--radius);
  padding: var(--space-1) var(--space-2);
  margin: calc(var(--space-1) * -1) calc(var(--space-2) * -1);
  font: inherit;
  font-size: var(--font-large);
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
}

.goal-badge:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: 2px;
}

.goal-under {
  color: var(--color-goal-under);
}

.goal-over {
  color: var(--color-goal-over);
}

.goal-details {
  margin: var(--space-2) 0 0;
  font-size: var(--font-small);
  color: var(--totals-muted);
}

.macros {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  margin: var(--space-2) 0 0;
}

.macros dt {
  font-size: var(--font-small);
  color: var(--totals-muted);
}

.macros dd {
  margin: 0;
  font-weight: 600;
}
</style>
