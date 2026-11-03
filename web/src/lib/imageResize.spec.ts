// The photo resize steps of design item 53: 1600 px at quality 0.85, then 0.7, then 1200 px;
// still too big or not decodable → "Photo can't be used" and nothing to upload.
import { describe, expect, it, vi } from 'vitest'
import { fitSize, MAX_UPLOAD_BYTES, PHOTO_UNUSABLE, PhotoUnusableError, resizeImage, type DecodedImage, type ImageCodec } from './imageResize'

/** A phone photo of 4032 × 3024 px; `sizes` are the encoded sizes in bytes, one per try. */
function codec(sizes: number[], image: DecodedImage = { width: 4032, height: 3024 }): ImageCodec & { calls: [number, number, number][] } {
  const calls: [number, number, number][] = []
  return {
    calls,
    decode: vi.fn(async () => image),
    encode: vi.fn(async (_image: DecodedImage, width: number, height: number, quality: number) => {
      calls.push([width, height, quality])
      return new Blob([new Uint8Array(sizes[calls.length - 1])], { type: 'image/jpeg' })
    }),
  }
}

const photo = new Blob(['photo'], { type: 'image/jpeg' })

describe('imageResize', () => {
  it('scales the longest side to 1600 px at quality 0.85', async () => {
    const c = codec([850_000])

    const blob = await resizeImage(photo, c)

    expect(blob.size).toBe(850_000)
    expect(c.calls).toEqual([[1600, 1200, 0.85]])
  })

  it('tries quality 0.7 when the first result is over 2 MB', async () => {
    const c = codec([2_300_000, 1_400_000])

    const blob = await resizeImage(photo, c)

    expect(blob.size).toBe(1_400_000)
    expect(c.calls).toEqual([[1600, 1200, 0.85], [1600, 1200, 0.7]])
  })

  it('tries 1200 px when quality 0.7 is still over 2 MB', async () => {
    const c = codec([2_600_000, 2_100_000, 1_200_000])

    await resizeImage(photo, c)

    expect(c.calls).toEqual([[1600, 1200, 0.85], [1600, 1200, 0.7], [1200, 900, 0.7]])
  })

  it("says the photo can't be used when every step is over 2 MB", async () => {
    const c = codec([2_600_000, 2_400_000, 2_100_000])

    const error = await resizeImage(photo, c).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(PhotoUnusableError)
    expect((error as Error).message).toBe(PHOTO_UNUSABLE)
    expect(c.calls).toHaveLength(3)
  })

  it("says the photo can't be used when it can't be decoded", async () => {
    const c = codec([500_000])
    c.decode = vi.fn(async () => { throw new Error('not an image') })

    await expect(resizeImage(photo, c)).rejects.toBeInstanceOf(PhotoUnusableError)
    expect(c.calls).toHaveLength(0)
  })

  it('keeps a small photo at its size and frees the decoded picture', async () => {
    const close = vi.fn()
    const c = codec([300_000], { width: 1200, height: 900, close })

    await resizeImage(photo, c)

    expect(c.calls).toEqual([[1200, 900, 0.85]])
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('fits a portrait photo by its height', () => {
    expect(fitSize(3024, 4032, 1600)).toEqual({ width: 1200, height: 1600 })
    expect(MAX_UPLOAD_BYTES).toBe(2_000_000)
  })
})
