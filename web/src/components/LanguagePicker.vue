<script setup lang="ts">
import { preference, setLocale, t } from '@/locale'

function change(event: Event): void {
  setLocale((event.target as HTMLSelectElement).value)
}
</script>

<template>
  <label class="language-picker">
    <span class="muted">{{ t('Language') }}</span>
    <select class="input" :aria-label="t('Language')" :value="preference" data-test="language-picker" @change="change">
      <option value="auto">{{ t('Automatic (browser)') }}</option>
      <option value="en" lang="en">English</option>
      <option value="ru" lang="ru">Русский</option>
    </select>
  </label>
</template>

<style scoped>
.language-picker {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--font-small);
}

.language-picker select {
  width: auto;
  min-width: 0;
  max-width: 180px;
}
</style>
