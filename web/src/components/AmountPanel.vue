<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import type { NutritionValues, NutritionBasis, PortionDto } from '@/api/types'
import { forFood, formatAmount, gramsFromFraction, parseNumber } from '@/lib/nutrition'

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

const hasStandardPortion = computed(() => (props.food.standardPortionGrams ?? 0) > 0)

/** Grams the amount stands for, or null when nothing valid is entered. */
const grams = computed<number | null>(() => {
  const fraction = model.value.fraction
  if (fraction != null && hasStandardPortion.value) {
    return gramsFromFraction(props.food.standardPortionGrams!, fraction)
  }
  const value = parseNumber(model.value.gramsText)
  return value != null && Number.isFinite(value) && value > 0 ? value : null
})

const gramsInvalid = computed(() => {
  const value = parseNumber(model.value.gramsText)
  return model.value.fraction == null && value != null && !(Number.isFinite(value) && value > 0)
})

const preview = computed<NutritionValues | null>(() => {
  if (grams.value == null) {
    return null
  }
  try {
    return props.previewFor ? props.previewFor(grams.value) : forFood(props.food, grams.value)
  } catch {
    return null
  }
})

const amountErrors = computed(() => [...(props.errors.grams ?? []), ...(props.errors.portionFraction ?? [])])

function onGramsInput(event: Event): void {
  // Typing grams replaces a chosen fraction.
  model.value = { gramsText: (event.target as HTMLInputElement).value, fraction: null }
}

function chooseFraction(value: number): void {
  model.value = { gramsText: formatAmount(gramsFromFraction(props.food.standardPortionGrams!, value)), fraction: value }
}

function choosePortion(portion: PortionDto): void {
  model.value = { gramsText: formatAmount(portion.grams ?? 0), fraction: null }
}

function submit(): void {
  if (!props.busy && grams.value != null) {
    emit('save')
  }
}

onMounted(() => {
  if (props.autofocus) {
    void nextTick(() => gramsInput.value?.focus())
  }
})
</script>

<template>
  <form class="amount-panel" novalidate @submit.prevent="submit">
    <div class="food-name">
      {{ food.name }}<span v-if="food.manufacturerName" class="muted"> · {{ food.manufacturerName }}</span>
    </div>

    <div class="field">
      <label for="amount-grams">Grams</label>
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
      <span v-if="gramsInvalid" class="field-error">Enter a number of grams.</span>
      <span v-for="message in amountErrors" :key="message" class="field-error">{{ message }}</span>
    </div>

    <div v-if="hasStandardPortion" class="field">
      <span class="label">Standard portion ({{ formatAmount(food.standardPortionGrams!) }} g)</span>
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

    <div v-if="food.portions.length > 0" class="field">
      <span class="label">Portions</span>
      <div class="row">
        <button v-for="portion in food.portions" :key="portion.id ?? portion.name ?? ''" type="button" class="btn" :disabled="busy" :data-test="`portion-${portion.name}`" @click="choosePortion(portion)">
          {{ portion.name }} ({{ formatAmount(portion.grams ?? 0) }} g)
        </button>
      </div>
    </div>

    <div class="preview" data-test="amount-preview">
      <template v-if="preview">
        <strong>{{ formatAmount(preview.kcal) }} kcal</strong>
        <span class="muted">P {{ formatAmount(preview.protein) }} · F {{ formatAmount(preview.fat) }} · C {{ formatAmount(preview.carbs) }}</span>
      </template>
      <span v-else class="muted">Enter an amount</span>
    </div>

    <slot />

    <button type="submit" class="btn btn-primary save" :disabled="busy || grams == null" data-test="amount-save">
      {{ saveLabel }}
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
