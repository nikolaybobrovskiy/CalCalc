<script setup lang="ts">
import { t } from '@/locale'
import { onMounted, ref } from 'vue'

const model = defineModel<string>({ required: true })
const props = defineProps<{ autofocus?: boolean; placeholder?: string; disabled?: boolean }>()
const emit = defineEmits<{ enter: [] }>()

const input = ref<HTMLInputElement | null>(null)

function focus(): void {
  input.value?.focus()
}

function clear(): void {
  model.value = ''
  focus()
}

onMounted(() => {
  if (props.autofocus) {
    focus()
  }
})

defineExpose({ focus })
</script>

<template>
  <div class="search-box">
    <input
      ref="input"
      v-model="model"
      class="input"
      type="search"
      enterkeyhint="search"
      autocomplete="off"
      :placeholder="t(placeholder ?? 'Search foods')"
      :aria-label="t('Search foods')"
      :disabled="disabled"
      data-test="search-input"
      @keydown.enter="emit('enter')"
    />
    <button v-if="model && !disabled" type="button" class="btn btn-icon clear" :aria-label="t('Clear search')" @click="clear">✕</button>
    <!-- Camera icon goes here in stage 2. -->
    <slot name="camera" />
  </div>
</template>

<style scoped>
.search-box {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  border: 1px solid var(--color-border);
  border-radius: var(--radius);
  padding-right: var(--space-1);
  background: var(--color-bg);
}

.search-box:focus-within {
  outline: 2px solid var(--color-accent);
}

.input {
  border: none;
  outline: none;
}

.input:focus {
  outline: none;
}

/* The browser's own clear button would duplicate ours. */
.input::-webkit-search-cancel-button {
  display: none;
}

.clear {
  color: var(--color-muted);
}
</style>
