import { afterEach, describe, expect, it, vi } from 'vitest'
import { API_HEADER, ApiError, getServerDay, lookupOpenFoodFacts, parseProblem, pushSync, recognize, reloadForNewVersion, setReloadHandler } from './client'

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

describe('client', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    setReloadHandler(() => window.location.reload())
  })

  it('sends the API version header', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, { date: '2026-11-01', totals: { kcal: 0, protein: 0, fat: 0, carbs: 0 }, entries: [] }))
    vi.stubGlobal('fetch', fetchMock)

    await getServerDay('2026-11-01')

    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1]
    expect((init.headers as Record<string, string>)[API_HEADER]).toBe(String(__API_VERSION__))
  })

  it('reloads the page on 409 with reload: true and saves nothing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(409, { reload: true })))
    const reload = vi.fn()
    setReloadHandler(reload)

    const error = await pushSync([]).catch((e: unknown) => e)

    expect(reload).toHaveBeenCalledTimes(1)
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).kind).toBe('reload')
  })

  describe('reload for a new version', () => {
    afterEach(() => sessionStorage.clear())

    it('lets a waiting service worker take over first, then reloads', async () => {
      const listeners: (() => void)[] = []
      const waiting = { postMessage: vi.fn(() => listeners.forEach((l) => l())) }
      const registration = { update: vi.fn(async () => undefined), waiting }
      vi.stubGlobal('navigator', {
        serviceWorker: {
          getRegistration: async () => registration,
          addEventListener: (_type: string, listener: () => void) => listeners.push(listener),
        },
      })
      const reload = vi.fn()

      await reloadForNewVersion(reload)

      expect(registration.update).toHaveBeenCalled()
      expect(waiting.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' })
      expect(reload).toHaveBeenCalledTimes(1)
    })

    it('does not reload again within 30 s, so a cached old bundle can not loop', async () => {
      vi.stubGlobal('navigator', {})
      const reload = vi.fn()

      await reloadForNewVersion(reload)
      await reloadForNewVersion(reload)

      expect(reload).toHaveBeenCalledTimes(1)
    })
  })

  it('does not reload on another 409', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(409, { title: 'Conflict', status: 409, detail: 'A manufacturer with this name already exists.', category: 'conflict' })))
    const reload = vi.fn()
    setReloadHandler(reload)

    const error = (await getServerDay('2026-11-01').catch((e: unknown) => e)) as ApiError

    expect(reload).not.toHaveBeenCalled()
    expect(error.kind).toBe('server')
    expect(error.message).toBe('A manufacturer with this name already exists.')
  })

  it('parses validation problem details into field errors', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(400, {
      type: 'https://tools.ietf.org/html/rfc9110#section-15.5.1',
      title: 'One or more validation errors occurred.',
      status: 400,
      errors: { 'newFood.kcal': ['At most 950 kcal per 100 g.'], grams: ['Must be more than 0 and at most 5000 g.'] },
    })))

    const error = (await pushSync([]).catch((e: unknown) => e)) as ApiError

    expect(error.kind).toBe('validation')
    expect(error.status).toBe(400)
    expect(error.fieldErrors).toEqual({ 'newFood.kcal': ['At most 950 kcal per 100 g.'], grams: ['Must be more than 0 and at most 5000 g.'] })
    expect(error.message).toBe('One or more validation errors occurred.')
  })

  it('parses a plain problem details body', () => {
    expect(parseProblem({ title: 'Not found', status: 404, detail: 'Food 12 does not exist.', category: 'not_found' }, 404))
      .toEqual({ fieldErrors: {}, message: 'Food 12 does not exist.' })
  })

  it('reports a network failure as unreachable, not as a server error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch') }))

    const error = (await getServerDay('2026-11-01').catch((e: unknown) => e)) as ApiError

    expect(error.kind).toBe('unreachable')
  })

  it('reports a server error as server', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(500, { title: 'An error occurred while processing your request.', status: 500, category: 'server_error' })))

    const error = (await getServerDay('2026-11-01').catch((e: unknown) => e)) as ApiError

    expect(error.kind).toBe('server')
    expect(error.status).toBe(500)
  })

  it('sends a label photo as the multipart field image', async () => {
    const view = { correlationId: 'c1', proposal: { kind: 'label', name: 'Kefir 2.5%' }, manufacturerId: null, candidates: [] }
    const fetchMock = vi.fn(async () => jsonResponse(200, view))
    vi.stubGlobal('fetch', fetchMock)

    const result = await recognize(new Blob(['jpeg'], { type: 'image/jpeg' }))

    const [path, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(path).toBe('/api/recognitions')
    expect(init.method).toBe('POST')
    expect(init.body).toBeInstanceOf(FormData)
    expect((init.body as FormData).get('image')).toBeInstanceOf(Blob)
    expect((init.headers as Record<string, string>)['Content-Type']).toBeUndefined()
    expect(result.proposal.name).toBe('Kefir 2.5%')
  })

  it('keeps the category of a recognition error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(504, { status: 504, title: 'Hermes timeout', detail: 'Hermes did not answer in time.', category: 'timeout' })))

    const error = await recognize(new Blob(['jpeg'])).catch((e: unknown) => e) as ApiError

    expect(error.kind).toBe('server')
    expect(error.category).toBe('timeout')
    expect(error.message).toBe('Hermes did not answer in time.')
  })

  it('keeps the reason of an unreadable label', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(422, { status: 422, title: 'Label not readable', detail: 'The nutrition values on the label could not be read.', category: 'unreadable', reason: 'The serving basis is not stated.' })))

    const error = await recognize(new Blob(['jpeg'])).catch((e: unknown) => e) as ApiError

    expect(error.category).toBe('unreadable')
    expect(error.reason).toBe('The serving basis is not stated.')
  })
})

