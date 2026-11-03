// Shrinks a photo before it is sent for label recognition (design item 53): the longest side
// down to 1600 px as JPEG quality 0.85; if that is still over 2 MB, quality 0.7; then 1200 px.
// A photo that is still too big, or that the browser cannot decode, is not sent at all.

/** The server's upload limit (`Hermes:MaxImageBytes`). */
export const MAX_UPLOAD_BYTES = 2_000_000

/** The tries in order: longest side in px and JPEG quality. */
export const RESIZE_STEPS: readonly { maxSide: number; quality: number }[] = [
  { maxSide: 1600, quality: 0.85 },
  { maxSide: 1600, quality: 0.7 },
  { maxSide: 1200, quality: 0.7 },
]

export const PHOTO_UNUSABLE = "Photo can't be used"

/** The photo could not be decoded or stays over the limit after every step. */
export class PhotoUnusableError extends Error {
  constructor() {
    super(PHOTO_UNUSABLE)
    this.name = 'PhotoUnusableError'
  }
}

/** A decoded picture. `close` frees it once the steps are done. */
export interface DecodedImage {
  width: number
  height: number
  close?: () => void
}

/** Decoding and encoding, replaceable in tests (jsdom has no canvas). */
export interface ImageCodec<T extends DecodedImage = DecodedImage> {
  decode(file: Blob): Promise<T>
  /** Draws the picture at `width` × `height` and encodes it as JPEG; null when the browser cannot. */
  encode(image: T, width: number, height: number, quality: number): Promise<Blob | null>
}

interface BitmapImage extends DecodedImage {
  bitmap: ImageBitmap
}

/** The browser's codec: `createImageBitmap` (which applies the photo's EXIF rotation) and a canvas. */
export const canvasCodec: ImageCodec<BitmapImage> = {
  async decode(file) {
    const bitmap = await createImageBitmap(file)
    return { bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() }
  },
  encode(image, width, height, quality) {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) {
      return Promise.resolve(null)
    }
    context.drawImage(image.bitmap, 0, 0, width, height)
    return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), 'image/jpeg', quality))
  },
}

/** The size that fits `maxSide`; a smaller picture keeps its size. */
export function fitSize(width: number, height: number, maxSide: number): { width: number; height: number } {
  const scale = Math.min(1, maxSide / Math.max(width, height))
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}

/** Returns a JPEG of at most MAX_UPLOAD_BYTES, or throws PhotoUnusableError. */
export async function resizeImage<T extends DecodedImage = BitmapImage>(
  file: Blob,
  codec: ImageCodec<T> = canvasCodec as unknown as ImageCodec<T>,
): Promise<Blob> {
  let image: T
  try {
    image = await codec.decode(file)
  } catch {
    throw new PhotoUnusableError()
  }
  try {
    if (!(image.width > 0 && image.height > 0)) {
      throw new PhotoUnusableError()
    }
    for (const step of RESIZE_STEPS) {
      const size = fitSize(image.width, image.height, step.maxSide)
      let blob: Blob | null
      try {
        blob = await codec.encode(image, size.width, size.height, step.quality)
      } catch {
        blob = null
      }
      if (blob == null) {
        throw new PhotoUnusableError()
      }
      if (blob.size <= MAX_UPLOAD_BYTES) {
        return blob
      }
    }
    throw new PhotoUnusableError()
  } finally {
    image.close?.()
  }
}
