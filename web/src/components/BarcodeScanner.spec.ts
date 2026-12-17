// The scanner view and its button (design item 70): camera errors, the camera request in the tap,
// stopping the camera, "Use a photo" and the hint. The camera, the frame grab and zxing-wasm are
// faked; nothing is decoded and no camera is opened.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import BarcodeButton from './BarcodeButton.vue'
import BarcodeScanner from './BarcodeScanner.vue'
import { locale } from '@/locale'
import { SCANNER_MESSAGES, type BarcodeReader } from '@/lib/scanner'

const scanner = vi.hoisted(() => ({
  loadReader: vi.fn(),
  grabFrame: vi.fn(),
}))
vi.mock('@/lib/scanner', async (importOriginal) => ({ ...await importOriginal<typeof import('@/lib/scanner')>(), ...scanner }))

const FRAME = { width: 4, height: 2, data: new Uint8ClampedArray(32) } as unknown as ImageData

function fakeStream(deviceId = ''): { stream: MediaStream; stop: ReturnType<typeof vi.fn> } {
  const stop = vi.fn()
  const track = { stop, getSettings: () => ({ deviceId }) }
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream
  return { stream, stop }
}

const cameraKey = 'calcalc.barcodeCameraId'
const cameras = [
  { kind: 'videoinput', deviceId: 'wide', label: 'Back Camera' },
  { kind: 'audioinput', deviceId: 'mic', label: 'Microphone' },
  { kind: 'videoinput', deviceId: 'ultra', label: 'Ultra Wide' },
]

function listDevices(devices = cameras) {
  const enumerateDevices = vi.fn(async () => devices)
  Object.assign(navigator.mediaDevices, { enumerateDevices })
  return enumerateDevices
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

async function openScanner() {
  const wrapper = mount(BarcodeButton, { attachTo: document.body })
  await wrapper.get('[data-test="barcode-button"]').trigger('click')
  await flushPromises()
  return wrapper
}

function fakeReader(frameCode: string | null = null, imageCode: string | null = null): BarcodeReader & { readFrame: ReturnType<typeof vi.fn>; readImage: ReturnType<typeof vi.fn> } {
  return { readFrame: vi.fn(async () => frameCode), readImage: vi.fn(async () => imageCode) }
}

function cameraError(name: string): Promise<MediaStream> {
  const error = new Error(name)
  error.name = name
  return Promise.reject(error)
}

function mountScanner(camera: Promise<MediaStream>, reader: Promise<BarcodeReader> = Promise.resolve(fakeReader())) {
  camera.catch(() => undefined)
  reader.catch(() => undefined)
  return mount(BarcodeScanner, { props: { camera, reader }, attachTo: document.body })
}

let getUserMedia: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  getUserMedia = vi.fn(async () => fakeStream().stream)
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true })
  scanner.grabFrame.mockReturnValue(FRAME)
  scanner.loadReader.mockResolvedValue(fakeReader())
})

afterEach(() => {
  vi.restoreAllMocks()
  locale.value = 'en'
  localStorage.removeItem(cameraKey)
  vi.useRealTimers()
  document.body.innerHTML = ''
})

