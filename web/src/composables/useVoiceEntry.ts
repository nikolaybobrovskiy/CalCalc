import { computed, onBeforeUnmount, onMounted, ref, shallowRef, type Ref } from 'vue'
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRouter } from 'vue-router'
import { ApiError, entryText, getHealth } from '@/api/client'
import { appSync } from '@/data/appSync'
import { speechErrorMessage, speechRecognizer, SPEECH_LANG, transcriptOf, type SpeechRecognizer } from '@/lib/speech'

/**
 * The steps of a voice entry on the day screen (design item 77):
 * - `listening`: the browser records; `text` is the final part, `interim` the part that may change;
 * - `review`: the recognised text, editable, waiting for Send;
 * - `sending`: a sync, then the request to Hermes through the server;
 * - `error`: a message; `editable` when there is text to correct and send (after some speech or a
 *   failed request), which stays editable even when the field is cleared.
 */
export type VoiceState =
  | { kind: 'listening'; text: string; interim: string }
  | { kind: 'review'; text: string }
  | { kind: 'sending'; text: string; syncFailed: boolean }
  | { kind: 'error'; text: string; message: string; editable: boolean }

/** Shown when the pending changes could not be pushed before sending; the request still goes. */
export const SYNC_FAILED_NOTE = 'Sync failed: foods added on this device may not be found.'

/** The hint of the disabled button while offline. */
export const VOICE_OFFLINE = 'Voice entry needs a connection.'

/** The message for a failed request. */
export function voiceErrorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    return e.kind === 'unreachable' ? 'Server unreachable.' : e.message
  }
  return 'The text could not be turned into entries.'
}

/**
 * Voice entry on the day screen: the microphone button's state, speech recognition, and the
 * request. On an answer it opens the add screen for the day with the answer in the history state;
 * nothing is saved here. Cancel, or leaving the screen, stops everything and a late answer is dropped.
 */
export function useVoiceEntry(date: Ref<string>) {
  const router = useRouter()
  const state = shallowRef<VoiceState | null>(null)

  /** The server has Hermes and the MCP token; the button shows only then (and with the browser API). */
  const enabled = ref(false)
  const available = computed(() => enabled.value && speechRecognizer() !== null)
  const online = ref(typeof navigator === 'undefined' ? true : navigator.onLine)

  const healthController = new AbortController()
  let recognizer: SpeechRecognizer | null = null
  let request: AbortController | null = null
  /** Counts the voice entries begun; an event or answer of an older one changes nothing. */
  let run = 0
  let gone = false

  function onOnlineChange(): void {
    online.value = navigator.onLine
  }

  onMounted(async () => {
    window.addEventListener('online', onOnlineChange)
    window.addEventListener('offline', onOnlineChange)
    try {
      const health = await getHealth(healthController.signal)
      enabled.value = health.recognitionEnabled === true && health.voiceEntryEnabled === true
    } catch {
      // Offline or no answer: voice entry needs the server, so the button stays hidden.
    }
  })

  /** Starts recording. Called from the button's click, which Safari needs to allow the microphone. */
  function start(): void {
    const Recognizer = speechRecognizer()
    if (!Recognizer || !online.value || gone) {
      return
    }
    cancel()
    const mine = ++run
    const recognition = new Recognizer()
    recognizer = recognition
    recognition.lang = SPEECH_LANG
    recognition.continuous = false
    recognition.interimResults = true
    recognition.maxAlternatives = 1
    let failure: string | null = null
    recognition.onresult = (event) => {
      if (mine !== run) {
        return
      }
      const { final, interim } = transcriptOf(event)
      state.value = { kind: 'listening', text: final, interim }
    }
    recognition.onerror = (event) => {
      if (mine === run) {
        failure = speechErrorMessage(event.error)
      }
    }
    recognition.onend = () => {
      if (mine !== run) {
        return
      }
      recognizer = null
      const current = state.value
      const text = current?.kind === 'listening' ? `${current.text} ${current.interim}`.trim() : ''
      // An error is shown even after some speech; the text so far stays, to send or record again.
      if (failure) {
        state.value = { kind: 'error', text, message: failure, editable: text !== '' }
      } else if (!text) {
        state.value = { kind: 'error', text: '', message: speechErrorMessage('no-speech')!, editable: false }
      } else {
        state.value = { kind: 'review', text }
      }
    }
    state.value = { kind: 'listening', text: '', interim: '' }
    try {
      recognition.start()
    } catch {
      recognizer = null
      state.value = { kind: 'error', text: '', message: speechErrorMessage('')!, editable: false }
    }
  }

  /** Stop: the browser gives its last result, then the text waits for review. */
  function stop(): void {
    recognizer?.stop()
  }

  /** Cancel at any step: recording or the request stops, and nothing is kept. */
  function cancel(): void {
    run++
    recognizer?.abort()
    recognizer = null
    request?.abort()
    request = null
    state.value = null
  }

  /** Edits the text under review (or after an error). */
  function setText(text: string): void {
    const current = state.value
    if (current?.kind === 'review') {
      state.value = { kind: 'review', text }
    } else if (current?.kind === 'error' && current.editable) {
      state.value = { ...current, text }
    }
  }

  /** Pushes pending changes, then sends the text; on an answer the add screen opens with it. */
  async function send(): Promise<void> {
    const current = state.value
    const text = current && (current.kind === 'review' || current.kind === 'error') ? current.text.trim() : ''
    if (!text || gone) {
      return
    }
    const mine = ++run
    const controller = new AbortController()
    request = controller
    state.value = { kind: 'sending', text, syncFailed: false }
    // Foods created on this device must reach the server before Hermes searches there.
    await appSync.syncNow().catch(() => undefined)
    if (mine !== run) {
      return
    }
    if (appSync.state.lastError !== null) {
      state.value = { kind: 'sending', text, syncFailed: true }
    }
    try {
      const view = await entryText({ text, date: date.value }, controller.signal)
      if (mine !== run || controller.signal.aborted) {
        return
      }
      request = null
      state.value = null
      await router.push({ name: 'add', query: { date: date.value }, state: { voice: JSON.stringify(view) } })
    } catch (e) {
      if (mine !== run || controller.signal.aborted) {
        return
      }
      request = null
      state.value = { kind: 'error', text, message: voiceErrorMessage(e), editable: true }
    }
  }

  onBeforeUnmount(() => {
    gone = true
    healthController.abort()
    cancel()
    window.removeEventListener('online', onOnlineChange)
    window.removeEventListener('offline', onOnlineChange)
  })

  // Leaving the day screen (or going to another day) stops the voice entry as soon as the
  // navigation starts, so an answer that arrives while the next screen loads can't replace it.
  // The add screen opened by an answer passes here too, after the run has finished.
  onBeforeRouteLeave(() => {
    cancel()
  })
  onBeforeRouteUpdate((to, from) => {
    if (to.params.date !== from.params.date || to.name !== from.name) {
      cancel()
    }
  })

  return { state, available, online, start, stop, cancel, setText, send }
}
