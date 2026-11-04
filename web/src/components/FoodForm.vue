<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ManufacturerPicker from './ManufacturerPicker.vue'
import BarcodeButton from './BarcodeButton.vue'
import CameraButton from './CameraButton.vue'
import { recognize } from '@/api/client'
import { findManufacturerByName } from '@/data/repo'
import { resizeImage } from '@/lib/imageResize'
import { recognitionMessage } from '@/lib/recognition'
import type { FoodDraft } from '@/lib/foodDraft'
import type { NutritionBasis, OpenFoodFactsLookup } from '@/api/types'
import { formatAmount, formatFraction, parseNumber, portionLabel } from '@/lib/nutrition'

const draft = defineModel<FoodDraft>({ required: true })
const props = withDefaults(defineProps<{
  /** `log`: also asks for the amount eaten and saves food and entry together. */
  mode: 'log' | 'edit'
  errors?: Record<string, string[]>
  busy?: boolean
  saveLabel?: string
  /**
   * Locks the food fields (not the amount): while a save runs, or once the screen was left.
   * The amount is disabled on its own while a save runs (`busy`).
   */
  lockFood?: boolean
  /** A manufacturer name read from a label that matched none; the picker offers to create it. */
  manufacturerText?: string
  /** Set when the form was filled from Open Food Facts: the note and the field marks. */
  openFoodFacts?: Pick<OpenFoodFactsLookup, 'missing' | 'kcalFromKj' | 'unit'> | null
  /** Whether the server has label recognition; the photo button shows only then. */
  recognitionEnabled?: boolean
}>(), { errors: () => ({}), busy: false, saveLabel: 'Save', lockFood: false, manufacturerText: '', openFoodFacts: null, recognitionEnabled: false })
const emit = defineEmits<{
  save: []
  /** True while the manufacturer picker is creating one or holds text that is not a chosen manufacturer. */
  blocked: [blocked: boolean]
  /** The form's values were filled from a label photo (the parent drops its Open Food Facts marks). */
  photoFilled: []
}>()

const manufacturerBusy = ref(false)
const manufacturerUnresolved = ref(false)

const blocked = computed(() => manufacturerBusy.value || manufacturerUnresolved.value)
const saveDisabled = computed(() => props.busy || blocked.value)

watch(blocked, (value) => emit('blocked', value), { immediate: true })

function err(key: string): string[] {
  return props.errors[key] ?? []
}

/** A field Open Food Facts had no value for. */
function notInOff(key: string): boolean {
  return props.openFoodFacts?.missing.includes(key) ?? false
}

const offUnitNote = computed(() => {
  switch (props.openFoodFacts?.unit) {
    case 'volume':
      return "Open Food Facts gives this product's values per 100 ml; enter them per 100 g from the package."
    case 'unknown':
      return "Open Food Facts doesn't say whether the values are per 100 g or per 100 ml; enter them per 100 g from the package."
    default:
      return null
  }
})

function onScanned(code: string): void {
  draft.value.barcode = code
}

function focusBarcode(): void {
  void nextTick(() => document.getElementById('food-barcode')?.focus())
}

function setBasis(basis: NutritionBasis): void {
  draft.value.basis = basis
  // Focus moves to the Kcal field, so the values can be typed straight after picking the basis.
  void nextTick(() => document.getElementById('food-kcal')?.focus())
}

// ---- nutrition values from a label photo (design item 74) ----------------------------------

const PHOTO_LABEL = 'Get nutrition values from photo'

/** The browser's online state: reading a label needs the server. */
const online = ref(typeof navigator === 'undefined' ? true : navigator.onLine)
function onOnlineChange(): void {
  online.value = navigator.onLine
}
onMounted(() => {
  window.addEventListener('online', onOnlineChange)
  window.addEventListener('offline', onOnlineChange)
})

