// The reader wrapper (design item 70): the .wasm comes from the app's own URL, UPC-E reads give
// the same code in either form, and a read with a wrong check digit is ignored. zxing-wasm itself is
// faked; nothing is decoded here.
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { codeFromRead, loadReader, locateWasm, READER_OPTIONS, setReaderImporter, type ZXingReader } from './scanner'

interface FakeZxing {
  prepareZXingModule: Mock<ZXingReader['prepareZXingModule']>
  readBarcodes: Mock<ZXingReader['readBarcodes']>
}

function fakeZxing(results: { format: string; text: string; isValid: boolean }[]): FakeZxing {
  return {
    prepareZXingModule: vi.fn<ZXingReader['prepareZXingModule']>(),
    readBarcodes: vi.fn<ZXingReader['readBarcodes']>(async () => results),
  }
}

const frame = { width: 4, height: 2, data: new Uint8ClampedArray(32) } as unknown as ImageData

describe('scanner', () => {
  afterEach(() => {
    setReaderImporter(() => import('zxing-wasm/reader') as unknown as Promise<ZXingReader>)
  })

  it('serves the .wasm from the app, not a CDN', async () => {
    const zxing = fakeZxing([])
    setReaderImporter(async () => zxing)

    await loadReader()

    const options = zxing.prepareZXingModule.mock.calls[0][0]
    expect(options.fireImmediately).toBe(true)
    const url = options.overrides.locateFile('zxing_reader.wasm', 'https://fastly.jsdelivr.net/npm/zxing-wasm@3.1.6/dist/reader/')
    expect(url).not.toMatch(/jsdelivr|^https?:/)
    expect(url).toContain('zxing_reader')
    expect(url.endsWith('.wasm')).toBe(true)
    expect(locateWasm('zxing_reader.wasm', 'https://cdn.example/')).toBe(url)
  })

  it('asks for the retail formats, one symbol, trying harder', async () => {
    const zxing = fakeZxing([{ format: 'EAN13', text: '4600605012345', isValid: true }])
    setReaderImporter(async () => zxing)

    const reader = await loadReader()
    expect(await reader.readFrame(frame)).toBe('4600605012345')

    expect(zxing.readBarcodes).toHaveBeenCalledWith(frame, READER_OPTIONS)
    expect(READER_OPTIONS).toEqual({ formats: ['EAN13', 'EAN8', 'UPCA', 'UPCE'], tryHarder: true, maxNumberOfSymbols: 1 })
  })

  it('gives the same code for a UPC-E read as 8 digits and as its expansion', async () => {
    expect(codeFromRead('UPCE', '04252614')).toBe('0042100005264')
    expect(codeFromRead('UPCE', '0042100005264')).toBe('0042100005264')

    setReaderImporter(async () => fakeZxing([{ format: 'UPCE', text: '04252614', isValid: true }]))
    expect(await (await loadReader()).readImage(new Blob(['jpeg']))).toBe('0042100005264')
  })

  it('ignores a read with a wrong check digit', async () => {
    expect(codeFromRead('EAN13', '4600605012346')).toBeNull()

    setReaderImporter(async () => fakeZxing([{ format: 'EAN13', text: '4600605012346', isValid: true }]))
    expect(await (await loadReader()).readFrame(frame)).toBeNull()
  })

  it('tries the import again after a failed load', async () => {
    const zxing = fakeZxing([])
    const importer = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(zxing)
    setReaderImporter(importer)

    await expect(loadReader()).rejects.toThrow('offline')
    await expect(loadReader()).resolves.toBeTruthy()
    expect(importer).toHaveBeenCalledTimes(2)
  })

  it('fails the load when the .wasm can not be fetched, and fetches it again next time', async () => {
    const zxing = { ...fakeZxing([]), purgeZXingModule: vi.fn() }
    zxing.prepareZXingModule.mockRejectedValueOnce(new Error('wasm download failed')).mockResolvedValue({})
    setReaderImporter(async () => zxing)

    await expect(loadReader()).rejects.toThrow('wasm download failed')
    expect(zxing.purgeZXingModule).toHaveBeenCalledTimes(1)
    await expect(loadReader()).resolves.toBeTruthy()
    expect(zxing.prepareZXingModule).toHaveBeenCalledTimes(2)
  })
})