describe('BarcodeScanner', () => {
  it('offers video inputs after permission, then opens the chosen camera directly on the next tap', async () => {
    const enumerate = listDevices()
    const initial = fakeStream('wide')
    const chosen = fakeStream('ultra')
    const permission = deferred<MediaStream>()
    getUserMedia.mockReturnValueOnce(permission.promise)
      .mockResolvedValueOnce(chosen.stream).mockResolvedValueOnce(fakeStream('ultra').stream)
    const reader = fakeReader('4600605012345')
    scanner.loadReader.mockResolvedValueOnce(reader)
    const first = mount(BarcodeButton, { attachTo: document.body })
    await first.get('[data-test="barcode-button"]').trigger('click')
    expect(enumerate).not.toHaveBeenCalled()
    permission.resolve(initial.stream)
    await flushPromises()

    const choices = first.findAll('[data-test="scanner-camera-option"]')
    expect(choices.map(button => button.text())).toEqual(['Back Camera', 'Ultra Wide'])
    await vi.advanceTimersByTimeAsync(400)
    expect(reader.readFrame).not.toHaveBeenCalled()
    expect(localStorage.getItem(cameraKey)).toBeNull()
    await choices[1].trigger('click')
    await flushPromises()
    expect(initial.stop.mock.invocationCallOrder[0]).toBeLessThan(getUserMedia.mock.invocationCallOrder[1])
    const request = { audio: false, video: expect.objectContaining({ deviceId: { exact: 'ultra' } }) }
    expect(getUserMedia).toHaveBeenNthCalledWith(2, request)
    expect(getUserMedia.mock.calls[1][0].video).not.toHaveProperty('facingMode')
    expect(localStorage.getItem(cameraKey)).toBe('ultra')
    await vi.advanceTimersByTimeAsync(200)
    expect(first.emitted('code')).toEqual([['4600605012345']])
    expect(chosen.stop).toHaveBeenCalledOnce()
    first.unmount()

    const next = mount(BarcodeButton, { attachTo: document.body })
    ;(next.get('[data-test="barcode-button"]').element as HTMLButtonElement).click()
    expect(getUserMedia).toHaveBeenNthCalledWith(3, request)
    await flushPromises()
    expect(next.find('[data-test="scanner-camera-option"]').exists()).toBe(false)
    expect(next.get('[data-test="scanner-change-camera"]').text()).toBe('Change camera')
    next.unmount()
  })

  it('scans on the saved camera without waiting for the list and discards a pending read when switching', async () => {
    localStorage.setItem(cameraKey, 'wide')
    const list = deferred<typeof cameras>()
    listDevices().mockReturnValueOnce(list.promise)
    const first = fakeStream('wide')
    const second = fakeStream('ultra')
    const pending = deferred<string | null>()
    const reader = fakeReader('3017624010701')
    reader.readFrame.mockReturnValueOnce(pending.promise)
    scanner.loadReader.mockResolvedValueOnce(reader)
    getUserMedia.mockResolvedValueOnce(first.stream).mockResolvedValueOnce(second.stream)
    const wrapper = await openScanner()
    await vi.advanceTimersByTimeAsync(200)
    expect(reader.readFrame).toHaveBeenCalledOnce()
    list.resolve(cameras)
    await flushPromises()
    await wrapper.get('[data-test="scanner-change-camera"]').trigger('click')
    expect(first.stop).toHaveBeenCalledOnce()
    const options = wrapper.findAll('[data-test="scanner-camera-option"]')
    expect(options[0].attributes('aria-pressed')).toBe('true')
    await options[1].trigger('click')
    await flushPromises()
    expect(localStorage.getItem(cameraKey)).toBe('ultra')
    expect(getUserMedia.mock.calls[1][0].video.deviceId).toEqual({ exact: 'ultra' })
    pending.resolve('4600605012345')
    await flushPromises()
    expect(wrapper.emitted('code')).toBeUndefined()
    await vi.advanceTimersByTimeAsync(200)
    expect(wrapper.emitted('code')).toEqual([['3017624010701']])
    expect(second.stop).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it('distinguishes cameras with missing or identical names, without showing IDs', async () => {
    listDevices([cameras[0], cameras[0], cameras[1], { ...cameras[0], deviceId: '' },
      { ...cameras[0], deviceId: 'other' }, { ...cameras[2], label: '  ' }])
    const wrapper = await openScanner()
    const labels = () => wrapper.findAll('[data-test="scanner-camera-option"]').map(option => option.text())
    expect(labels()).toEqual(['Back Camera (1)', 'Back Camera (2)', 'Camera 3'])
    locale.value = 'ru'
    await flushPromises()
    expect(labels()).toEqual(['Back Camera (1)', 'Back Camera (2)', 'Камера 3'])
    expect(wrapper.text()).toContain('Выберите камеру')
    await wrapper.findAll('[data-test="scanner-camera-option"]')[1].trigger('click')
    await flushPromises()
    expect(getUserMedia.mock.calls[1][0].video.deviceId).toEqual({ exact: 'other' })
    expect(wrapper.get('[data-test="scanner-change-camera"]').text()).toBe('Сменить камеру')
    wrapper.unmount()
  })

  it.each(['single', 'hidden', 'unavailable'])('uses the original stream if the camera list is %s', async mode => {
    const original = fakeStream('wide')
    getUserMedia.mockResolvedValueOnce(original.stream)
    if (mode === 'single') listDevices([cameras[0], cameras[1]])
    if (mode === 'hidden') listDevices([{ ...cameras[0], deviceId: '' }])
    if (mode === 'unavailable') listDevices().mockRejectedValueOnce(new Error('Unavailable'))
    const wrapper = await openScanner()
    expect(wrapper.find('[data-test="scanner-camera-option"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="scanner-change-camera"]').exists()).toBe(false)
    expect((wrapper.get('video').element as HTMLVideoElement).srcObject).toBe(original.stream)
    expect(getUserMedia).toHaveBeenCalledOnce()
    expect(original.stop).not.toHaveBeenCalled()
    wrapper.unmount()
    expect(original.stop).toHaveBeenCalledOnce()
  })

  it('can select a camera when this browser blocks storage', async () => {
    listDevices()
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('Blocked') })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Blocked') })
    const wrapper = await openScanner()
    await wrapper.findAll('[data-test="scanner-camera-option"]')[1].trigger('click')
    await flushPromises()
    expect(getUserMedia.mock.calls[1][0].video.deviceId).toEqual({ exact: 'ultra' })
    expect(wrapper.find('[data-test="scanner-change-camera"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('does not open a picker over the photo flow when discovery finishes late', async () => {
    const list = deferred<typeof cameras>()
    listDevices().mockReturnValueOnce(list.promise)
    const initial = fakeStream('wide')
    getUserMedia.mockResolvedValueOnce(initial.stream)
    const wrapper = await openScanner()
    await wrapper.get('[data-test="scanner-photo"]').trigger('click')
    expect(initial.stop).toHaveBeenCalledOnce()
    list.resolve(cameras)
    await flushPromises()
    expect(wrapper.find('[data-test="scanner-camera-option"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="scanner-retry"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('stops a late replacement without changing the remembered camera on cancel', async () => {
    localStorage.setItem(cameraKey, 'wide')
    listDevices()
    const pending = deferred<MediaStream>()
    const late = fakeStream('ultra')
    getUserMedia.mockResolvedValueOnce(fakeStream('wide').stream).mockReturnValueOnce(pending.promise)
    const wrapper = await openScanner()
    await wrapper.get('[data-test="scanner-change-camera"]').trigger('click')
    await wrapper.findAll('[data-test="scanner-camera-option"]')[1].trigger('click')
    await wrapper.get('[data-test="scanner-cancel"]').trigger('click')
    pending.resolve(late.stream)
    await flushPromises()
    expect(late.stop).toHaveBeenCalledOnce()
    expect(localStorage.getItem(cameraKey)).toBe('wide')
    expect(wrapper.emitted('cancel')).toHaveLength(1)
    wrapper.unmount()
  })

  it.each(['OverconstrainedError', 'NotFoundError'])('forgets a missing camera on %s and offers the current cameras', async (name) => {
    localStorage.setItem(cameraKey, 'gone')
    listDevices()
    getUserMedia.mockImplementationOnce(() => cameraError(name))
    const wrapper = await openScanner()
    expect(getUserMedia).toHaveBeenCalledTimes(2)
    expect(getUserMedia.mock.calls[0][0].video.deviceId).toEqual({ exact: 'gone' })
    expect(getUserMedia.mock.calls[1][0].video.facingMode).toBe('environment')
    expect(localStorage.getItem(cameraKey)).toBeNull()
    expect(wrapper.findAll('[data-test="scanner-camera-option"]')).toHaveLength(2)
    expect(wrapper.find('[data-test="scanner-error"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('does not request access twice or erase the choice on permission denial', async () => {
    localStorage.setItem(cameraKey, 'wide')
    const enumerate = listDevices()
    getUserMedia.mockImplementationOnce(() => cameraError('NotAllowedError'))
    const wrapper = await openScanner()
    expect(wrapper.get('[data-test="scanner-error"]').text()).toBe(SCANNER_MESSAGES.denied)
    expect(getUserMedia).toHaveBeenCalledOnce()
    expect(enumerate).not.toHaveBeenCalled()
    expect(localStorage.getItem(cameraKey)).toBe('wide')
    await wrapper.get('[data-test="scanner-retry"]').trigger('click')
    expect(getUserMedia.mock.calls[1][0].video.deviceId).toEqual({ exact: 'wide' })
    wrapper.unmount()
  })

  it('lets the user switch away from a busy saved camera and retry a failed replacement', async () => {
    localStorage.setItem(cameraKey, 'wide')
    listDevices()
    getUserMedia.mockImplementationOnce(() => cameraError('NotReadableError'))
      .mockResolvedValueOnce(fakeStream().stream)
      .mockImplementationOnce(() => cameraError('AbortError'))
      .mockResolvedValueOnce(fakeStream('ultra').stream)
    const wrapper = await openScanner()
    expect(wrapper.get('[data-test="scanner-error"]').text()).toBe(SCANNER_MESSAGES.inUse)
    expect(getUserMedia).toHaveBeenCalledOnce()
    await wrapper.get('[data-test="scanner-change-camera"]').trigger('click')
    await flushPromises()
    expect(getUserMedia.mock.calls[1][0].video.facingMode).toBe('environment')
    await wrapper.findAll('[data-test="scanner-camera-option"]')[1].trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-test="scanner-error"]').text()).toBe(SCANNER_MESSAGES.cameraFailed)
    expect(wrapper.find('[data-test="scanner-change-camera"]').exists()).toBe(true)
    expect(localStorage.getItem(cameraKey)).toBe('wide')
    await wrapper.get('[data-test="scanner-retry"]').trigger('click')
    await flushPromises()
    expect(getUserMedia.mock.calls[3][0].video.deviceId).toEqual({ exact: 'ultra' })
    expect(localStorage.getItem(cameraKey)).toBe('ultra')
    wrapper.unmount()
  })

  it.each([
    ['NotAllowedError', SCANNER_MESSAGES.denied],
    ['SecurityError', SCANNER_MESSAGES.denied],
    ['NotFoundError', SCANNER_MESSAGES.noCamera],
    ['OverconstrainedError', SCANNER_MESSAGES.noCamera],
    ['NotReadableError', SCANNER_MESSAGES.inUse],
    ['AbortError', SCANNER_MESSAGES.cameraFailed],
    ['SomethingNewError', SCANNER_MESSAGES.cameraFailed],
  ])('shows the message for %s with "Use a photo", "Type it instead" and "Try again"', async (name, message) => {
    const wrapper = mountScanner(cameraError(name))
    await flushPromises()

    expect(wrapper.find('[data-test="scanner-error"]').text()).toBe(message)
    expect(wrapper.find('[data-test="scanner-photo"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="scanner-type"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="scanner-retry"]').exists()).toBe(true)
  })

  it('says the live camera needs HTTPS when the browser has no camera API', async () => {
    Object.defineProperty(navigator, 'mediaDevices', { value: undefined, configurable: true })
    const wrapper = mount(BarcodeButton, { attachTo: document.body })
    await wrapper.find('[data-test="barcode-button"]').trigger('click')
    await flushPromises()

    expect(wrapper.find('[data-test="scanner-error"]').text()).toBe(SCANNER_MESSAGES.insecure)
  })

  it('says the scanner could not load when the reader fails, and stops the camera', async () => {
    const { stream, stop } = fakeStream()
    const wrapper = mountScanner(Promise.resolve(stream), Promise.reject(new Error('no wasm')))
    await flushPromises()

    expect(wrapper.find('[data-test="scanner-error"]').text()).toBe(SCANNER_MESSAGES.readerFailed)
    expect(stop).toHaveBeenCalled()
  })

  it('calls getUserMedia in the tap, before the reader has loaded', async () => {
    scanner.loadReader.mockReturnValue(new Promise(() => {}))
    const wrapper = mount(BarcodeButton, { attachTo: document.body })

    await wrapper.find('[data-test="barcode-button"]').trigger('click')

    expect(getUserMedia).toHaveBeenCalledTimes(1)
    expect(getUserMedia).toHaveBeenCalledWith({
      video: {
        facingMode: 'environment',
        focusMode: { ideal: 'continuous' },
        focusDistance: { ideal: 0.075 },
        pointsOfInterest: [{ x: 0.5, y: 0.5 }],
      },
      audio: false,
    })
    expect(scanner.loadReader).toHaveBeenCalledTimes(1)
  })

  it('tries modest zoom on a capable camera and keeps scanning if tuning fails', async () => {
    const { stream, stop } = fakeStream()
    const applyConstraints = vi.fn().mockRejectedValue(new Error('unsupported combination'))
    const track = { getCapabilities: () => ({ zoom: { min: 1, max: 3 } }), applyConstraints, stop }
    Object.assign(stream, { getVideoTracks: () => [track] })
    getUserMedia.mockResolvedValueOnce(stream)
    const reader = fakeReader()
    scanner.loadReader.mockResolvedValueOnce(reader)
    const wrapper = mount(BarcodeButton, { attachTo: document.body })
    await wrapper.find('[data-test="barcode-button"]').trigger('click')
    await flushPromises()
    expect(applyConstraints).toHaveBeenCalledWith(expect.objectContaining({
      focusDistance: { ideal: 0.075 },
      zoom: { ideal: 1.5 },
    }))
    await vi.advanceTimersByTimeAsync(200)
    expect(reader.readFrame).toHaveBeenCalled()
    wrapper.unmount()
    expect(stop).toHaveBeenCalled()
  })

  it('asks for the camera again on "Try again"', async () => {
    getUserMedia.mockImplementationOnce(() => cameraError('NotAllowedError'))
    const wrapper = mount(BarcodeButton, { attachTo: document.body })
    await wrapper.find('[data-test="barcode-button"]').trigger('click')
    await flushPromises()

    await wrapper.find('[data-test="scanner-retry"]').trigger('click')
    await flushPromises()

    expect(getUserMedia).toHaveBeenCalledTimes(2)
    expect(wrapper.find('[data-test="scanner-error"]').exists()).toBe(false)
  })

  it('stops the camera on a read and emits the code', async () => {
    const { stream, stop } = fakeStream()
    const reader = fakeReader('4600605012345')
    const wrapper = mountScanner(Promise.resolve(stream), Promise.resolve(reader))
    await flushPromises()

    vi.advanceTimersByTime(200)
    await flushPromises()

    expect(reader.readFrame).toHaveBeenCalledWith(FRAME)
    expect(wrapper.emitted('code')).toEqual([['4600605012345']])
    expect(stop).toHaveBeenCalled()
  })

  it('stops the camera on Cancel', async () => {
    const { stream, stop } = fakeStream()
    const wrapper = mountScanner(Promise.resolve(stream))
    await flushPromises()

    await wrapper.find('[data-test="scanner-cancel"]').trigger('click')

    expect(stop).toHaveBeenCalled()
    expect(wrapper.emitted('cancel')).toHaveLength(1)
  })

  it('stops the camera when the page is hidden', async () => {
    const { stream, stop } = fakeStream()
    const wrapper = mountScanner(Promise.resolve(stream))
    await flushPromises()

    Object.defineProperty(document, 'hidden', { value: true, configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
    Object.defineProperty(document, 'hidden', { value: false, configurable: true })

    expect(stop).toHaveBeenCalled()
    expect(wrapper.emitted('cancel')).toHaveLength(1)
  })

  it('stops the camera on unmount, also when it arrives later', async () => {
    const first = fakeStream()
    const wrapper = mountScanner(Promise.resolve(first.stream))
    await flushPromises()
    wrapper.unmount()
    expect(first.stop).toHaveBeenCalled()

    const late = fakeStream()
    let resolveLate: (s: MediaStream) => void = () => {}
    const pending = mountScanner(new Promise<MediaStream>((resolve) => { resolveLate = resolve }))
    pending.unmount()
    resolveLate(late.stream)
    await flushPromises()
    expect(late.stop).toHaveBeenCalled()
  })

  it('reads a photo from "Use a photo"', async () => {
    const { stream, stop } = fakeStream()
    const reader = fakeReader(null, '4600605012345')
    const wrapper = mountScanner(Promise.resolve(stream), Promise.resolve(reader))
    await flushPromises()

    await wrapper.find('[data-test="scanner-photo"]').trigger('click')
    expect(stop).toHaveBeenCalled()
    const file = new File(['jpeg'], 'barcode.jpg', { type: 'image/jpeg' })
    const input = wrapper.find('[data-test="scanner-photo-input"]')
    Object.defineProperty(input.element, 'files', { value: [file], configurable: true })
    await input.trigger('change')
    await flushPromises()

    expect(reader.readImage).toHaveBeenCalledWith(file)
    expect(wrapper.emitted('code')).toEqual([['4600605012345']])
  })

  it('keeps the photo flow when the phone camera hides the page, and reads the photo on return', async () => {
    const { stream, stop } = fakeStream()
    const reader = fakeReader(null, '4600605012345')
    const wrapper = mountScanner(Promise.resolve(stream), Promise.resolve(reader))
    await flushPromises()

    await wrapper.find('[data-test="scanner-photo"]').trigger('click')
    Object.defineProperty(document, 'hidden', { value: true, configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
    Object.defineProperty(document, 'hidden', { value: false, configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
    expect(wrapper.emitted('cancel')).toBeUndefined()
    expect(stop).toHaveBeenCalled()

    const input = wrapper.find('[data-test="scanner-photo-input"]')
    Object.defineProperty(input.element, 'files', { value: [new File(['jpeg'], 'barcode.jpg', { type: 'image/jpeg' })], configurable: true })
    await input.trigger('change')
    await flushPromises()

    expect(wrapper.emitted('code')).toEqual([['4600605012345']])
  })

  it('ends the scan on a hide again once the photo picker was dismissed', async () => {
    const wrapper = mountScanner(Promise.resolve(fakeStream().stream))
    await flushPromises()

    await wrapper.find('[data-test="scanner-photo"]').trigger('click')
    await wrapper.find('[data-test="scanner-photo-input"]').trigger('cancel')
    Object.defineProperty(document, 'hidden', { value: true, configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
    Object.defineProperty(document, 'hidden', { value: false, configurable: true })

    expect(wrapper.emitted('cancel')).toHaveLength(1)
  })

  it('opens one scanner for a second tap while it is open', async () => {
    const wrapper = mount(BarcodeButton, { attachTo: document.body })
    const button = wrapper.find('[data-test="barcode-button"]')

    await button.trigger('click')
    ;(button.element as HTMLButtonElement).disabled = false
    await button.trigger('click')

    expect(getUserMedia).toHaveBeenCalledTimes(1)
    expect(wrapper.findAll('[data-test="barcode-scanner"]')).toHaveLength(1)
  })

  it('says so when the photo has no barcode', async () => {
    const wrapper = mountScanner(cameraError('NotAllowedError'), Promise.resolve(fakeReader(null, null)))
    await flushPromises()

    const input = wrapper.find('[data-test="scanner-photo-input"]')
    Object.defineProperty(input.element, 'files', { value: [new File(['jpeg'], 'shelf.jpg', { type: 'image/jpeg' })], configurable: true })
    await input.trigger('change')
    await flushPromises()

    expect(wrapper.find('[data-test="scanner-error"]').text()).toBe(SCANNER_MESSAGES.noBarcodeInPhoto)
  })

  it('shows the hint after 20 s without a read and keeps scanning', async () => {
    const reader = fakeReader(null)
    const wrapper = mountScanner(Promise.resolve(fakeStream().stream), Promise.resolve(reader))
    await flushPromises()

    vi.advanceTimersByTime(19_800)
    await flushPromises()
    expect(wrapper.text()).not.toContain(SCANNER_MESSAGES.hint)

    vi.advanceTimersByTime(400)
    await flushPromises()
    expect(wrapper.text()).toContain(SCANNER_MESSAGES.hint)
    const reads = reader.readFrame.mock.calls.length
    vi.advanceTimersByTime(200)
    await flushPromises()
    expect(reader.readFrame.mock.calls.length).toBeGreaterThan(reads)
  })
})
