// Voice entry on the day screen (design item 77): the microphone button's visibility and offline
// state, live text from a mocked SpeechRecognition, errors, the sync before the request, the edited
// text sent, the answer handed to the add screen, and Cancel and a late answer dropped.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { h, type Component } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { ApiError } from '@/api/client'
import type { DayView as Day, EntryTextView, HealthView } from '@/api/types'
import { SYNC_FAILED_NOTE, VOICE_OFFLINE } from '@/composables/useVoiceEntry'
import { localAccountId, selectLocalAccount } from '@/data/db'
import { setLocale } from '@/locale'
import DayView from './DayView.vue'

const api = vi.hoisted(() => ({ getHealth: vi.fn(), entryText: vi.fn() }))
const repo = vi.hoisted(() => ({ getDay: vi.fn() }))
const sync = vi.hoisted(() => ({
  order: [] as string[],
  appSync: { state: { lastError: null as string | null, marks: {} }, syncNow: vi.fn() },
}))

vi.mock('@/api/client', async (importOriginal) => ({ ...await importOriginal<typeof import('@/api/client')>(), ...api }))
vi.mock('@/data/repo', async (importOriginal) => ({ ...await importOriginal<typeof import('@/data/repo')>(), ...repo }))
vi.mock('@/data/appSync', () => ({ appSync: sync.appSync }))

const DATE = '2026-10-28'

/** Stands in for Safari's webkitSpeechRecognition; the test drives its events. */
class FakeRecognition {
  static instances: FakeRecognition[] = []
  lang = ''
  continuous = true
  interimResults = false
  maxAlternatives = 0
  onresult: ((event: unknown) => void) | null = null
  onerror: ((event: { error: string }) => void) | null = null
  onend: (() => void) | null = null
  onstart: (() => void) | null = null
  onaudiostart: (() => void) | null = null
  start = vi.fn()
  stop = vi.fn()
  abort = vi.fn()

  constructor() {
    FakeRecognition.instances.push(this)
  }

  /** One result per part; `final` parts are settled, the others may still change. */
  result(...parts: { text: string; final: boolean }[]): void {
    const results = parts.map((p) => Object.assign([{ transcript: p.text }], { isFinal: p.final }))
    this.onresult?.({ results })
  }

  error(error: string): void {
    this.onerror?.({ error })
  }

  end(): void {
    this.onend?.()
  }
}

const ANSWER: EntryTextView = {
  correlationId: 'c1',
  items: [{
    spokenName: 'кефир', foodUid: 'f-1', name: 'Кефир 2,5%', manufacturerName: null, basis: 'Per100g', standardPortionGrams: null,
    grams: 250, portionFraction: null, mlAsGrams: true, totals: { kcal: 132.5, protein: 7.3, fat: 6.3, carbs: 10 },
  }],
  notFound: [],
}

const AddStub: Component = { render: () => h('p', 'add screen') }
let router: Router
let wrapper: VueWrapper

function health(change: Partial<HealthView> = {}): HealthView {
  return { status: 'ok', apiVersion: 4, database: 'ok', recognitionEnabled: true, openFoodFactsEnabled: true, voiceEntryEnabled: true, ...change }
}

async function open(change: Partial<HealthView> = {}): Promise<void> {
  api.getHealth.mockResolvedValue(health(change))
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'today', component: DayView },
      { path: '/day/:date', name: 'day', component: DayView },
      { path: '/add', name: 'add', component: AddStub },
      { path: '/quick', name: 'quick', component: AddStub },
    ],
  })
  await router.push({ name: 'day', params: { date: DATE } })
  wrapper = mount(RouterView, { global: { plugins: [router] }, attachTo: document.body })
  await flushPromises()
}

function setOnline(value: boolean): void {
  Object.defineProperty(navigator, 'onLine', { value, configurable: true })
  window.dispatchEvent(new Event(value ? 'online' : 'offline'))
}

const button = () => wrapper.find('[data-test="voice-button"]')
const recognition = () => FakeRecognition.instances.at(-1)!

/** Taps the microphone, says the text and ends; the text then waits for review. */
async function say(text: string): Promise<void> {
  await button().trigger('click')
  recognition().result({ text, final: true })
  recognition().end()
  await flushPromises()
}