describe('Open Food Facts lookup', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function problem(status: number, category: string): Response {
    return jsonResponse(status, { type: 'about:blank', title: 'Open Food Facts', status, detail: 'details', category, correlationId: 'c1' })
  }

  it('asks the CalCalc server, not Open Food Facts, and returns the product', async () => {
    const lookup = {
      barcode: '3017624010701',
      proposal: { name: 'Nutella', manufacturer: 'Ferrero', basis: 'Per100g', kcal: 539, protein: 6.3, fat: 30.9, carbs: 57.5 },
      missing: [], kcalFromKj: false, unit: 'grams',
    }
    const fetchMock = vi.fn(async () => jsonResponse(200, lookup))
    vi.stubGlobal('fetch', fetchMock)

    expect(await lookupOpenFoodFacts('3017624010701')).toEqual({ kind: 'found', lookup })
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe('/api/barcodes/3017624010701/openfoodfacts')
  })

  it.each([
    [404, 'not_found', { kind: 'not_found' }],
    [404, 'disabled', { kind: 'disabled' }],
    [429, 'rate_limited', { kind: 'rate_limited' }],
    [504, 'timeout', { kind: 'failed', category: 'timeout' }],
    [502, 'unreachable', { kind: 'failed', category: 'unreachable' }],
    [502, 'upstream_error', { kind: 'failed', category: 'upstream_error' }],
    [502, 'invalid_response', { kind: 'failed', category: 'invalid_response' }],
  ])('maps %i %s', async (status, category, expected) => {
    vi.stubGlobal('fetch', vi.fn(async () => problem(status, category)))

    expect(await lookupOpenFoodFacts('4600605012345')).toEqual(expected)
  })

  it('maps no answer from the CalCalc server', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch') }))

    expect(await lookupOpenFoodFacts('4600605012345')).toEqual({ kind: 'server_unreachable' })
  })

  it('maps an invalid code to its message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(400, {
      title: 'One or more validation errors occurred.', status: 400, errors: { barcode: ["Barcode check digit doesn't match: check the digits"] },
    })))

    expect(await lookupOpenFoodFacts('4600605012346')).toEqual({ kind: 'error', message: "Barcode check digit doesn't match: check the digits" })
  })

  it('throws when the request is cancelled', async () => {
    const controller = new AbortController()
    controller.abort()
    vi.stubGlobal('fetch', vi.fn(async () => { throw new DOMException('aborted', 'AbortError') }))

    const error = await lookupOpenFoodFacts('4600605012345', controller.signal).catch((e: unknown) => e)
    expect((error as ApiError).kind).toBe('aborted')
  })
})
