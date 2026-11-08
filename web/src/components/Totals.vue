<script setup lang="ts">
import { t } from '@/locale'
import type { NutritionValues } from '@/api/types'
import { formatAmount } from '@/lib/nutrition'

defineProps<{ totals: NutritionValues | null }>()
</script>

<template>
  <section class="totals" :aria-label="t('Day totals')">
    <div class="kcal">
      <span class="value" data-test="total-kcal">{{ totals ? formatAmount(totals.kcal) : '–' }}</span>
      <span class="unit">{{ t('kcal') }}</span>
    </div>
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