beforeEach(() => {
  setLocale('en')
  FakeRecognition.instances = []
  vi.stubGlobal('webkitSpeechRecognition', FakeRecognition)
  setOnline(true)
  const day: Day = { date: DATE, totals: { kcal: 0, protein: 0, fat: 0, carbs: 0 }, entries: [] }
  repo.getDay.mockResolvedValue(day)
  sync.order = []
  sync.appSync.state.lastError = null
  sync.appSync.syncNow.mockImplementation(async () => {
    sync.order.push('sync')
  })
  api.entryText.mockReset()
})

afterEach(() => {
  wrapper?.unmount()
  setLocale('en')
  vi.unstubAllGlobals()
})

describe('voice entry button', () => {
  it('shows next to the add buttons when the browser and the server have it', async () => {
    await open()

    expect(button().exists()).toBe(true)
    expect(button().attributes('aria-label')).toBe('Add by voice')
    expect(button().attributes('disabled')).toBeUndefined()
    expect(wrapper.find('.add-row [data-test="quick-entry-button"]').exists()).toBe(true)
  })

  it('is hidden without the speech recognition API', async () => {
    vi.stubGlobal('webkitSpeechRecognition', undefined)
    await open()

    expect(button().exists()).toBe(false)
  })

  it('is hidden when recognition or voice entry is off on the server', async () => {
    await open({ recognitionEnabled: false })
    expect(button().exists()).toBe(false)
    wrapper.unmount()

    await open({ voiceEntryEnabled: false })
    expect(button().exists()).toBe(false)
  })

  it('is disabled with a hint while offline', async () => {
    await open()
    setOnline(false)
    await flushPromises()

    expect(button().attributes('disabled')).toBeDefined()
    expect(button().attributes('title')).toBe(VOICE_OFFLINE)
    expect(wrapper.find('[data-test="voice-offline"]').text()).toBe(VOICE_OFFLINE)
  })
})

describe('recording', () => {
  it('records in the selected language and shows the interim and final text live', async () => {
    await open()
    await button().trigger('click')

    expect(recognition().start).toHaveBeenCalledOnce()
    expect(recognition().lang).toBe('en-US')
    expect(recognition().interimResults).toBe(true)

    recognition().result({ text: 'творог', final: false })
    await flushPromises()
    expect(wrapper.find('[data-test="voice-live"]').text()).toBe('творог')

    recognition().result({ text: 'творог 200 грамм', final: true }, { text: 'и кефир', final: false })
    await flushPromises()
    expect(wrapper.find('[data-test="voice-live"]').text()).toBe('творог 200 грамм и кефир')

    await wrapper.find('[data-test="voice-stop"]').trigger('click')
    expect(recognition().stop).toHaveBeenCalledOnce()
    recognition().result({ text: 'творог 200 грамм', final: true }, { text: 'и стакан кефира', final: true })
    recognition().end()
    await flushPromises()

    const text = wrapper.find('[data-test="voice-text"]').element as HTMLTextAreaElement
    expect(text.value).toBe('творог 200 грамм и стакан кефира')
  })

  it('uses Russian for a recording started after switching the app language', async () => {
    await open()
    setLocale('ru')
    await button().trigger('click')
    expect(recognition().lang).toBe('ru-RU')
  })

  it('says so when the microphone is not allowed', async () => {
    await open()
    await button().trigger('click')
    recognition().error('not-allowed')
    recognition().end()
    await flushPromises()

    expect(wrapper.find('[data-test="voice-error"]').text()).toContain('not allowed')
    expect(wrapper.find('[data-test="voice-send"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="voice-retry"]').exists()).toBe(true)
  })

  it('says so when nothing was heard or the network failed', async () => {
    await open()
    await button().trigger('click')
    recognition().error('no-speech')
    recognition().end()
    await flushPromises()
    expect(wrapper.find('[data-test="voice-error"]').text()).toBe('No speech was heard. Try again.')

    await wrapper.find('[data-test="voice-retry"]').trigger('click')
    recognition().error('network')
    recognition().end()
    await flushPromises()
    expect(wrapper.find('[data-test="voice-error"]').text()).toBe('Speech recognition needs a connection.')
  })

  it('shows an error after some speech and keeps the text so far', async () => {
    await open()
    await button().trigger('click')
    recognition().result({ text: 'кефир', final: false })
    recognition().error('network')
    recognition().end()
    await flushPromises()

    expect(wrapper.find('[data-test="voice-error"]').text()).toBe('Speech recognition needs a connection.')
    expect((wrapper.find('[data-test="voice-text"]').element as HTMLTextAreaElement).value).toBe('кефир')
    expect(wrapper.find('[data-test="voice-retry"]').exists()).toBe(true)
  })

  it('Cancel while recording stops it and keeps nothing', async () => {
    await open()
    await button().trigger('click')
    recognition().result({ text: 'творог', final: false })
    await flushPromises()

    await wrapper.find('[data-test="voice-cancel"]').trigger('click')
    // The browser's end after the abort changes nothing.
    recognition().end()
    await flushPromises()

    expect(recognition().abort).toHaveBeenCalledOnce()
    expect(wrapper.find('[data-test="voice-panel"]').exists()).toBe(false)
    expect(api.entryText).not.toHaveBeenCalled()
  })
})