const photoReading = ref(false)
const photoError = ref<string | null>(null)
/** Set once the form was filled from a photo: the note above the values. */
const photoFilled = ref(false)
/** A manufacturer name from the photo that matched none on the device; the picker offers to create it. */
const photoManufacturerText = ref('')
/** Changed to start the picker again with the photo's name (it reads its starting text when created). */
const pickerKey = ref(0)
let photoController: AbortController | null = null
/** A save runs or the screen was left: no photo is read and a late answer is dropped. */
const photoBlocked = computed(() => props.lockFood || props.busy)

/** Stops a running recognition; its answer is then dropped. */
function cancelPhoto(): void {
  photoController?.abort()
  photoController = null
  photoReading.value = false
}

/** The label's number as printed; a value the label did not give keeps the field as it is. */
function fill(current: string, value: number | null): string {
  return value == null ? current : String(value)
}

async function onPhoto(file: File): Promise<void> {
  cancelPhoto()
  if (photoBlocked.value) {
    return
  }
  const controller = new AbortController()
  photoController = controller
  photoReading.value = true
  photoError.value = null
  try {
    const image = await resizeImage(file)
    if (controller.signal.aborted) {
      return
    }
    const { proposal } = await recognize(image, controller.signal)
    // The server's manufacturerId and candidates use its own keys; the device matches by name.
    const printed = proposal.manufacturer?.trim() ?? ''
    const takeManufacturer = printed !== '' && !draft.value.manufacturer && !manufacturerUnresolved.value
    const manufacturer = takeManufacturer ? await findManufacturerByName(printed) : null
    // Another tap, leaving the screen or a save that started meanwhile drops the answer.
    if (controller.signal.aborted || photoBlocked.value) {
      return
    }
    const d = draft.value
    if (proposal.basis) {
      d.basis = proposal.basis
    }
    d.kcal = fill(d.kcal, proposal.kcal)
    d.protein = fill(d.protein, proposal.protein)
    d.fat = fill(d.fat, proposal.fat)
    d.carbs = fill(d.carbs, proposal.carbs)
    d.standardPortionGrams = fill(d.standardPortionGrams, proposal.portionGrams)
    if (d.name.trim() === '' && proposal.name?.trim()) {
      d.name = proposal.name.trim()
    }
    // The user may have picked or typed a manufacturer while the match was looked up.
    if (takeManufacturer && !d.manufacturer && !manufacturerUnresolved.value) {
      if (manufacturer) {
        d.manufacturer = manufacturer
      } else {
        photoManufacturerText.value = printed
        pickerKey.value++
      }
    }
    photoFilled.value = true
    emit('photoFilled')
    void nextTick(() => document.getElementById('food-kcal')?.focus())
  } catch (e) {
    if (!controller.signal.aborted) {
      photoError.value = recognitionMessage(e)
    }
  } finally {
    if (photoController === controller) {
      photoController = null
      photoReading.value = false
    }
  }
}

// Leaving the screen locks the form, and a save makes it busy: a running recognition stops there.
watch(photoBlocked, (locked) => {
  if (locked) {
    cancelPhoto()
  }
})

onBeforeUnmount(() => {
  cancelPhoto()
  window.removeEventListener('online', onOnlineChange)
  window.removeEventListener('offline', onOnlineChange)
})

/** Whether the standard portion checkbox shows: only a per-100 g food that has a portion weight. */
const canUseStandardPortion = computed(() => {
  const weight = parseNumber(draft.value.standardPortionGrams)
  return draft.value.basis === 'Per100g' && weight != null && Number.isFinite(weight) && weight > 0
})
/** A per-portion food with no weight: its amount is only ever a fraction, never grams. */
const portionOnly = computed(() => draft.value.basis === 'PerPortion')

const FRACTIONS = [
  { value: 0.5, label: '½' },
  { value: 1, label: '1' },
  { value: 1.5, label: '1½' },
] as const

