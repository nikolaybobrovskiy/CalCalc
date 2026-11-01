// HTTP layer: a fetch wrapper that sends the API version header, reloads the page when the
// server says this bundle is out of date, and turns errors into one ApiError shape.
import type {
  DayView,
  EntryCreate,
  EntryUpdate,
  EntryView,
  FoodInput,
  FoodSearchItem,
  FoodView,
  HealthView,
  ManufacturerView,
} from './types'

export const API_HEADER = 'X-CalCalc-Api'

/**
 * - `validation`: 400 with field errors.
 * - `server`: any other error answer from the server (404, 409 conflict, 5xx).
 * - `unreachable`: the request did not get an answer (network failure, or the dev proxy
 *   could not reach the server).
 * - `aborted`: the caller cancelled the request (for example after a timeout).
 * - `reload`: the server runs a different API version; the page is reloading.
 * - `mismatch`: set by useSave when an entry saved by an earlier attempt has a different
 *   food than the form; repeating the request cannot fix it.
 */
export type ApiErrorKind = 'validation' | 'server' | 'unreachable' | 'aborted' | 'reload' | 'mismatch'

export class ApiError extends Error {
  readonly kind: ApiErrorKind
  readonly status: number | null
  /** Field errors keyed by camelCase JSON path, for example `newFood.kcal`. */
  readonly fieldErrors: Record<string, string[]>

  constructor(kind: ApiErrorKind, message: string, status: number | null = null, fieldErrors: Record<string, string[]> = {}) {
    super(message)
    this.name = 'ApiError'
    this.kind = kind
    this.status = status
    this.fieldErrors = fieldErrors
  }
}

export interface ApiResponse<T> {
  status: number
  data: T
}

/** Called on `409 { reload: true }`. Replaceable for tests. */
let reloadPage: () => void = () => window.location.reload()

export function setReloadHandler(handler: () => void): void {
  reloadPage = handler
}

/** Parses an RFC 7807 problem details body into `{ fieldErrors, message }`. */
export function parseProblem(body: unknown, status: number): { fieldErrors: Record<string, string[]>; message: string } {
  const fieldErrors: Record<string, string[]> = {}
  let message = `The server answered ${status}.`
  if (body && typeof body === 'object') {
    const problem = body as { title?: unknown; detail?: unknown; errors?: unknown }
    if (typeof problem.detail === 'string' && problem.detail) {
      message = problem.detail
    } else if (typeof problem.title === 'string' && problem.title) {
      message = problem.title
    }
    if (problem.errors && typeof problem.errors === 'object') {
      for (const [key, value] of Object.entries(problem.errors as Record<string, unknown>)) {
        const messages = Array.isArray(value) ? value.filter((m): m is string => typeof m === 'string') : []
        if (messages.length > 0) {
          fieldErrors[key] = messages
        }
      }
    }
  }
  return { fieldErrors, message }
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text()
  if (!text) {
    return null
  }
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

export async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<ApiResponse<T>> {
  const headers: Record<string, string> = {
    [API_HEADER]: String(__API_VERSION__),
    Accept: 'application/json',
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
  }

  let response: Response
  try {
    response = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    })
  } catch (error) {
    if (signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
      throw new ApiError('aborted', 'The request was cancelled.')
    }
    throw new ApiError('unreachable', 'The server cannot be reached.')
  }

  let data: unknown
  try {
    data = await readJson(response)
  } catch {
    // The body stopped arriving: abort or a dropped connection.
    if (signal?.aborted) {
      throw new ApiError('aborted', 'The request was cancelled.')
    }
    throw new ApiError('unreachable', 'The connection to the server was lost.')
  }

  if (response.ok) {
    return { status: response.status, data: data as T }
  }

  if (response.status === 409 && data && typeof data === 'object' && (data as { reload?: unknown }).reload === true) {
    // This bundle is older or newer than the server: nothing is saved, the page reloads.
    reloadPage()
    throw new ApiError('reload', 'A new version of the app is available; reloading.', 409)
  }

  // The Vite dev proxy answers 502-504 by itself when the server is not running.
  if ((response.status === 502 || response.status === 503 || response.status === 504) && !isProblem(data)) {
    throw new ApiError('unreachable', 'The server cannot be reached.', response.status)
  }

  const { fieldErrors, message } = parseProblem(data, response.status)
  const kind: ApiErrorKind = response.status === 400 && Object.keys(fieldErrors).length > 0 ? 'validation' : 'server'
  throw new ApiError(kind, message, response.status, fieldErrors)
}

