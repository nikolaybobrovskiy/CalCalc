<script setup lang="ts">
import { t } from '@/locale'
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { AuthUser } from '@/session'
import ThemePicker from '@/components/ThemePicker.vue'
import LanguagePicker from '@/components/LanguagePicker.vue'

const props = defineProps<{ user: AuthUser | null; canAdmin: boolean }>()
const emit = defineEmits<{ signOut: [] }>()
const open = ref(false)
const root = ref<HTMLElement | null>(null)
const trigger = ref<HTMLButtonElement | null>(null)
function close(restoreFocus = false): void {
  open.value = false
  if (restoreFocus) trigger.value?.focus()
}
function outsidePointer(event: PointerEvent): void {
  if (root.value && !root.value.contains(event.target as Node)) close()
}
function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && open.value) { event.preventDefault(); close(true) }
}
function onFocusout(event: FocusEvent): void {
  if (root.value && !root.value.contains(event.relatedTarget as Node | null)) close()
}
watch(() => [props.user?.id, props.user?.username, props.canAdmin], () => close())
onMounted(() => {
  document.addEventListener('pointerdown', outsidePointer)
  document.addEventListener('keydown', onKeydown)
})
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', outsidePointer)
  document.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <div ref="root" class="app-menu" @focusout="onFocusout">
    <button ref="trigger" type="button" class="menu-trigger" data-test="app-menu-trigger" :aria-label="t('Open menu')" aria-controls="app-menu-panel" :aria-expanded="open" @click="open = !open">
      <span aria-hidden="true" class="hamburger"><i></i><i></i><i></i></span>
    </button>
    <section v-if="open" id="app-menu-panel" class="menu-panel" data-test="app-menu-panel" :aria-label="t('Application menu')">
      <span v-if="user" class="username">{{ user.username }}</span>
      <ThemePicker />
      <LanguagePicker />
      <RouterLink v-if="user" to="/goal" class="btn" data-test="app-menu-goal" @click="close()">{{ t('Calorie plan') }}</RouterLink>
      <RouterLink v-if="user && canAdmin" to="/admin" class="btn" @click="close()">{{ t('Users') }}</RouterLink>
      <button v-if="user" type="button" class="btn" data-test="app-menu-signout" @click="emit('signOut')">{{ t('Sign out') }}</button>
    </section>
  </div>
</template>

<style scoped>
.app-menu {
  position: relative;
  margin-right: auto;
}

.menu-trigger {
  width: var(--touch);
  height: var(--touch);
  display: grid;
  place-items: center;
  border: 1px solid var(--color-border);
  border-radius: var(--radius);
  background: var(--color-surface);
  color: var(--color-text);
  cursor: pointer;
}

.hamburger {
  display: grid;
  gap: 4px;
}

.hamburger i {
  width: 20px;
  height: 2px;
  display: block;
  background: currentColor;
}

.menu-panel {
  position: absolute;
  z-index: 20;
  top: calc(100% + var(--space-2));
  left: 0;
  width: min(280px, calc(100vw - 2 * var(--space-4)));
  padding: var(--space-3);
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius);
  background: var(--color-bg);
  box-shadow: 0 4px 16px rgb(0 0 0 / 15%);
}

.username {
  overflow-wrap: anywhere;
}
</style>
