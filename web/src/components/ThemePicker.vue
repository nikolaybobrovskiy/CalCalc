<script setup lang="ts">
import { t } from '@/locale'
import { setTheme, theme, themes } from '@/theme'

function change(event: Event): void {
  setTheme((event.target as HTMLSelectElement).value)
}
</script>

<template>
  <label class="theme-picker">
    <span class="muted">{{ t('Theme') }}</span>
    <select class="input" :aria-label="t('Theme')" :value="theme" @change="change">
      <option v-for="option in themes" :key="option.id" :value="option.id">{{ t(option.name) }}</option>
    </select>
  </label>
</template>

<style scoped>
.theme-picker {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-right: auto;
  font-size: var(--font-small);
}

.theme-picker select {
  width: auto;
  max-width: 160px;
}
</style>
