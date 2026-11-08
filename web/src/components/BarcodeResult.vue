<script setup lang="ts">
import { t } from '@/locale'
import BarcodeButton from './BarcodeButton.vue'

// Shown in place of the search results while a barcode is looked up in Open Food Facts, and when
// it isn't found or can't be looked up (design: Barcodes, lookup flow). Nothing here saves.
export type BarcodeState =
  | { kind: 'looking'; code: string }
  | { kind: 'offline' | 'not_found' | 'disabled' | 'rate_limited' | 'failed' | 'server_unreachable'; code: string }
  | { kind: 'error'; code: string; message: string }

const props = defineProps<{ state: BarcodeState; disabled?: boolean }>()
const emit = defineEmits<{ cancel: []; create: [code: string]; retry: [code: string]; scanned: [code: string]; typeInstead: [] }>()

function message(state: BarcodeState): string {
  switch (state.kind) {
    case 'offline':
      return 'Not in your foods. Looking it up in Open Food Facts needs a connection.'
    case 'not_found':
      return 'Not found in Open Food Facts'
    case 'disabled':
      return 'Open Food Facts lookup is off'
    case 'rate_limited':
      return 'Too many lookups; try again in a minute'
    case 'failed':
      return "Open Food Facts didn't answer"
    case 'server_unreachable':
      return "The server can't be reached"
    case 'error':
      return state.message
    default:
      return ''
  }
}

const canRetry = (kind: BarcodeState['kind']): boolean => kind === 'rate_limited' || kind === 'failed' || kind === 'server_unreachable'
const canScanAgain = (kind: BarcodeState['kind']): boolean => kind !== 'failed' && kind !== 'server_unreachable'
</script>

<template>
  <section class="barcode-result" data-test="barcode-result">
    <p v-if="props.state.kind === 'looking'" class="row" role="status">
      <span class="spinner" aria-hidden="true" />
      <span>{{ t('Looking up {code} in Open Food Facts…', { code: props.state.code }) }}</span>
      <button type="button" class="btn btn-small" data-test="barcode-cancel" @click="emit('cancel')">{{ t('Cancel') }}</button>
    </p>
    <template v-else>
      <p class="message" role="alert" data-test="barcode-message">{{ t(message(props.state)) }}</p>
      <p class="muted small">{{ t('Barcode {code}', { code: props.state.code }) }}</p>
      <div class="row">
        <button v-if="canRetry(props.state.kind)" type="button" class="btn btn-small" :disabled="disabled" data-test="barcode-retry" @click="emit('retry', props.state.code)">{{ t('Retry') }}</button>
        <button type="button" class="btn btn-small" :disabled="disabled" data-test="barcode-create-food" @click="emit('create', props.state.code)">{{ t('Create food with this barcode') }}</button>
        <!-- Shown only when no lookup runs, so nothing needs dropping when it starts. -->
        <BarcodeButton v-if="canScanAgain(props.state.kind)" :disabled="disabled" :text="t('Scan again')" :label="t('Scan again')" @code="emit('scanned', $event)" @type="emit('typeInstead')" />
      </div>
    </template>
  </section>
</template>

<style scoped>
.barcode-result {
  margin-top: var(--space-2);
}

.row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.message {
  margin-bottom: var(--space-1);
}

.small {
  font-size: var(--font-small);
}
</style>
