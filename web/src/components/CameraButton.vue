<script setup lang="ts">
import { t } from '@/locale'
import { ref } from 'vue'

// The camera icon in the search field (design item 53) and on the food form (item 74): the phone
// opens its camera, a desktop browser its file picker. Hidden when label recognition is not configured.
withDefaults(defineProps<{ enabled: boolean; disabled?: boolean; label?: string }>(), { label: 'Read a label photo' })
/** `start`: the tap that opens the camera or file picker; `photo`: the picked photo. */
const emit = defineEmits<{ start: []; photo: [file: File] }>()

const input = ref<HTMLInputElement | null>(null)

function open(): void {
  emit('start')
  input.value?.click()
}

function onChange(event: Event): void {
  const target = event.target as HTMLInputElement
  const file = target.files?.[0]
  // Cleared so that the same photo can be picked again after an error.
  target.value = ''
  if (file) {
    emit('photo', file)
  }
}
</script>

<template>
  <template v-if="enabled">
    <button type="button" class="btn btn-icon" :aria-label="t(label)" :title="t(label)" :disabled="disabled" data-test="camera-button" @click="open">📷</button>
    <input
      ref="input"
      class="file"
      type="file"
      accept="image/*"
      capture="environment"
      tabindex="-1"
      aria-hidden="true"
      data-test="camera-input"
      @change="onChange"
    />
  </template>
</template>

<style scoped>
.file {
  display: none;
}
</style>