describe('when the browser does not cooperate', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('Cancel closes the panel even when abort throws', async () => {
    await open()
    await button().trigger('click')
    recognition().abort.mockImplementation(() => {
      throw new Error('InvalidStateError')
    })

    await wrapper.find('[data-test="voice-cancel"]').trigger('click')
    await flushPromises()

    expect(wrapper.find('[data-test="voice-panel"]').exists()).toBe(false)
  })

  it('Stop takes the text so far when the browser never ends', async () => {
    await open()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await button().trigger('click')
    recognition().onstart?.()
    recognition().result({ text: 'творог 200 грамм', final: false })
    await flushPromises()

    await wrapper.find('[data-test="voice-stop"]').trigger('click')
    vi.advanceTimersByTime(1500)
    await flushPromises()

    expect((wrapper.find('[data-test="voice-text"]').element as HTMLTextAreaElement).value).toBe('творог 200 грамм')
  })

  it('opens the text box when recording never starts, and the typed text can be sent', async () => {
    api.entryText.mockReturnValue(new Promise(() => {}))
    await open()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await button().trigger('click')
    expect(wrapper.find('[data-test="voice-live"]').exists()).toBe(true)

    vi.advanceTimersByTime(5000)
    await flushPromises()

    expect(recognition().abort).toHaveBeenCalledOnce()
    expect(wrapper.find('[data-test="voice-error"]').text()).toContain("didn't start")
    await wrapper.find('[data-test="voice-text"]').setValue('кефир 250 мл')
    await wrapper.find('[data-test="voice-send"]').trigger('click')
    await flushPromises()
    expect(api.entryText).toHaveBeenCalledOnce()
    expect(api.entryText.mock.calls[0][0]).toMatchObject({ text: 'кефир 250 мл' })
  })

  it('does not give up while the browser is recording', async () => {
    await open()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await button().trigger('click')
    recognition().onaudiostart?.()

    vi.advanceTimersByTime(10000)
    await flushPromises()

    expect(recognition().abort).not.toHaveBeenCalled()
    expect(wrapper.find('[data-test="voice-live"]').exists()).toBe(true)
  })
})

