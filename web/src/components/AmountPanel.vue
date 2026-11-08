<script setup lang="ts">
import { t } from '@/locale'
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import type { NutritionValues, NutritionBasis, PortionDto } from '@/api/types'
import { forFood, forPortionAmount, formatAmount, formatFraction, gramsFromFraction, parseNumber } from '@/lib/nutrition'

/** The amount being entered: grams as typed, or a fraction of the standard portion. */
export interface AmountValue {
  gramsText: string
  fraction: number | null
}

export interface AmountFood {
  name: string
  manufacturerName: string | null
  basis: NutritionBasis
  kcal: number
  protein: number
  fat: number
  carbs: number
  standardPortionGrams: number | null
  portions: PortionDto[]
}

const model = defineModel<AmountValue>({ required: true })
const props = withDefaults(defineProps<{
  food: AmountFood
  busy?: boolean
  errors?: Record<string, string[]>
  saveLabel?: string
  /** Preview for an amount in grams; defaults to the food's values for those grams. */
  previewFor?: ((grams: number) => NutritionValues) | null
  autofocus?: boolean
}>(), { busy: false, errors: () => ({}), saveLabel: 'Save', previewFor: null, autofocus: true })
const emit = defineEmits<{ save: [] }>()

const FRACTIONS: { value: number; label: string }[] = [
  { value: 0.5, label: '½' },
  { value: 1, label: '1' },
  { value: 1.5, label: '1½' },
]

const gramsInput = ref<HTMLInputElement | null>(null)
const fractionInput = ref<HTMLInputElement | null>(null)

const hasStandardPortion = computed(() => (props.food.standardPortionGrams ?? 0) > 0)

/**
 * A per-portion food logs its amount as a fraction of the portion (note 4): 1/2, 1, 1 1/2 or
 * a typed number, default 1. Its grams are not shown when the portion has no weight.
 */
const portionAmount = computed(() => props.food.basis === 'PerPortion')

/** The fraction to send; null while none is entered or it is not a positive number. */
const fractionValue = computed<number | null>(() => {
  const f = model.value.fraction
  return f != null && Number.isFinite(f) && f > 0 ? f : null
})

/** The fraction field as typed, so a half-typed "0." is not rewritten under the cursor. */
const fractionText = ref(model.value.fraction == null ? '' : formatFraction(model.value.fraction))
watch(() => model.value.fraction, (value) => {
  // Half-typed text such as "0." has no number yet; it stays as typed.
  const typed = parseNumber(fractionText.value)
  if (value == null ? typed != null && !Number.isNaN(typed) : typed !== value) {
    fractionText.value = value == null ? '' : formatFraction(value)
  }
})

/** Grams the amount stands for, or null when nothing valid is entered. A portion-only food has no grams. */
const grams = computed<number | null>(() => {
  if (portionAmount.value) {
    return null
  }
  const fraction = model.value.fraction
  if (fraction != null && hasStandardPortion.value) {
    return gramsFromFraction(props.food.standardPortionGrams!, fraction)
  }
  const value = parseNumber(model.value.gramsText)
  return value != null && Number.isFinite(value) && value > 0 ? value : null
})

/** Whether the amount can be saved: a valid fraction for a per-portion food, valid grams otherwise. */
const canSave = computed(() => (portionAmount.value ? fractionValue.value != null : grams.value != null))

/** A per-portion food with no weight is logged by fraction only; its grams are never shown. */
const portionOnly = computed(() => portionAmount.value && !hasStandardPortion.value)

const gramsInvalid = computed(() => {
  if (portionAmount.value) {
    return false
  }
  const value = parseNumber(model.value.gramsText)
  return model.value.fraction == null && value != null && !(Number.isFinite(value) && value > 0)
})

const preview = computed<NutritionValues | null>(() => {
  if (portionAmount.value) {
    const f = fractionValue.value
    if (f == null) {
      return null
    }
    try {
      // With a weight, the entry's own preview works from grams; without one, from the portion values.
      return hasStandardPortion.value && props.previewFor
        ? props.previewFor(gramsFromFraction(props.food.standardPortionGrams!, f))
        : forPortionAmount(props.food, f)
    } catch {
      return null
    }
  }
  if (grams.value == null) {
    return null
  }
  try {
    return props.previewFor ? props.previewFor(grams.value) : forFood(props.food, grams.value)
  } catch {
    return null
  }
})

/** Text in the fraction field that is not a positive number. */
const fractionInvalid = computed(() => portionAmount.value && fractionText.value.trim() !== '' && fractionValue.value == null)

const amountErrors = computed(() => [...(props.errors.grams ?? []), ...(props.errors.portionFraction ?? [])])

function onGramsInput(event: Event): void {
  // Typing grams replaces a chosen fraction.
  model.value = { gramsText: (event.target as HTMLInputElement).value, fraction: null }
}

function chooseFraction(value: number): void {
  // A per-portion food keeps the fraction only; a per-100 g food also converts it to grams for display.
  model.value = portionAmount.value
    ? { gramsText: '', fraction: value }
    : { gramsText: formatAmount(gramsFromFraction(props.food.standardPortionGrams!, value)), fraction: value }
}

