<script setup lang="ts">
import { computed } from 'vue'
import LoginView from '@/views/LoginView.vue'
import { request } from '@/api/client'
import { announceSessionChange, session } from '@/session'
import { useRegisterSW } from 'virtual:pwa-register/vue'
import ScreenView from '@/components/ScreenView.vue'
import SyncStatus from '@/components/SyncStatus.vue'
import ThemePicker from '@/components/ThemePicker.vue'
import { useToasts } from '@/composables/useToasts'
import { hasUnsavedChanges } from '@/composables/useUnsavedChanges'
import { appSync } from '@/data/appSync'

const { toasts, dismiss } = useToasts()
async function logout(): Promise<void> {
  await session.drain()
  localStorage.removeItem('calcalc.account')
  announceSessionChange()
  try {
    await request('POST', '/api/auth/logout')
    announceSessionChange()
    await session.invalidate()
  } catch (error) {
    session.state.error = error instanceof Error ? error.message : 'Sign out failed.'
    session.state.ready = true
  }
}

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
    <header class="app-bar">
      <ThemePicker />
      <template v-if="session.state.ready && session.state.user">
        <span>{{ session.state.user.username }}</span>
        <RouterLink v-if="session.canAdmin()" to="/admin" class="btn">Users</RouterLink>
        <button type="button" class="btn" @click="logout">Sign out</button>
        <SyncStatus v-if="!session.state.offline" :engine="appSync" />
      </template>
    </header>
    <p v-if="!session.state.ready" class="page" role="status">Verifying session…</p>
    <LoginView v-else-if="!session.state.user" />
    <template v-else>
      <p v-if="session.state.offline" class="page" role="status">Offline account: {{ session.state.user.username }}. Administration is unavailable until verified online.</p>
      <ScreenView />
    </template>
    <div v-if="session.state.ready && session.state.user" class="toasts" aria-live="polite">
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

.app-bar {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
  /* viewport-fit=cover: keep the status below the notch / status bar of the phone. */
  padding: calc(var(--space-2) + env(safe-area-inset-top)) var(--space-4) 0;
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