/** Typed fraction: a number, or null while the field is empty or not a number (the server then reports the amount). */
const fractionText = ref(draft.value.amountFraction == null ? '' : formatFraction(draft.value.amountFraction))
watch(() => draft.value.amountFraction, (value) => {
  // Half-typed text such as "0." has no number yet; it stays as typed.
  const typed = parseNumber(fractionText.value)
  if (value == null ? typed != null && !Number.isNaN(typed) : typed !== value) {
    fractionText.value = value == null ? '' : formatFraction(value)
  }
})

function onFractionInput(text: string): void {
  fractionText.value = text
  const value = parseNumber(text)
  draft.value.amountFraction = value != null && Number.isFinite(value) ? value : null
}

function chooseFraction(value: number): void {
  draft.value.amountFraction = value
}

// The checkbox is only offered for a per-100 g food with a weight; when that stops being true
// (the weight is cleared, or the basis becomes per portion), a ticked box is cleared too, and a
// per-portion amount starts again at one portion.
watch(canUseStandardPortion, (usable) => {
  if (!usable) {
    if (draft.value.standardPortion) {
      draft.value.amountFraction = 1
    }
    draft.value.standardPortion = false
  }
})

function onStandardPortionChange(checked: boolean): void {
  draft.value.standardPortion = checked
  if (checked) {
    draft.value.amountFraction = 1
  }
}

/** The portion weight as a number, when the food has one (used to show one standard portion in grams). */
const portionGramsValue = computed<number | null>(() => {
  const value = parseNumber(draft.value.standardPortionGrams)
  return value != null && Number.isFinite(value) && value > 0 ? value : null
})

/** Text shown for the amount when a portion amount: one portion, or a fraction of it. */
const portionText = computed(() => {
  const f = draft.value.standardPortion ? 1 : draft.value.amountFraction
  return f == null ? '' : portionLabel(f)
})

function addPortion(): void {
  draft.value.portions.push({ id: null, name: '', gramsText: '' })
}

function removePortion(index: number): void {
  draft.value.portions.splice(index, 1)
}

function submit(): void {
  if (!saveDisabled.value) {
    emit('save')
  }
}

onMounted(() => {
  // In log mode the name is already typed; start at the nutrition values.
  if (props.mode === 'log') {
    void nextTick(() => document.getElementById('food-kcal')?.focus())
  }
})

const NUTRIENTS = [
  { key: 'kcal', label: 'Kcal' },
  { key: 'protein', label: 'Protein, g' },
  { key: 'fat', label: 'Fat, g' },
  { key: 'carbs', label: 'Carbs, g' },
] as const
</script>

