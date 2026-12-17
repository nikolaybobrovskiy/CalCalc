// Reading barcodes on the device (design: Barcodes, item 70). The reader is zxing-wasm (ZXing-cpp
// compiled to WebAssembly), loaded with a dynamic import on the first scan so the main bundle stays
// small. Its .wasm file is served from CalCalc's own origin (a Vite `?url` import) instead of the
// package's default CDN, so no third party sees the app, and the service worker precaches it, so
// scanning works offline.
import wasmUrl from 'zxing-wasm/reader/zxing_reader.wasm?url'
import { normalizeBarcode, upcEToUpcA } from './barcode'

/** The scanner reads a camera frame about this often. */
export const FRAME_INTERVAL_MS = 200
/** After this long without a read the scanner shows a hint; scanning goes on. */
export const HINT_AFTER_MS = 20_000

/** The scanner's messages (design: Barcodes, camera permission and errors). */
export const SCANNER_MESSAGES = {
  denied: 'Camera access is off. Allow it for this site in the browser settings (on iPhone: Settings → Apps → Safari → Camera), or use a photo.',
  noCamera: 'No camera found.',
  inUse: 'The camera is in use by another app.',
  /** Any other camera error, which the design's table does not name. */
  cameraFailed: 'The camera could not be started.',
  insecure: 'The live camera needs the HTTPS address. Use a photo instead.',
  readerFailed: 'The scanner could not load. Type the barcode instead.',
  noBarcodeInPhoto: 'No barcode found in the photo. Try again closer, or type it.',
  hint: 'Hold the barcode flat, in good light, 10–20 cm away',
} as const

/** The part of zxing-wasm/reader that CalCalc uses. */
export interface ZXingReader {
  prepareZXingModule: (options: { overrides: { locateFile: (path: string, prefix: string) => string }; fireImmediately: true }) => Promise<unknown>
  purgeZXingModule?: () => void
  readBarcodes: (input: Blob | ImageData, options: Record<string, unknown>) => Promise<{ format: string; text: string; isValid: boolean }[]>
}

/** Reads one barcode from a camera frame or a photo; null when none with a right check digit is there. */
export interface BarcodeReader {
  readFrame: (frame: ImageData) => Promise<string | null>
  readImage: (image: Blob) => Promise<string | null>
}

export const READER_OPTIONS = {
  formats: ['EAN13', 'EAN8', 'UPCA', 'UPCE'],
  tryHarder: true,
  maxNumberOfSymbols: 1,
}

/** Where the reader's .wasm file is fetched from: this app's own URL. */
export function locateWasm(path: string, prefix: string): string {
  return path.endsWith('.wasm') ? wasmUrl : prefix + path
}

/**
 * The normalised code of one read: an 8-digit UPC-E text is expanded to UPC-A first (it could
 * otherwise pass as an EAN-8); a longer text (the reader may give UPC-E as its 12- or 13-digit
 * expansion) is normalised as it is. Null when the check digit is wrong or the text isn't a barcode.
 */
export function codeFromRead(format: string, text: string): string | null {
  const digits = text.trim()
  const expanded = format === 'UPCE' && digits.length === 8 ? upcEToUpcA(digits) : digits
  return expanded ? normalizeBarcode(expanded).code : null
}

let importer: () => Promise<ZXingReader> = () => import('zxing-wasm/reader') as unknown as Promise<ZXingReader>
let loading: Promise<BarcodeReader> | null = null

/** Replaces the dynamic import (tests). Also forgets a reader loaded before. */
export function setReaderImporter(load: () => Promise<ZXingReader>): void {
  importer = load
  loading = null
}

/**
 * Loads the reader once, including the .wasm (so a failed download shows as a failed load, not as
 * frames that never read); a failed load is tried again on the next call.
 */
