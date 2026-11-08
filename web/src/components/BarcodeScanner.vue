<script setup lang="ts">
import { t } from '@/locale'
import { onBeforeUnmount, onMounted, ref } from 'vue'
import {
  FRAME_INTERVAL_MS,
  grabFrame,
  HINT_AFTER_MS,
  NoCameraApiError,
  openCamera,
  SCANNER_MESSAGES as MESSAGES,
  stopStream,
  type BarcodeReader,
} from '@/lib/scanner'

// The full-screen barcode scanner (design: Barcodes, item 70): the live back camera with a frame to
// aim with, a read about every 200 ms of the middle of the picture, and Cancel, "Use a photo" and
// "Type it instead". The camera request comes from the tap that opened it (BarcodeButton), so this
// view gets the stream as a promise; "Try again" asks for the camera again in its own tap.
const props = defineProps<{ camera: Promise<MediaStream>; reader: Promise<BarcodeReader> }>()
const emit = defineEmits<{ code: [code: string]; cancel: []; type: [] }>()

type View =
  | { kind: 'starting' }
  | { kind: 'scanning' }
  | { kind: 'photo' }
  | { kind: 'reading' }
  | { kind: 'error'; message: string; canRetry: boolean }

const view = ref<View>({ kind: 'starting' })
const hint = ref(false)
const video = ref<HTMLVideoElement | null>(null)
const photoInput = ref<HTMLInputElement | null>(null)

let stream: MediaStream | null = null
/** Counts camera starts; a stream that arrives for an older start, or after the end, is stopped. */
let generation = 0
let done = false
let timer: ReturnType<typeof setInterval> | null = null
let hintTimer: ReturnType<typeof setTimeout> | null = null
let reading = false
/** True from "Use a photo" until the file input answers: the phone's camera hides the page meanwhile. */
let pickingPhoto = false
let loadedReader: BarcodeReader | null = null
let canvas: HTMLCanvasElement | null = null

function cameraMessage(error: unknown): { message: string; canRetry: boolean } {
  if (error instanceof NoCameraApiError) {
    return { message: MESSAGES.insecure, canRetry: false }
  }
  const name = error && typeof error === 'object' && 'name' in error ? String((error as { name: unknown }).name) : ''
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return { message: MESSAGES.denied, canRetry: true }
    case 'NotFoundError':
    case 'OverconstrainedError':
      return { message: MESSAGES.noCamera, canRetry: true }
    case 'NotReadableError':
      return { message: MESSAGES.inUse, canRetry: true }
    default:
      return { message: MESSAGES.cameraFailed, canRetry: true }
  }
}

/** Stops the camera, the frame loop and the hint timer. */
function stopCamera(): void {
  generation++
  if (timer !== null) {
    clearInterval(timer)
    timer = null
  }
  if (hintTimer !== null) {
    clearTimeout(hintTimer)
    hintTimer = null
  }
  stopStream(stream)
  stream = null
  if (video.value) {
    video.value.srcObject = null
  }
}

function showError(message: string, canRetry: boolean): void {
  stopCamera()
  if (!done) {
    view.value = { kind: 'error', message, canRetry }
  }
}

function start(camera: Promise<MediaStream>): void {
  stopCamera()
  pickingPhoto = false
  const mine = generation
  view.value = { kind: 'starting' }
  hint.value = false
  camera.then((s) => {
    if (done || mine !== generation) {
      stopStream(s)
      return
    }
    stream = s
    if (video.value) {
      video.value.srcObject = s
      try {
        void Promise.resolve(video.value.play()).catch(() => undefined)
      } catch {
        // autoplay starts it anyway
      }
    }
    view.value = { kind: 'scanning' }
    timer = setInterval(tick, FRAME_INTERVAL_MS)
    hintTimer = setTimeout(() => {
      hint.value = true
    }, HINT_AFTER_MS)
  }, (error: unknown) => {
    if (!done && mine === generation) {
      const { message, canRetry } = cameraMessage(error)
      showError(message, canRetry)
    }
  })
}

function tick(): void {
  if (reading || !loadedReader || !video.value || done) {
    return
  }
  canvas ??= document.createElement('canvas')
  const frame = grabFrame(video.value, canvas)
  if (!frame) {
    return
  }
  reading = true
  const mine = generation
  loadedReader.readFrame(frame).then((code) => {
    if (code && mine === generation) {
      finish(code)
    }
  }, () => undefined).finally(() => {
    reading = false
  })
}

function finish(code: string): void {
  if (done) {
    return
  }
  done = true
  stopCamera()
  try {
    navigator.vibrate?.(50)
  } catch {
    // no vibration here
  }
  emit('code', code)
}

