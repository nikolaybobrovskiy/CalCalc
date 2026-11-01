<script setup lang="ts">
import { computed, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import DateSwitcher from '@/components/DateSwitcher.vue'
import Totals from '@/components/Totals.vue'
import EntryList from '@/components/EntryList.vue'
import { deleteEntry, ApiError } from '@/api/client'
import type { EntryView } from '@/api/types'
import { useDay } from '@/composables/useDay'
import { useToasts } from '@/composables/useToasts'
import { isValidDate, todayLocal } from '@/lib/date'

const route = useRoute()
const router = useRouter()
const { show } = useToasts()

const date = computed(() => {
  const param = route.params.date
  return typeof param === 'string' && isValidDate(param) ? param : todayLocal()
})

const { day, loading, error, refresh } = useDay(date)
const deleting = ref<string | null>(null)

function goTo(newDate: string): void {
  void router.push(newDate === todayLocal() ? { name: 'today' } : { name: 'day', params: { date: newDate } })
}

function openEntry(entry: EntryView): void {
  // The editor gets the entry itself; the date lets it reload the entry after a page refresh.
  void router.push({ name: 'entry', params: { id: entry.id }, query: { date: entry.date }, state: { entry: JSON.stringify(entry) } })
}

async function remove(entry: EntryView): Promise<void> {
  deleting.value = entry.id
  try {
    await deleteEntry(entry.id)
    show(`Deleted ${entry.foodName}`)
  } catch (e) {
    show(e instanceof ApiError ? `Not deleted: ${e.message}` : 'Not deleted')
  } finally {
    deleting.value = null
    await refresh()
  }
}
</script>

<template>
  <main class="page">
    <DateSwitcher :date="date" @change="goTo" />
    <Totals :totals="day?.totals ?? null" />

    <div class="add-row">
      <RouterLink class="btn btn-primary add" :to="{ name: 'add', query: { date } }" data-test="add-button">+ Add</RouterLink>
    </div>

    <p v-if="error" class="error-text">
      {{ error.kind === 'unreachable' ? 'Server unreachable.' : error.message }}
      <button type="button" class="btn btn-small" @click="refresh">Retry</button>
    </p>
    <p v-else-if="loading && !day" class="muted">Loading…</p>
    <p v-else-if="day && day.entries.length === 0" class="muted">Nothing logged on this day.</p>

    <EntryList v-if="day" :entries="day.entries" :deleting="deleting" @open="openEntry" @delete="remove" />
  </main>
</template>

<style scoped>
.add-row {
  margin-bottom: var(--space-3);
}

.add {
  width: 100%;
}
</style>
