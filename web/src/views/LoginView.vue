<script setup lang="ts">
import { t } from '@/locale'
import { ref } from 'vue'
import { ApiError, request } from '@/api/client'
import { announceSessionChange, session, type AuthUser } from '@/session'
const username = ref('')
const password = ref('')
const busy = ref(false)
const error = ref<string[]>([])
async function login(): Promise<void> {
  if (busy.value) return
  busy.value = true
  error.value = []
  try {
    announceSessionChange()
    await request<AuthUser>('POST', '/api/auth/login', { username: username.value, password: password.value })
    password.value = ''
    announceSessionChange()
    await session.invalidate()
  } catch (cause) {
    error.value = cause instanceof ApiError ? [...Object.values(cause.fieldErrors).flat(), cause.message] : ['Sign in failed. Please try again.']
  } finally { busy.value = false }
}
</script>
<template>
  <main class="page">
    <h1>{{ t('Sign in to CalCalc') }}</h1>
    <p>{{ t('Use the account provided by your administrator.') }}</p>
    <p v-if="error.length || session.state.error" role="alert" class="error">{{ error.length ? error.map(message => t(message)).join(' ') : t(session.state.error || '') }}</p>
    <form class="auth-form" @submit.prevent="login">
      <label for="login-username">{{ t('Username') }}</label>
      <input id="login-username" v-model="username" name="username" autocomplete="username" required :disabled="busy">
      <label for="login-password">{{ t('Password') }}</label>
      <input id="login-password" v-model="password" name="password" type="password" autocomplete="current-password" required maxlength="128" :disabled="busy">
      <button class="btn btn-primary" :disabled="busy">{{ t(busy ? 'Signing in…' : 'Sign in') }}</button>
    </form>
  </main>
</template>
<style scoped>
.auth-form { display: grid; gap: var(--space-3); }
input { width: 100%; min-height: var(--touch); font: inherit; }
.error { color: var(--color-danger); }
</style>