describe('sending', () => {
  it.each(['sync', 'request'])('does not transfer an old account answer across an account change during %s', async (stage) => {
    let release: () => void = () => {}
    const pending = new Promise<void>((resolve) => { release = resolve })
    if (stage === 'sync') sync.appSync.syncNow.mockImplementation(() => pending)
    api.entryText.mockImplementation(async () => {
      if (stage === 'request') await pending
      return ANSWER
    })
    await open()
    await say('private meal')
    await wrapper.find('[data-test="voice-send"]').trigger('click')
    await flushPromises()
    await selectLocalAccount({ id: '00000000-0000-4000-8000-000000000002', isLegacyOwner: false })
    release()
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('day')
    expect(router.options.history.state.voice).toBeUndefined()
    if (stage === 'sync') expect(api.entryText).not.toHaveBeenCalled()
  })

  it('syncs first, sends the edited text for the day and opens the add screen with the answer', async () => {
    api.entryText.mockImplementation(async () => {
      sync.order.push('request')
      return ANSWER
    })
    await open()
    await say('кефир 250 мл')

    await wrapper.find('[data-test="voice-text"]').setValue('кефир 250 мл и хлеб')
    await wrapper.find('[data-test="voice-send"]').trigger('click')
    await flushPromises()

    expect(sync.order).toEqual(['sync', 'request'])
    expect(api.entryText).toHaveBeenCalledWith({ text: 'кефир 250 мл и хлеб', date: DATE }, expect.any(AbortSignal))
    expect(router.currentRoute.value.name).toBe('add')
    expect(router.currentRoute.value.query.date).toBe(DATE)
    expect(JSON.parse((router.options.history.state as { voice: string }).voice)).toEqual(ANSWER)
    expect(router.options.history.state.calcalcUserId).toBe(localAccountId())
  })

  it('still sends when the sync failed, and says so', async () => {
    let answer: (view: EntryTextView) => void = () => {}
    api.entryText.mockImplementation(() => new Promise<EntryTextView>((resolve) => { answer = resolve }))
    sync.appSync.syncNow.mockImplementation(async () => {
      sync.appSync.state.lastError = 'Server unreachable.'
    })
    await open()
    await say('кефир 250 мл')

    await wrapper.find('[data-test="voice-send"]').trigger('click')
    await flushPromises()

    expect(wrapper.find('[data-test="voice-sync-failed"]').text()).toBe(SYNC_FAILED_NOTE)
    expect(api.entryText).toHaveBeenCalledOnce()
    answer(ANSWER)
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('add')
  })

  it('shows the server error and keeps the text for another try', async () => {
    api.entryText.mockRejectedValue(new ApiError('server', 'Hermes did not answer in time.', 504, {}, 'timeout'))
    await open()
    await say('кефир 250 мл')

    await wrapper.find('[data-test="voice-send"]').trigger('click')
    await flushPromises()

    expect(wrapper.find('[data-test="voice-error"]').text()).toBe('Hermes did not answer in time.')
    expect((wrapper.find('[data-test="voice-text"]').element as HTMLTextAreaElement).value).toBe('кефир 250 мл')
    expect(router.currentRoute.value.name).toBe('day')

    // Clearing the text to rewrite it keeps the field; Send waits for text.
    await wrapper.find('[data-test="voice-text"]').setValue('')
    expect(wrapper.find('[data-test="voice-text"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="voice-send"]').attributes('disabled')).toBeDefined()
    api.entryText.mockResolvedValue(ANSWER)
    await wrapper.find('[data-test="voice-text"]').setValue('кефир 200 мл')
    await wrapper.find('[data-test="voice-send"]').trigger('click')
    await flushPromises()
    expect(api.entryText).toHaveBeenLastCalledWith({ text: 'кефир 200 мл', date: DATE }, expect.any(AbortSignal))
    expect(router.currentRoute.value.name).toBe('add')
  })

  it('Cancel while waiting drops the late answer', async () => {
    let answer: (view: EntryTextView) => void = () => {}
    let signal: AbortSignal | undefined
    api.entryText.mockImplementation((_body: unknown, s: AbortSignal) => {
      signal = s
      return new Promise<EntryTextView>((resolve) => { answer = resolve })
    })
    await open()
    await say('кефир 250 мл')
    await wrapper.find('[data-test="voice-send"]').trigger('click')
    await flushPromises()

    await wrapper.find('[data-test="voice-cancel"]').trigger('click')
    answer(ANSWER)
    await flushPromises()

    expect(signal?.aborted).toBe(true)
    expect(router.currentRoute.value.name).toBe('day')
    expect(wrapper.find('[data-test="voice-panel"]').exists()).toBe(false)
  })

  it('leaving the day screen drops the late answer', async () => {
    let answer: (view: EntryTextView) => void = () => {}
    api.entryText.mockImplementation(() => new Promise<EntryTextView>((resolve) => { answer = resolve }))
    await open()
    await say('кефир 250 мл')
    await wrapper.find('[data-test="voice-send"]').trigger('click')
    await flushPromises()

    await router.push({ name: 'quick' })
    answer(ANSWER)
    await flushPromises()

    expect(router.currentRoute.value.name).toBe('quick')
  })

  it('an answer that arrives while the next screen still loads does not replace it', async () => {
    let answer: (view: EntryTextView) => void = () => {}
    let signal: AbortSignal | undefined
    api.entryText.mockImplementation((_body: unknown, s: AbortSignal) => {
      signal = s
      return new Promise<EntryTextView>((resolve) => { answer = resolve })
    })
    let release: () => void = () => {}
    await open()
    router.addRoute({ path: '/slow', name: 'slow', component: () => new Promise<Component>((resolve) => { release = () => resolve(AddStub) }) })
    await say('кефир 250 мл')
    await wrapper.find('[data-test="voice-send"]').trigger('click')
    await flushPromises()

    const leaving = router.push({ name: 'slow' })
    await flushPromises()
    answer(ANSWER)
    await flushPromises()
    release()
    await leaving
    await flushPromises()

    expect(signal?.aborted).toBe(true)
    expect(router.currentRoute.value.name).toBe('slow')
  })
})
