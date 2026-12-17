<script setup lang="ts">
import { t } from '@/locale'
import { shallowRef } from 'vue'
import BarcodeScanner from './BarcodeScanner.vue'
import { loadReader, openCamera, savedCameraId, type BarcodeReader } from '@/lib/scanner'

// The barcode icon (design: Barcodes, item 70). Its tap asks for the camera before anything else
// (iPhone Safari allows the camera only as part of the tap), starts loading the reader at the same
// time, and opens the scanner with both. Emits the normalised code of the first good read.
withDefaults(defineProps<{ disabled?: boolean; label?: string; text?: string }>(), { disabled: false, label: 'Scan a barcode', text: '' })
/** `start`: the scanner opens (a running lookup can be dropped); `code`: the first good read. */
const emit = defineEmits<{ start: []; code: [code: string]; type: []; cancel: [] }>()

const open = shallowRef<{ cameraId: string; camera: Promise<MediaStream>; reader: Promise<BarcodeReader> } | null>(null)

function start(): void {
  // One scanner at a time: a second tap (or Enter) while it is open must not open the camera twice.
  if (open.value) {
    return
  }
  // No await before this call.
  const cameraId = savedCameraId()
  const camera = openCamera(cameraId)
  const reader = loadReader()
  // The scanner handles both outcomes; these keep a failure from being reported as unhandled.
  camera.catch(() => undefined)
  reader.catch(() => undefined)
  open.value = { cameraId, camera, reader }
  emit('start')
}

function onCode(code: string): void {
  open.value = null
  emit('code', code)
}

function onCancel(): void {
  open.value = null
  emit('cancel')
}

function onType(): void {
  open.value = null
  emit('type')
}
</script>

<template>
  <button type="button" class="btn" :class="text ? 'btn-small' : 'btn-icon'" :aria-label="t(label)" :disabled="disabled || open !== null" data-test="barcode-button" @click="start">
    {{ t(text || '▥') }}
  </button>
  <BarcodeScanner v-if="open" v-bind="open" @code="onCode" @cancel="onCancel" @type="onType" />
</template>