export function loadReader(): Promise<BarcodeReader> {
  loading ??= importer().then(async (zxing) => {
    try {
      await zxing.prepareZXingModule({ overrides: { locateFile: locateWasm }, fireImmediately: true })
    } catch (error) {
      // Forget the failed module so the next tap fetches the .wasm again.
      zxing.purgeZXingModule?.()
      throw error
    }
    const read = async (input: Blob | ImageData): Promise<string | null> => {
      const results = await zxing.readBarcodes(input, READER_OPTIONS)
      for (const result of results) {
        const code = result.isValid ? codeFromRead(result.format, result.text) : null
        if (code) {
          return code
        }
      }
      return null
    }
    return { readFrame: read, readImage: read }
  }).catch((error: unknown) => {
    loading = null
    throw error
  })
  return loading
}

/** Thrown when the browser has no camera API, as on plain HTTP. */
export class NoCameraApiError extends Error {
  constructor() {
    super('No camera API')
    this.name = 'NoCameraApiError'
  }
}

const CAMERA_KEY = 'calcalc.barcodeCameraId'

/** A scanner preference on this device, not part of a food or an account. */
export function savedCameraId(): string {
  try {
    return localStorage.getItem(CAMERA_KEY) ?? ''
  } catch {
    return ''
  }
}

export function rememberCamera(id: string): void {
  try {
    if (id) localStorage.setItem(CAMERA_KEY, id)
    else localStorage.removeItem(CAMERA_KEY)
  } catch {
    // The chosen camera still works for this scan when storage is blocked.
  }
}

/** Ask while a camera is open, so the browser can supply the device IDs and names. */
export async function listCameras(): Promise<MediaDeviceInfo[]> {
  try {
    const cameras = new Map<string, MediaDeviceInfo>()
    for (const device of await navigator.mediaDevices.enumerateDevices()) {
      if (device.kind === 'videoinput' && device.deviceId) cameras.set(device.deviceId, device)
    }
    return [...cameras.values()]
  } catch {
    // No enumeration API or access to the list: keep using the open stream.
    return []
  }
}

/** Request the chosen camera, or prefer the back camera. Call directly in the tap, before any await. */
export function openCamera(deviceId = ''): Promise<MediaStream> {
  const media = typeof navigator === 'undefined' ? undefined : navigator.mediaDevices
  if (!media?.getUserMedia) {
    return Promise.reject(new NoCameraApiError())
  }
  // Request 7.5 cm at the center of the frame; autofocus may ignore the distance hint.
  const focus = {
    focusMode: { ideal: 'continuous' },
    focusDistance: { ideal: 0.075 },
    pointsOfInterest: [{ x: 0.5, y: 0.5 }],
  }
  const video = deviceId ? { deviceId: { exact: deviceId }, ...focus } : { facingMode: 'environment', ...focus }
  return media.getUserMedia({ video, audio: false }).then((stream) => {
    // Some browsers expose camera controls only on the live track. Zoom lets the user
    // hold the phone farther away without making the barcode smaller in the frame.
    const track = stream.getVideoTracks?.()[0]
    if (track?.applyConstraints) {
      try {
        const caps = track.getCapabilities?.() as MediaTrackCapabilities & { zoom?: { min: number; max: number } }
        const zoom = caps?.zoom
        const settings = zoom && zoom.min <= 1.5 && zoom.max >= 1.5
          ? { ...focus, zoom: { ideal: 1.5 } }
          : focus
        void track.applyConstraints(settings as MediaTrackConstraints).catch(() => undefined)
      } catch {
        // Optional camera controls must never delay or prevent scanning.
      }
    }
    return stream
  })
}

/** Stops every track of a stream. */
export function stopStream(stream: MediaStream | null | undefined): void {
  stream?.getTracks().forEach((track) => track.stop())
}

/**
 * The middle of the video frame (80% of the width, 40% of the height, where the aiming frame is)
 * as image data; null when the video has no picture yet.
 */
export function grabFrame(video: HTMLVideoElement, canvas: HTMLCanvasElement): ImageData | null {
  const width = video.videoWidth
  const height = video.videoHeight
  if (!width || !height) {
    return null
  }
  const w = Math.round(width * 0.8)
  const h = Math.round(height * 0.4)
  canvas.width = w
  canvas.height = h
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) {
    return null
  }
  context.drawImage(video, Math.round((width - w) / 2), Math.round((height - h) / 2), w, h, 0, 0, w, h)
  return context.getImageData(0, 0, w, h)
}
