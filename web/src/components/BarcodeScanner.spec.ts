// The scanner view and its button (design item 70): camera errors, the camera request in the tap,
// stopping the camera, "Use a photo" and the hint. The camera, the frame grab and zxing-wasm are
// faked; nothing is decoded and no camera is opened.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import BarcodeButton from './BarcodeButton.vue'
import BarcodeScanner from './BarcodeScanner.vue'
import { SCANNER_MESSAGES, type BarcodeReader } from '@/lib/scanner'

const scanner = vi.hoisted(() => ({
  loadReader: vi.fn(),
  grabFrame: vi.fn(),
}))
vi.mock('@/lib/scanner', async (importOriginal) => ({ ...await importOriginal<typeof import('@/lib/scanner')>(), ...scanner }))

const FRAME = { width: 4, height: 2, data: new Uint8ClampedArray(32) } as unknown as ImageData

function fakeStream(): { stream: MediaStream; stop: ReturnType<typeof vi.fn> } {
  const stop = vi.fn()
  const stream = { getTracks: () => [{ stop }] } as unknown as MediaStream
  return { stream, stop }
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
  vi.useRealTimers()
  document.body.innerHTML = ''
})

describe('BarcodeScanner', () => {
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