<template>
  <form class="food-form" novalidate @submit.prevent="submit">
    <p v-if="openFoodFacts" class="off-note" data-test="off-note">
      From Open Food Facts: check the values against the package.
      <template v-if="offUnitNote"><br />{{ offUnitNote }}</template>
    </p>
    <p v-if="photoFilled" class="off-note" data-test="photo-note">From the label photo: check the values, then save.</p>
    <fieldset class="food-fields" :disabled="lockFood">
      <div class="field">
        <label for="food-name">Name</label>
        <input id="food-name" v-model="draft.name" class="input" :class="{ invalid: err('name').length }" type="text" maxlength="200" data-test="food-name" />
        <span v-if="notInOff('name')" class="muted small" data-test="off-missing-name">not in Open Food Facts</span>
        <span v-for="m in err('name')" :key="m" class="field-error">{{ m }}</span>
      </div>

      <div class="field">
        <label for="manufacturer">Manufacturer (optional)</label>
        <ManufacturerPicker
          :key="pickerKey"
          v-model="draft.manufacturer"
          :initial-text="photoManufacturerText || props.manufacturerText"
          :error="err('manufacturerId')"
          @busy="manufacturerBusy = $event"
          @unresolved="manufacturerUnresolved = $event"
        />
        <span v-if="notInOff('manufacturer')" class="muted small" data-test="off-missing-manufacturer">not in Open Food Facts</span>
        <span v-if="manufacturerUnresolved && !manufacturerBusy" class="muted small">Pick a manufacturer from the list, create it, or clear the field.</span>
      </div>

      <div class="field">
        <label for="food-barcode">Barcode (optional)</label>
        <div class="row barcode">
          <input
            id="food-barcode"
            v-model="draft.barcode"
            class="input"
            :class="{ invalid: err('barcode').length }"
            type="text"
            inputmode="numeric"
            autocomplete="off"
            maxlength="20"
            data-test="food-barcode"
          />
          <BarcodeButton :disabled="lockFood" label="Scan the barcode into this field" @code="onScanned" @type="focusBarcode" />
        </div>
        <span v-for="m in err('barcode')" :key="m" class="field-error" data-test="food-barcode-error">{{ m }}</span>
      </div>

      <div class="field">
        <span class="label">Values are</span>
        <div class="row basis">
          <div class="row" role="radiogroup">
            <button type="button" class="btn" role="radio" :aria-checked="draft.basis === 'Per100g'" :class="{ active: draft.basis === 'Per100g' }" data-test="basis-per100g" @click="setBasis('Per100g')">
              per 100 g
            </button>
            <button type="button" class="btn" role="radio" :aria-checked="draft.basis === 'PerPortion'" :class="{ active: draft.basis === 'PerPortion' }" data-test="basis-perportion" @click="setBasis('PerPortion')">
              per portion
            </button>
          </div>
          <span v-if="recognitionEnabled" class="photo" data-test="photo-fill">
            <CameraButton :enabled="true" :label="PHOTO_LABEL" :disabled="photoBlocked || (!online && !photoReading)" @start="cancelPhoto" @photo="onPhoto" />
          </span>
        </div>
        <span v-if="recognitionEnabled && !online" class="muted small" data-test="photo-offline">Reading a label photo needs a connection.</span>
        <span v-if="photoReading" class="muted small" data-test="photo-reading">Reading the label… Tap the camera again to cancel.</span>
        <span v-if="photoError" class="field-error" data-test="photo-error">{{ photoError }}</span>
        <span v-for="m in err('basis')" :key="m" class="field-error">{{ m }}</span>
      </div>

      <div class="grid-2">
        <div v-for="n in NUTRIENTS" :key="n.key" class="field">
          <label :for="`food-${n.key}`">{{ n.label }}</label>
          <input
            :id="`food-${n.key}`"
            v-model="draft[n.key]"
            class="input"
            :class="{ invalid: err(n.key).length }"
            type="text"
            inputmode="decimal"
            autocomplete="off"
            :data-test="`food-${n.key}`"
          />
          <span v-if="n.key === 'kcal' && openFoodFacts?.kcalFromKj && !notInOff('kcal')" class="muted small" data-test="off-kcal-from-kj">worked out from kJ</span>
          <span v-if="notInOff(n.key)" class="muted small" :data-test="`off-missing-${n.key}`">not in Open Food Facts</span>
          <span v-for="m in err(n.key)" :key="m" class="field-error">{{ m }}</span>
        </div>
      </div>

      <div class="field">
        <label for="food-portion">Standard portion, g (optional)</label>
        <input id="food-portion" v-model="draft.standardPortionGrams" class="input" :class="{ invalid: err('standardPortionGrams').length }" type="text" inputmode="decimal" autocomplete="off" data-test="food-portion" />
        <span v-for="m in err('standardPortionGrams')" :key="m" class="field-error">{{ m }}</span>
      </div>

      <label class="checkbox">
        <input v-model="draft.isFavorite" type="checkbox" />
        Favourite
      </label>

      <div class="field portions">
        <span class="label">Named portions</span>
        <div v-for="(portion, index) in draft.portions" :key="index" class="portion">
          <div class="row">
            <input v-model="portion.name" class="input name" :class="{ invalid: err(`portions[${index}].name`).length }" type="text" maxlength="50" placeholder="Name, e.g. slice" :aria-label="`Portion ${index + 1} name`" />
            <input v-model="portion.gramsText" class="input grams" :class="{ invalid: err(`portions[${index}].grams`).length }" type="text" inputmode="decimal" placeholder="g" :aria-label="`Portion ${index + 1} grams`" />
            <button type="button" class="btn btn-icon btn-danger" :aria-label="`Remove portion ${index + 1}`" @click="removePortion(index)">✕</button>
          </div>
          <span v-for="m in [...err(`portions[${index}]`), ...err(`portions[${index}].name`), ...err(`portions[${index}].grams`), ...err(`portions[${index}].id`)]" :key="m" class="field-error">{{ m }}</span>
        </div>
        <button type="button" class="btn btn-small" @click="addPortion">Add portion</button>
      </div>
    </fieldset>

    <div v-if="mode === 'log'" class="field amount">
      <template v-if="portionOnly">
        <span class="label">Amount eaten, portions</span>
        <div class="row">
          <button
            v-for="f in FRACTIONS"
            :key="f.value"
            type="button"
            class="btn"
            :class="{ active: (draft.standardPortion ? 1 : draft.amountFraction) === f.value }"
            :data-test="`food-fraction-${f.value}`"
            :disabled="busy || draft.standardPortion"
            @click="chooseFraction(f.value)"
          >
            {{ f.label }}
          </button>
        </div>
        <input
          id="food-amount"
          :value="draft.standardPortion ? '1' : fractionText"
          class="input"
          :class="{ invalid: err('portionFraction').length }"
          type="text"
          inputmode="decimal"
          autocomplete="off"
          :disabled="busy || draft.standardPortion"
          data-test="food-amount"
          @input="onFractionInput(($event.target as HTMLInputElement).value)"
        />
        <span class="muted small">{{ portionText }}</span>
      </template>

      <template v-else>
        <label for="food-amount">Amount eaten, g</label>
        <input
          id="food-amount"
          :value="draft.standardPortion ? formatAmount(portionGramsValue ?? 0) : draft.amountGrams"
          class="input"
          :class="{ invalid: err('grams').length }"
          type="text"
          inputmode="decimal"
          autocomplete="off"
          :disabled="busy || draft.standardPortion"
          data-test="food-amount"
          @input="draft.amountGrams = ($event.target as HTMLInputElement).value"
        />
      </template>

      <label v-if="canUseStandardPortion" class="checkbox">
        <input
          type="checkbox"
          data-test="standard-portion"
          :checked="draft.standardPortion"
          :disabled="busy"
          @change="onStandardPortionChange(($event.target as HTMLInputElement).checked)"
        />
        Standard portion
      </label>

      <span v-for="m in [...err('grams'), ...err('portionFraction')]" :key="m" class="field-error">{{ m }}</span>
    </div>

    <slot />

    <button type="submit" class="btn btn-primary save" :disabled="saveDisabled" data-test="food-save">{{ saveLabel }}</button>
  </form>
</template>

<style scoped>
.food-form {
  padding: var(--space-2) 0;
}

.food-fields {
  margin: 0;
  padding: 0;
  border: none;
  min-width: 0;
}

.off-note {
  margin: 0 0 var(--space-3);
  padding: var(--space-2) var(--space-3);
  border-left: 3px solid var(--color-accent);
}

.barcode {
  flex-wrap: nowrap;
}

.barcode .input {
  flex: 1;
}

.basis {
  flex-wrap: nowrap;
  justify-content: space-between;
}

.small {
  font-size: var(--font-small);
}

.checkbox {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: var(--touch);
  margin-bottom: var(--space-3);
}

.checkbox input {
  width: 22px;
  height: 22px;
}

.portion {
  margin-bottom: var(--space-2);
}

.portion .row {
  flex-wrap: nowrap;
}

.portion .name {
  flex: 2;
}

.portion .grams {
  flex: 1;
}

.amount {
  padding-top: var(--space-3);
  border-top: 1px solid var(--color-border);
}

.save {
  width: 100%;
}
</style>
