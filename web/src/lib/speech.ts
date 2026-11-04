// Browser speech recognition for voice entry (design item 77): Safari's webkitSpeechRecognition or
// the standard SpeechRecognition. Both need the network (Safari and Chrome send the audio to their
// own service) and a page served over HTTPS (or localhost).

/** The part of a recognition result the app reads. */
interface SpeechAlternative {
  transcript: string
}

interface SpeechResult {
  readonly isFinal: boolean
  readonly length: number
  [index: number]: SpeechAlternative
}

interface SpeechResultList {
  readonly length: number
  [index: number]: SpeechResult
}

export interface SpeechResultEvent {
  readonly results: SpeechResultList
}

export interface SpeechErrorEvent {
  readonly error: string
}

/** The part of the browser's recognition object the app uses. */
export interface SpeechRecognizer {
  lang: string
  continuous: boolean
  interimResults: boolean
  maxAlternatives: number
  onresult: ((event: SpeechResultEvent) => void) | null
  onerror: ((event: SpeechErrorEvent) => void) | null
  onend: (() => void) | null
  /** Recording began; Safari in an installed app may never send it (or anything else). */
  onstart?: (() => void) | null
  onaudiostart?: (() => void) | null
  start: () => void
  stop: () => void
  abort: () => void
}

export type SpeechRecognizerConstructor = new () => SpeechRecognizer

/** The language the text is recognised in. The app has no locale setting; the user speaks Russian. */
export const SPEECH_LANG = 'ru-RU'

/** The browser's recognition constructor, or null when it has none. */
export function speechRecognizer(): SpeechRecognizerConstructor | null {
  if (typeof window === 'undefined') {
    return null
  }
  const w = window as unknown as { SpeechRecognition?: SpeechRecognizerConstructor; webkitSpeechRecognition?: SpeechRecognizerConstructor }
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null
}

/** The text so far: final parts, then the interim part that may still change. */
export function transcriptOf(event: SpeechResultEvent): { final: string; interim: string } {
  const final: string[] = []
  const interim: string[] = []
  for (let i = 0; i < event.results.length; i++) {
    const result = event.results[i]
    const text = result.length > 0 ? result[0].transcript : ''
    ;(result.isFinal ? final : interim).push(text)
  }
  // Browsers differ in whether a part starts with a space; the parts are joined with one.
  const join = (parts: string[]) => parts.join(' ').replace(/\s+/g, ' ').trim()
  return { final: join(final), interim: join(interim) }
}

/** How long recording may show no sign of life (start, audio or a result) before it is given up. */
export const SPEECH_START_TIMEOUT_MS = 5000

/** How long Stop waits for the browser to end before the text so far is taken as it is. */
export const SPEECH_STOP_TIMEOUT_MS = 1500

/** Shown when recording never started; the text box stays open for typing or keyboard dictation. */
export const SPEECH_NOT_STARTED =
  "Speech recognition didn't start. On iPhone it may not work in the installed app: type what you ate below, or use the keyboard's microphone."

/** The message for a recognition error; null for `aborted`, which only follows Cancel. */
export function speechErrorMessage(error: string): string | null {
  switch (error) {
    case 'aborted':
      return null
    case 'not-allowed':
    case 'service-not-allowed':
      return 'Microphone or speech recognition is not allowed. Allow them for this site in the browser settings, then try again.'
    case 'no-speech':
      return 'No speech was heard. Try again.'
    case 'audio-capture':
      return 'No microphone was found.'
    case 'network':
      return 'Speech recognition needs a connection.'
    default:
      return 'Speech recognition failed. Try again.'
  }
}
