<script setup lang="ts">
import { t } from '@/locale'
import { nextTick, ref, watch } from 'vue'
import { SYNC_FAILED_NOTE, type VoiceState } from '@/composables/useVoiceEntry'

/**
 * The voice entry panel under the day screen's add buttons (design item 77): the live text while
 * recording with Stop and Cancel, the recognised text to check and edit with Send, the wait for
 * the answer with Cancel, and errors.
 */
const props = defineProps<{ state: VoiceState; online: boolean }>()
const emit = defineEmits<{ stop: []; cancel: []; send: []; text: [text: string]; retry: [] }>()

const textarea = ref<HTMLTextAreaElement | null>(null)
watch(() => props.state.kind, (kind) => {
  if (kind === 'review') {
    void nextTick(() => textarea.value?.focus())
  }
}, { immediate: true })
</script>

<template>
  <section class="voice" aria-live="polite" data-test="voice-panel">
    <template v-if="state.kind === 'listening'">
      <p class="label"><span class="dot" aria-hidden="true"></span> {{ t('Listening… say what you ate and how much.') }}</p>
      <p class="live" data-test="voice-live">
        {{ state.text }}<span v-if="state.interim" class="muted">{{ state.text ? " " : "" }}{{ state.interim }}</span>
      </p>
      <div class="row">
        <button type="button" class="btn btn-primary" data-test="voice-stop" @click="emit('stop')">{{ t('Stop') }}</button>
        <button type="button" class="btn" data-test="voice-cancel" @click="emit('cancel')">{{ t('Cancel') }}</button>
      </div>
    </template>

    <template v-else-if="state.kind === 'sending'">
      <p class="label">{{ t('Finding your foods…') }}</p>
      <p class="live">{{ state.text }}</p>
      <p v-if="state.syncFailed" class="muted small" data-test="voice-sync-failed">{{ t(SYNC_FAILED_NOTE) }}</p>
      <div class="row">
        <button type="button" class="btn" data-test="voice-cancel" @click="emit('cancel')">{{ t('Cancel') }}</button>
      </div>
    </template>

    <template v-else>
      <p v-if="state.kind === 'error'" class="error-text" data-test="voice-error">{{ t(state.message) }}</p>
      <template v-if="state.kind === 'review' || state.editable">
        <label class="label" for="voice-text">{{ t('What you said (check, then send)') }}</label>
        <textarea
          id="voice-text"
          ref="textarea"
          class="input"
          rows="3"
          :value="state.text"
          data-test="voice-text"
          @input="emit('text', ($event.target as HTMLTextAreaElement).value)"
        ></textarea>
        <p class="muted small">{{ t('Only your own foods are used; nothing is saved until you save.') }}</p>
      </template>
      <div class="row">
        <button
          v-if="state.kind === 'review' || state.editable"
          type="button"
          class="btn btn-primary"
          :disabled="!state.text.trim() || !online"
          data-test="voice-send"
          @click="emit('send')"
        >
          {{ t('Send') }}
        </button>
        <button v-if="state.kind === 'error'" type="button" class="btn" :disabled="!online" data-test="voice-retry" @click="emit('retry')">{{ t('Record again') }}</button>
        <button type="button" class="btn" data-test="voice-cancel" @click="emit('cancel')">{{ t('Cancel') }}</button>
      </div>
    </template>
  </section>
</template>

<style scoped>
.voice {
  margin-bottom: var(--space-3);
  padding: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius);
  background: var(--color-surface);
}

.label {
  display: block;
  font-weight: 600;
  margin-bottom: var(--space-2);
}

.live {
  min-height: 1.5em;
  margin-bottom: var(--space-2);
}

.row {
  display: flex;
  gap: var(--space-2);
  flex-wrap: wrap;
}

textarea {
  width: 100%;
  margin-bottom: var(--space-2);
}

.small {
  font-size: var(--font-small);
}

.dot {
  display: inline-block;
  width: 0.6em;
  height: 0.6em;
  border-radius: 50%;
  background: var(--color-danger);
}
</style>
