import { afterEach, describe, expect, it, vi } from 'vitest'
import { API_HEADER, ApiError, createEntry, getDay, parseProblem, setReloadHandler } from './client'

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

    await getDay('2026-11-01')

    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1]
    expect((init.headers as Record<string, string>)[API_HEADER]).toBe(String(__API_VERSION__))
  })

  it('reloads the page on 409 with reload: true and saves nothing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(409, { reload: true })))
    const reload = vi.fn()
    setReloadHandler(reload)

    const error = await createEntry({ id: 'x', date: '2026-11-01', foodId: 1, newFood: null, grams: 100, portionFraction: null }).catch((e: unknown) => e)

    expect(reload).toHaveBeenCalledTimes(1)
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).kind).toBe('reload')
  })

  it('does not reload on another 409', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(409, { title: 'Conflict', status: 409, detail: 'A manufacturer with this name already exists.', category: 'conflict' })))
    const reload = vi.fn()
    setReloadHandler(reload)

    const error = (await getDay('2026-11-01').catch((e: unknown) => e)) as ApiError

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

    const error = (await createEntry({ id: 'x', date: '2026-11-01', foodId: null, newFood: null, grams: 0, portionFraction: null }).catch((e: unknown) => e)) as ApiError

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

    const error = (await getDay('2026-11-01').catch((e: unknown) => e)) as ApiError

    expect(error.kind).toBe('unreachable')
  })

  it('reports a server error as server', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(500, { title: 'An error occurred while processing your request.', status: 500, category: 'server_error' })))

    const error = (await getDay('2026-11-01').catch((e: unknown) => e)) as ApiError

    expect(error.kind).toBe('server')
    expect(error.status).toBe(500)
  })
})
