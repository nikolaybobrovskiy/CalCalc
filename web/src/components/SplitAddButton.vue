<script setup lang="ts">
import { t } from '@/locale'
import type { RouteLocationRaw } from 'vue-router'

/** "+ Add" with a same-height quick entry button on its right: one tap to either form. */
defineProps<{ to: RouteLocationRaw; quickTo: RouteLocationRaw }>()
</script>

<template>
  <div class="split">
    <RouterLink class="btn btn-primary main" :to="to" data-test="add-button">{{ t('+ Add') }}</RouterLink>
    <RouterLink
      class="btn btn-primary quick"
      :to="quickTo"
      :aria-label="t('Quick entry (kcal only)')"
      :title="t('Quick entry (kcal only)')"
      data-test="quick-entry-button"
    >
      <span aria-hidden="true">⚡&#xFE0E;</span>
    </RouterLink>
  </div>
</template>

<style scoped>
.split {
  display: flex;
}

.main {
  flex: 1;
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
}

.quick {
  min-width: var(--touch);
  padding: 0;
  border-left-color: var(--color-accent-fg);
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
}
</style>
