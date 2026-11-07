<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { ApiError, request } from '@/api/client'
import { announceSessionChange, session, type AuthUser } from '@/session'
const users = ref<AuthUser[]>([])
const passwords = ref<Record<string, string>>({})
const username = ref('')
const password = ref('')
const isAdmin = ref(false)
const busy = ref(false)
const error = ref('')
const message = ref('')
function failure(cause: unknown): void {
  error.value = cause instanceof ApiError ? [...Object.values(cause.fieldErrors).flat(), cause.message].join(' ') : cause instanceof Error ? cause.message : 'Request failed.'
}
async function load(): Promise<void> { users.value = (await request<AuthUser[]>('GET', '/api/admin/users')).data }
async function run(work: () => Promise<void>): Promise<void> {
  if (busy.value || !session.canAdmin()) return
  busy.value = true
  error.value = ''
  message.value = ''
  try { await work(); await load(); message.value = 'Saved.' } catch (cause) { failure(cause) }
  finally { busy.value = false }
}
async function create(): Promise<void> {
  await run(async () => {
    await request<AuthUser>('POST', '/api/admin/users', { username: username.value, password: password.value, isAdmin: isAdmin.value })
    password.value = ''
    username.value = ''
    isAdmin.value = false
  })
}
async function save(user: AuthUser): Promise<void> {
  await run(async () => {
    await request<AuthUser>('PUT', `/api/admin/users/${encodeURIComponent(user.id)}`, { username: user.username, isAdmin: user.isAdmin, isEnabled: user.isEnabled })
    if (user.id === session.state.user?.id) { announceSessionChange(); await session.invalidate() }
  })
}
async function reset(user: AuthUser): Promise<void> {
  await run(async () => {
    await request('POST', `/api/admin/users/${encodeURIComponent(user.id)}/password`, { password: passwords.value[user.id] ?? '' })
    passwords.value[user.id] = ''
    if (user.id === session.state.user?.id) { announceSessionChange(); await session.invalidate() }
  })
}
onMounted(async () => {
  if (!session.canAdmin()) return
  busy.value = true
  try { await load() } catch (cause) { failure(cause) } finally { busy.value = false }
})
</script>
<template>
  <main class="page">
    <RouterLink to="/" class="btn">Back to log</RouterLink>
    <h1>User management</h1>
    <p v-if="!session.canAdmin()" role="status">Administration requires an online verified administrator.</p>
    <template v-else>
      <p v-if="error" role="alert" class="error">{{ error }}</p>
      <p v-if="message" role="status">{{ message }}</p>
      <h2>Create account</h2>
      <form data-create class="account-form" @submit.prevent="create">
        <label for="create-username">Username</label>
        <input id="create-username" v-model="username" autocomplete="off" required :disabled="busy">
        <label for="create-password">Initial password (12–128 characters)</label>
        <input id="create-password" v-model="password" type="password" autocomplete="new-password" minlength="12" maxlength="128" required :disabled="busy">
        <label><input v-model="isAdmin" type="checkbox" :disabled="busy"> Administrator</label>
        <button class="btn btn-primary" :disabled="busy">Create account</button>
      </form>
      <h2>Accounts</h2>
      <p v-if="busy" role="status">Loading…</p>
      <section v-for="user in users" :key="user.id" class="account">
        <h3>{{ user.username }} — {{ user.isEnabled ? 'Enabled' : 'Disabled' }}</h3>
        <form :data-edit="user.id" class="account-form" @submit.prevent="save(user)">
          <label :for="`username-${user.id}`">Username</label>
          <input :id="`username-${user.id}`" v-model="user.username" autocomplete="off" required :disabled="busy">
          <label :for="`admin-${user.id}`"><input :id="`admin-${user.id}`" v-model="user.isAdmin" type="checkbox" :disabled="busy"> Administrator</label>
          <label :for="`enabled-${user.id}`"><input :id="`enabled-${user.id}`" v-model="user.isEnabled" type="checkbox" :disabled="busy"> Enabled</label>
          <button class="btn" :disabled="busy">Save account</button>
        </form>
        <form :data-password="user.id" class="account-form" @submit.prevent="reset(user)">
          <label :for="`password-${user.id}`">New password for {{ user.username }} (12–128 characters)</label>
          <input :id="`password-${user.id}`" v-model="passwords[user.id]" type="password" autocomplete="new-password" minlength="12" maxlength="128" required :disabled="busy">
          <button class="btn" :disabled="busy">Reset password</button>
        </form>
      </section>
    </template>
  </main>
</template>
<style scoped>
.account-form { display: grid; gap: var(--space-3); }
.account { border-top: 1px solid var(--color-border); margin-top: var(--space-5); padding-top: var(--space-3); }
input:not([type=checkbox]) { width: 100%; min-height: var(--touch); font: inherit; }
label { min-height: var(--touch); display: flex; align-items: center; gap: var(--space-2); }
.error { color: var(--color-danger); }
</style>