function isProblem(data: unknown): boolean {
  return !!data && typeof data === 'object' && 'status' in data && 'title' in data
}

const enc = encodeURIComponent

// Foods
export const searchFoods = async (q: string, limit = 20, signal?: AbortSignal): Promise<FoodSearchItem[]> =>
  (await request<FoodSearchItem[]>('GET', `/api/foods?q=${enc(q)}&limit=${limit}`, undefined, signal)).data
export const getFood = async (id: number, signal?: AbortSignal): Promise<FoodView> =>
  (await request<FoodView>('GET', `/api/foods/${id}`, undefined, signal)).data
export const createFood = async (input: FoodInput, signal?: AbortSignal): Promise<FoodView> =>
  (await request<FoodView>('POST', '/api/foods', input, signal)).data
export const updateFood = async (id: number, input: FoodInput, signal?: AbortSignal): Promise<FoodView> =>
  (await request<FoodView>('PUT', `/api/foods/${id}`, input, signal)).data
export const setFavorite = async (id: number, favorite: boolean, signal?: AbortSignal): Promise<void> => {
  await request<null>(favorite ? 'POST' : 'DELETE', `/api/foods/${id}/favorite`, undefined, signal)
}
export const archiveFood = async (id: number, signal?: AbortSignal): Promise<void> => {
  await request<null>('DELETE', `/api/foods/${id}`, undefined, signal)
}

// Manufacturers
export const searchManufacturers = async (q: string, signal?: AbortSignal): Promise<ManufacturerView[]> =>
  (await request<ManufacturerView[]>('GET', `/api/manufacturers?q=${enc(q)}`, undefined, signal)).data
/** Idempotent by normalised name: an existing manufacturer comes back with 200. */
export const createManufacturer = async (name: string, signal?: AbortSignal): Promise<ManufacturerView> =>
  (await request<ManufacturerView>('POST', '/api/manufacturers', { name }, signal)).data
export const renameManufacturer = async (id: number, name: string, signal?: AbortSignal): Promise<ManufacturerView> =>
  (await request<ManufacturerView>('PUT', `/api/manufacturers/${id}`, { name }, signal)).data
export const archiveManufacturer = async (id: number, signal?: AbortSignal): Promise<void> => {
  await request<null>('DELETE', `/api/manufacturers/${id}`, undefined, signal)
}

// Days and entries
export const getDay = async (date: string, signal?: AbortSignal): Promise<DayView> =>
  (await request<DayView>('GET', `/api/days/${enc(date)}`, undefined, signal)).data
/** `201` for a new entry, `200` when an entry with this id already existed. */
export const createEntry = (body: EntryCreate, signal?: AbortSignal): Promise<ApiResponse<EntryView>> =>
  request<EntryView>('POST', '/api/entries', body, signal)
export const updateEntry = async (id: string, body: EntryUpdate, signal?: AbortSignal): Promise<EntryView> =>
  (await request<EntryView>('PUT', `/api/entries/${enc(id)}`, body, signal)).data
export const deleteEntry = async (id: string, signal?: AbortSignal): Promise<void> => {
  await request<null>('DELETE', `/api/entries/${enc(id)}`, undefined, signal)
}

// Health
export const getHealth = async (signal?: AbortSignal): Promise<HealthView> =>
  (await request<HealthView>('GET', '/api/health', undefined, signal)).data