function cancel(): void {
  done = true
  stopCamera()
  emit('cancel')
}

function typeInstead(): void {
  done = true
  stopCamera()
  emit('type')
}

/** "Try again": its own tap asks for the camera again. */
function retry(): void {
  start(openCamera())
}

function usePhoto(): void {
  // The phone's camera app needs the camera, so the live view lets it go.
  stopCamera()
  if (view.value.kind !== 'error') {
    view.value = { kind: 'photo' }
  }
  pickingPhoto = true
  photoInput.value?.click()
}

async function onPhoto(event: Event): Promise<void> {
  pickingPhoto = false
  const target = event.target as HTMLInputElement
  const file = target.files?.[0]
  target.value = ''
  if (!file || done) {
    return
  }
  view.value = { kind: 'reading' }
  let loaded: BarcodeReader
  try {
    loaded = await props.reader
  } catch {
    showError(MESSAGES.readerFailed, false)
    return
  }
  let code: string | null = null
  try {
    code = await loaded.readImage(file)
  } catch {
    code = null
  }
  if (done) {
    return
  }
  if (code) {
    finish(code)
  } else {
    showError(MESSAGES.noBarcodeInPhoto, true)
  }
}

function onVisibility(): void {
  if (done) {
    return
  }
  if (!document.hidden) {
    // Back from the phone's camera or photo picker: a chosen photo still arrives as `change`;
    // from now on hiding the page ends the scan again.
    pickingPhoto = false
    return
  }
  if (pickingPhoto) {
    // The phone's camera or photo picker covers the page; the photo comes back to this view.
    stopCamera()
  } else {
    cancel()
  }
}

onMounted(() => {
  document.addEventListener('visibilitychange', onVisibility)
  props.reader.then((r) => {
    loadedReader = r
  }, () => {
    showError(MESSAGES.readerFailed, false)
  })
  start(props.camera)
})

onBeforeUnmount(() => {
  done = true
  document.removeEventListener('visibilitychange', onVisibility)
  stopCamera()
})
</script>

<template>
  <div class="scanner" role="dialog" aria-modal="true" :aria-label="t('Scan a barcode')" data-test="barcode-scanner">
    <video ref="video" class="video" playsinline muted autoplay data-test="scanner-video" />
    <div v-if="view.kind === 'starting' || view.kind === 'scanning'" class="frame" aria-hidden="true" />
    <div class="panel">
      <p v-if="view.kind === 'starting'" class="text">{{ t('Starting the camera…') }}</p>
      <p v-else-if="view.kind === 'scanning'" class="text">{{ t(hint ? MESSAGES.hint : 'Point the camera at the barcode') }}</p>
      <p v-else-if="view.kind === 'reading'" class="text" role="status">{{ t('Reading the photo…') }}</p>
      <p v-else-if="view.kind === 'photo'" class="text">{{ t('Take or pick a photo of the barcode.') }}</p>
      <p v-else class="text error" role="alert" data-test="scanner-error">{{ t(view.message) }}</p>
      <div class="actions">
        <button v-if="(view.kind === 'error' && view.canRetry) || view.kind === 'photo'" type="button" class="btn" data-test="scanner-retry" @click="retry">{{ t('Try again') }}</button>
        <button type="button" class="btn" data-test="scanner-photo" @click="usePhoto">{{ t('Use a photo') }}</button>
        <button type="button" class="btn" data-test="scanner-type" @click="typeInstead">{{ t('Type it instead') }}</button>
        <button type="button" class="btn" data-test="scanner-cancel" @click="cancel">{{ t('Cancel') }}</button>
      </div>
    </div>
    <input
      ref="photoInput"
      class="file"
      type="file"
      accept="image/*"
      capture="environment"
      tabindex="-1"
      aria-hidden="true"
      data-test="scanner-photo-input"
      @change="onPhoto"
      @cancel="pickingPhoto = false"
    />
  </div>
</template>

<style scoped>
.scanner {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: flex;
  flex-direction: column;
  background: #000;
  color: #fff;
}

.video {
  flex: 1;
  min-height: 0;
  width: 100%;
  object-fit: cover;
}

.frame {
  position: absolute;
  left: 10%;
  right: 10%;
  top: 30%;
  height: 25%;
  border: 3px solid rgb(255 255 255 / 85%);
  border-radius: var(--radius);
  pointer-events: none;
}

.panel {
  padding: var(--space-3);
  padding-bottom: calc(var(--space-3) + env(safe-area-inset-bottom));
}

.text {
  margin: 0 0 var(--space-2);
}

.error {
  color: #ffb4a8;
}

.actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.file {
  display: none;
}
</style>
