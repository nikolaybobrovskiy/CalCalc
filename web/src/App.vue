<script setup lang="ts">
import { computed } from 'vue'
import { useRegisterSW } from 'virtual:pwa-register/vue'
import { useToasts } from '@/composables/useToasts'
import { hasUnsavedChanges } from '@/composables/useUnsavedChanges'

const { toasts, dismiss } = useToasts()

// registerType 'prompt': a new service worker waits until the user chooses to reload.
const { needRefresh, updateServiceWorker } = useRegisterSW()

// Shown only when no form has unsaved changes, so reloading never loses input.
const showUpdate = computed(() => needRefresh.value && !hasUnsavedChanges.value)
</script>

<template>
  <div class="app">
    <div v-if="showUpdate" class="update-banner" role="status">
      <span>New version available</span>
      <button type="button" class="btn btn-small" @click="updateServiceWorker(true)">Reload</button>
    </div>
    <RouterView />
    <div class="toasts" aria-live="polite">
      <button v-for="toast in toasts" :key="toast.id" type="button" class="toast" @click="dismiss(toast.id)">
        {{ toast.message }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.update-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  background: var(--color-accent-soft);
  border-bottom: 1px solid var(--color-border);
}

.toasts {
  position: fixed;
  left: 50%;
  bottom: calc(var(--space-4) + env(safe-area-inset-bottom));
  transform: translateX(-50%);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  width: min(90vw, 480px);
  z-index: 10;
}

.toast {
  min-height: var(--touch);
  padding: var(--space-2) var(--space-3);
  border: none;
  border-radius: var(--radius);
  background: var(--color-toast-bg);
  color: var(--color-toast-fg);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
</style>