/** Typed fraction for a per-portion food. Empty or not a number leaves it invalid (not saveable). */
function onFractionInput(event: Event): void {
  fractionText.value = (event.target as HTMLInputElement).value
  const value = parseNumber(fractionText.value)
  model.value = { gramsText: '', fraction: value != null && Number.isFinite(value) ? value : null }
}

function choosePortion(portion: PortionDto): void {
  // A per-portion food takes the named portion as a fraction of its standard portion, never as grams.
  if (portionAmount.value) {
    const weight = props.food.standardPortionGrams
    if (weight != null && weight > 0 && portion.grams != null) {
      model.value = { gramsText: '', fraction: portion.grams / weight }
    }
    return
  }
  model.value = { gramsText: formatAmount(portion.grams ?? 0), fraction: null }
}

function submit(): void {
  if (!props.busy && canSave.value) {
    emit('save')
  }
}

onMounted(() => {
  if (props.autofocus) {
    void nextTick(() => (portionAmount.value ? fractionInput.value : gramsInput.value)?.focus())
  }
})
</script>

<template>
  <form class="amount-panel" novalidate @submit.prevent="submit">
    <div class="food-name">
      {{ food.name }}<span v-if="food.manufacturerName" class="muted"> · {{ food.manufacturerName }}</span>
    </div>

    <div v-if="portionAmount" class="field">
      <span class="label">{{ t('Amount, portions') }}{{ t(portionOnly ? '' : ' (1 = one standard portion)') }}</span>
      <div class="row">
        <button
          v-for="fraction in FRACTIONS"
          :key="fraction.value"
          type="button"
          class="btn"
          :class="{ active: model.fraction === fraction.value }"
          :data-test="`fraction-${fraction.value}`"
          :disabled="busy"
          @click="chooseFraction(fraction.value)"
        >
          {{ fraction.label }}
        </button>
      </div>
      <input
        id="amount-fraction"
        ref="fractionInput"
        class="input"
        :class="{ invalid: fractionInvalid || amountErrors.length > 0 }"
        type="text"
        inputmode="decimal"
        autocomplete="off"
        :value="fractionText"
        :disabled="busy"
        data-test="amount-fraction"
        @input="onFractionInput"
      />
      <span v-if="fractionInvalid" class="field-error">{{ t('Enter a number of portions.') }}</span>
      <span v-for="message in amountErrors" :key="message" class="field-error">{{ t(message) }}</span>
    </div>

    <div v-else class="field">
      <label for="amount-grams">{{ t('Grams') }}</label>
      <input
        id="amount-grams"
        ref="gramsInput"
        class="input"
        :class="{ invalid: gramsInvalid || amountErrors.length > 0 }"
        type="text"
        inputmode="decimal"
        autocomplete="off"
        :value="model.gramsText"
        :disabled="busy"
        data-test="amount-grams"
        @input="onGramsInput"
      />
      <span v-if="gramsInvalid" class="field-error">{{ t('Enter a number of grams.') }}</span>
      <span v-for="message in amountErrors" :key="message" class="field-error">{{ t(message) }}</span>
    </div>

    <div v-if="hasStandardPortion && !portionAmount" class="field">
      <span class="label">{{ t('Standard portion ({grams} g)', { grams: formatAmount(food.standardPortionGrams!) }) }}</span>
      <div class="row">
        <button
          v-for="fraction in FRACTIONS"
          :key="fraction.value"
          type="button"
          class="btn"
          :class="{ active: model.fraction === fraction.value }"
          :data-test="`fraction-${fraction.value}`"
          :disabled="busy"
          @click="chooseFraction(fraction.value)"
        >
          {{ fraction.label }}
        </button>
      </div>
    </div>

    <div v-if="food.portions.length > 0 && (!portionAmount || hasStandardPortion)" class="field">
      <span class="label">{{ t('Portions') }}</span>
      <div class="row">
        <button v-for="portion in food.portions" :key="portion.id ?? portion.name ?? ''" type="button" class="btn" :disabled="busy" :data-test="`portion-${portion.name}`" @click="choosePortion(portion)">
          {{ portion.name }} ({{ formatAmount(portion.grams ?? 0) }} {{ t('g') }})
        </button>
      </div>
    </div>

    <div class="preview" data-test="amount-preview">
      <template v-if="preview">
        <strong>{{ formatAmount(preview.kcal) }} {{ t('kcal') }}</strong>
        <span class="muted">{{ t('P') }} {{ formatAmount(preview.protein) }} {{ t('· F') }} {{ formatAmount(preview.fat) }} {{ t('· C') }} {{ formatAmount(preview.carbs) }}</span>
      </template>
      <span v-else class="muted">{{ t('Enter an amount') }}</span>
    </div>

    <slot />

    <button type="submit" class="btn btn-primary save" :disabled="busy || !canSave" data-test="amount-save">
      {{ t(saveLabel) }}
    </button>
  </form>
</template>

<style scoped>
.amount-panel {
  padding: var(--space-3) 0;
}

.food-name {
  font-size: var(--font-large);
  font-weight: 600;
  margin-bottom: var(--space-3);
}

.preview {
  display: flex;
  gap: var(--space-3);
  align-items: baseline;
  flex-wrap: wrap;
  min-height: var(--touch);
  margin-bottom: var(--space-2);
}

.save {
  width: 100%;
}
</style>
