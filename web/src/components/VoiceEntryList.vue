<script setup lang="ts">
import { t } from '@/locale'
import { reactive } from 'vue'
import { formatAmount, formatFraction, parseNumber } from '@/lib/nutrition'
import { rowAmount, rowAmountHint, rowTotals, type VoiceRow } from '@/lib/voiceEntry'

/**
 * The voice entry list on the add screen (design item 77): one row per spoken food, each with the
 * add form's amount (grams, or portions for a per-portion food) and its kcal, "Change food" and
 * "Remove". A spoken name that matched none of the user's foods shows "not in your foods" and is
 * never saved; "Find food" picks one of the user's foods instead. Nothing is saved until "Save all".
 */
const props = withDefaults(defineProps<{ rows: VoiceRow[]; busy?: boolean; error?: string | null }>(), { busy: false, error: null })
const emit = defineEmits<{ update: [index: number, row: VoiceRow]; remove: [index: number]; change: [index: number]; save: []; cancel: [] }>()

/** The portions field as typed, by row id, so a half-typed "0." is not rewritten under the cursor. */
const fractionTexts = reactive<Record<string, string>>({})

function fractionText(row: VoiceRow): string {
  return fractionTexts[row.id] ?? (row.amount.fraction == null ? '' : formatFraction(row.amount.fraction))
}

function onGrams(index: number, row: VoiceRow, event: Event): void {
  // Typing grams replaces a fraction of the standard portion, as in the amount panel.
  emit('update', index, { ...row, amount: { gramsText: (event.target as HTMLInputElement).value, fraction: null } })
}

function onFraction(index: number, row: VoiceRow, event: Event): void {
  const text = (event.target as HTMLInputElement).value
  fractionTexts[row.id] = text
  const value = parseNumber(text)
  emit('update', index, { ...row, amount: { gramsText: '', fraction: value != null && Number.isFinite(value) ? value : null } })
}

function change(index: number, row: VoiceRow): void {
  delete fractionTexts[row.id]
  emit('change', index)
}

const foodRows = () => props.rows.filter((r) => r.food)
const canSave = () => foodRows().length > 0 && foodRows().every((r) => rowAmount(r.food!, r.amount) != null)
</script>

<template>
  <section class="voice-list" data-test="voice-list">
    <p class="muted">{{ t('From your voice: check the foods and amounts, then save.') }}</p>
    <ul class="rows">
      <li v-for="(row, index) in rows" :key="row.id" class="row" :class="{ missing: !row.food }" data-test="voice-row">
        <template v-if="row.food">
          <div class="name">
            {{ row.food.name }}<span v-if="row.food.manufacturerName" class="muted"> · {{ row.food.manufacturerName }}</span>
            <span v-if="row.spokenName !== row.food.name" class="muted said"> {{ t('(said: {name})', { name: row.spokenName }) }}</span>
          </div>
          <div class="amount">
            <template v-if="row.food.basis === 'PerPortion'">
              <input
                class="input"
                :class="{ invalid: rowAmount(row.food, row.amount) == null }"
                type="text"
                inputmode="decimal"
                autocomplete="off"
                :aria-label="t('Portions of {name}', { name: row.food.name })"
                :value="fractionText(row)"
                :disabled="busy"
                data-test="voice-fraction"
                @input="onFraction(index, row, $event)"
              />
              <span class="muted">{{ t('portions') }}</span>
            </template>
            <template v-else>
              <input
                class="input"
                :class="{ invalid: rowAmount(row.food, row.amount) == null }"
                type="text"
                inputmode="decimal"
                autocomplete="off"
                :aria-label="t('Grams of {name}', { name: row.food.name })"
                :value="row.amount.gramsText"
                :disabled="busy"
                data-test="voice-grams"
                @input="onGrams(index, row, $event)"
              />
              <span class="muted">{{ t('g') }}<template v-if="row.amount.fraction != null"> ({{ formatFraction(row.amount.fraction) }} {{ t('× portion)') }}</template></span>
            </template>
            <span class="kcal" data-test="voice-kcal">
              <template v-if="rowTotals(row.food, row.amount)">{{ formatAmount(rowTotals(row.food, row.amount)!.kcal) }} {{ t('kcal') }}</template>
              <span v-else class="muted">{{ t('Enter an amount') }}</span>
            </span>
          </div>
          <p v-if="row.mlAsGrams" class="muted note" data-test="voice-ml">{{ t('ml counted as g') }}</p>
          <p v-if="rowAmountHint(row.food, row.amount)" class="field-error note" data-test="voice-amount-error">{{ t(rowAmountHint(row.food, row.amount) ?? '') }}</p>
          <div class="actions">
            <button type="button" class="btn btn-small" :disabled="busy" data-test="voice-change" @click="change(index, row)">{{ t('Change food') }}</button>
            <button type="button" class="btn btn-small" :disabled="busy" data-test="voice-remove" @click="emit('remove', index)">{{ t('Remove') }}</button>
          </div>
        </template>
        <template v-else>
          <div class="name">{{ row.spokenName }} <span class="muted" data-test="voice-not-found">{{ t('· not in your foods') }}</span></div>
          <div class="actions">
            <button type="button" class="btn btn-small" :disabled="busy" data-test="voice-find" @click="change(index, row)">{{ t('Find food') }}</button>
            <button type="button" class="btn btn-small" :disabled="busy" data-test="voice-remove" @click="emit('remove', index)">{{ t('Remove') }}</button>
          </div>
        </template>
      </li>
    </ul>
    <p v-if="rows.some((r) => !r.food)" class="muted note">{{ t('Rows not in your foods are not saved.') }}</p>
    <p v-if="error" class="error-text" data-test="voice-save-error">{{ t(error) }}</p>
    <div class="buttons">
      <button type="button" class="btn btn-primary" :disabled="busy || !canSave()" data-test="voice-save-all" @click="emit('save')">{{ t('Save all') }}</button>
      <button type="button" class="btn" :disabled="busy" data-test="voice-list-cancel" @click="emit('cancel')">{{ t('Cancel') }}</button>
    </div>
  </section>
</template>

<style scoped>
.rows {
  list-style: none;
  margin: 0 0 var(--space-3);
  padding: 0;
}

.row {
  padding: var(--space-2) 0;
  border-bottom: 1px solid var(--color-border);
}

.name {
  font-weight: 600;
  margin-bottom: var(--space-2);
}

.said {
  font-weight: normal;
}

.amount {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.amount .input {
  width: 6em;
}

.kcal {
  margin-left: auto;
}

.note {
  margin: var(--space-1) 0 0;
}

.actions,
.buttons {
  display: flex;
  gap: var(--space-2);
  flex-wrap: wrap;
  margin-top: var(--space-2);
}
</style>
