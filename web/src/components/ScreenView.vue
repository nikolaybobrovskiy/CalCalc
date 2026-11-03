<script setup lang="ts">
import { RouterView, type RouteLocationNormalizedLoaded } from 'vue-router'

// An editor shows one item. Going from one item to another (Fix in the sync details while an
// editor is open) mounts a new editor, so it never saves the first item's form onto the second.
// Other screens keep their instance, as before.
function keyOf(route: RouteLocationNormalizedLoaded): string | undefined {
  return route.meta.oneItem ? route.path : undefined
}
</script>

<template>
  <RouterView v-slot="{ Component, route }">
    <component :is="Component" :key="keyOf(route)" />
  </RouterView>
</template>
