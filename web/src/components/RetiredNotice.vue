<script setup lang="ts">
import { t } from '@/locale'
// Shown on a screen whose form was given up when the user left it. If that leave does not
// finish (the next screen fails to load, or the navigation is cancelled), the old form stays
// closed; reloading the page is the way to continue.
import { RETIRED_NOTICE } from '@/lib/leaveWarning'

function reload(): void {
  window.location.reload()
}
</script>

<template>
  <p class="retired" role="status" data-test="retired-notice">
    <span>{{ t(RETIRED_NOTICE) }}</span>
    <button type="button" class="btn btn-small" data-test="retired-reload" @click="reload">{{ t('Reload') }}</button>
  </p>
</template>

<style scoped>
.retired {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  margin: var(--space-2) 0;
}
</style>
