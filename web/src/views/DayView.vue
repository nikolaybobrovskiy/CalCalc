<script setup lang="ts">
import { t } from '@/locale'
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import DateSwitcher from '@/components/DateSwitcher.vue'
import Totals from '@/components/Totals.vue'
import WeeklyGoal from '@/components/WeeklyGoal.vue'
import EntryList from '@/components/EntryList.vue'
import SplitAddButton from '@/components/SplitAddButton.vue'
import VoicePanel from '@/components/VoicePanel.vue'
import { ApiError } from '@/api/client'
import { appSync } from '@/data/appSync'
import { localAccountId } from '@/data/db'
import { deleteEntry } from '@/data/repo'
import { marksOf } from '@/data/syncStatus'
import type { EntryView } from '@/api/types'
import { useDay } from '@/composables/useDay'
import { useToasts } from '@/composables/useToasts'
import { useVoiceEntry, VOICE_OFFLINE } from '@/composables/useVoiceEntry'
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
const voice = useVoiceEntry(date)
const voiceState = voice.state
const voiceOnline = voice.online
const voiceAvailable = voice.available

// Another day drops a voice entry that was meant for this one.
watch(date, () => voice.cancel())

function goTo(newDate: string): void {
  void router.push(newDate === todayLocal() ? { name: 'today' } : { name: 'day', params: { date: newDate } })
}

function openEntry(entry: EntryView): void {
  // The editor gets the entry itself; the date lets it reload the entry after a page refresh.
  const name = entry.kind === 'Quick' ? 'quick' : 'entry'
  void router.push({ name, params: { id: entry.id }, query: { date: entry.date }, state: { calcalcUserId: localAccountId(), entry: JSON.stringify(entry) } })
}

async function remove(entry: EntryView): Promise<void> {
  deleting.value = entry.id
  try {
    await deleteEntry(entry.id)
    show(`Deleted ${entry.foodName}`)
  } catch (e) {
    show(e instanceof ApiError ? () => t('Not deleted: {error}', { error: t(e.message) }) : 'Not deleted')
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
    <WeeklyGoal :balance="error ? null : day?.calorieGoal" @changed="refresh" />

    <div class="add-row">
      <SplitAddButton :to="{ name: 'add', query: { date } }" :quick-to="{ name: 'quick', query: { date } }" />
      <button
        v-if="voiceAvailable"
        type="button"
        class="btn btn-primary voice-button"
        :class="{ active: voiceState?.kind === 'listening' }"
        :aria-label="t('Add by voice')"
        :title="t(voiceOnline ? 'Add by voice' : VOICE_OFFLINE)"
        :aria-describedby="voiceOnline ? undefined : 'voice-offline'"
        :disabled="!voiceOnline || voiceState?.kind === 'sending'"
        data-test="voice-button"
        @click="voiceState?.kind === 'listening' ? voice.stop() : voice.start()"
      >
        <span aria-hidden="true">🎤&#xFE0E;</span>
      </button>
    </div>
    <p v-if="voiceAvailable && !voiceOnline" id="voice-offline" class="muted voice-offline" data-test="voice-offline">{{ t(VOICE_OFFLINE) }}</p>
    <VoicePanel
      v-if="voiceState"
      :state="voiceState"
      :online="voiceOnline"
      @stop="voice.stop"
      @cancel="voice.cancel"
      @send="voice.send"
      @text="voice.setText"
      @retry="voice.start"
    />

    <p v-if="error" class="error-text">
      <!-- A day in the window comes from this device; an older one offline says "Not available offline". -->
      {{ t(error.message) }}
      <button type="button" class="btn btn-small" @click="refresh">{{ t('Retry') }}</button>
    </p>
    <p v-else-if="loading && !day" class="muted">{{ t('Loading…') }}</p>
    <p v-else-if="day && day.entries.length === 0" class="muted">{{ t('Nothing logged on this day.') }}</p>

    <EntryList v-if="day" :entries="day.entries" :deleting="deleting" :marks="marks" @open="openEntry" @delete="remove" />
  </main>
</template>

<style scoped>
.add-row {
  display: flex;
  gap: var(--space-2);
  margin-bottom: var(--space-3);
}

.add-row > :first-child {
  flex: 1;
}

.voice-button {
  min-width: var(--touch);
  padding: 0;
}

.voice-offline {
  margin-top: calc(-1 * var(--space-2));
  margin-bottom: var(--space-3);
}
</style>
