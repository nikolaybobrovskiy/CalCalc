<script setup lang="ts">
import { computed, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import DateSwitcher from '@/components/DateSwitcher.vue'
import Totals from '@/components/Totals.vue'
import EntryList from '@/components/EntryList.vue'
import SplitAddButton from '@/components/SplitAddButton.vue'
import { ApiError } from '@/api/client'
import { appSync } from '@/data/appSync'
import { deleteEntry } from '@/data/repo'
import { marksOf } from '@/data/syncStatus'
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
const marks = computed(() => marksOf(appSync.state, 'entry'))

function goTo(newDate: string): void {
  void router.push(newDate === todayLocal() ? { name: 'today' } : { name: 'day', params: { date: newDate } })
}

function openEntry(entry: EntryView): void {
  // The editor gets the entry itself; the date lets it reload the entry after a page refresh.
  const name = entry.kind === 'Quick' ? 'quick' : 'entry'
  void router.push({ name, params: { id: entry.id }, query: { date: entry.date }, state: { entry: JSON.stringify(entry) } })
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
      <SplitAddButton :to="{ name: 'add', query: { date } }" :quick-to="{ name: 'quick', query: { date } }" />
    </div>

    <p v-if="error" class="error-text">
      <!-- A day in the window comes from this device; an older one offline says "Not available offline". -->
      {{ error.message }}
      <button type="button" class="btn btn-small" @click="refresh">Retry</button>
    </p>
    <p v-else-if="loading && !day" class="muted">Loading…</p>
    <p v-else-if="day && day.entries.length === 0" class="muted">Nothing logged on this day.</p>

    <EntryList v-if="day" :entries="day.entries" :deleting="deleting" :marks="marks" @open="openEntry" @delete="remove" />
  </main>
</template>

<style scoped>
.add-row {
  margin-bottom: var(--space-3);
}
</style>
