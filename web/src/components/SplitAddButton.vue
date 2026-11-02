<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import type { RouteLocationRaw } from 'vue-router'

defineProps<{ to: RouteLocationRaw; quickTo: RouteLocationRaw }>()

const open = ref(false)
const root = ref<HTMLElement | null>(null)
const toggle = ref<HTMLButtonElement | null>(null)

function close(): void {
  open.value = false
}

function onDocumentClick(event: MouseEvent): void {
  if (open.value && root.value && !root.value.contains(event.target as Node)) {
    close()
  }
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && open.value) {
    close()
    toggle.value?.focus()
  }
}

onMounted(() => {
  document.addEventListener('click', onDocumentClick)
  document.addEventListener('keydown', onKeydown)
})

onBeforeUnmount(() => {
  document.removeEventListener('click', onDocumentClick)
  document.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <div ref="root" class="split">
    <RouterLink class="btn btn-primary main" :to="to" data-test="add-button">+ Add</RouterLink>
    <button
      ref="toggle"
      type="button"
      class="btn btn-primary more"
      aria-label="More ways to add"
      aria-haspopup="menu"
      :aria-expanded="open"
      data-test="add-menu-toggle"
      @click="open = !open"
    >
      <span aria-hidden="true">▾</span>
    </button>
    <div v-if="open" class="menu" role="menu" data-test="add-menu">
      <RouterLink class="item" role="menuitem" :to="quickTo" data-test="quick-entry-item" @click="close">Quick entry (kcal only)</RouterLink>
    </div>
  </div>
</template>

<style scoped>
.split {
  position: relative;
  display: flex;
}

.main {
  flex: 1;
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
}

.more {
  min-width: var(--touch);
  padding: 0;
  border-left-color: var(--color-accent-fg);
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
}

.menu {
  position: absolute;
  top: 100%;
  right: 0;
  z-index: 10;
  min-width: 100%;
  margin-top: var(--space-1, 4px);
  border: 1px solid var(--color-border);
  border-radius: var(--radius);
  background: var(--color-surface);
  box-shadow: 0 4px 12px rgb(0 0 0 / 0.15);
}

.item {
  display: flex;
  align-items: center;
  min-height: var(--touch);
  padding: 0 var(--space-4);
  color: var(--color-text);
  text-decoration: none;
  white-space: nowrap;
}
</style>
