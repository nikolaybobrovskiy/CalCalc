// HTTP layer: a fetch wrapper that sends the API version header, reloads the page when the
// server says this bundle is out of date, and turns errors into one ApiError shape.
import { localAccountId } from '@/data/db'
import type {
  EntryTextRequest,
  EntryTextView,
  EntryUpdate,
  EstimateRequest,
  EstimateView,
  HealthView,
  OpenFoodFactsLookup,
  PushOp,
  QuickMealEstimate,
  RecognitionView,
  ServerDayView,
  ServerEntryView,
  SyncPullView,
  SyncPushView,
} from './types'

export const API_HEADER = 'X-CalCalc-Api'
let sessionFailure: () => void = () => undefined
export function setSessionFailureHandler(handler: () => void): void { sessionFailure = handler }

/**
 * - `validation`: 400 with field errors.
 * - `server`: any other error answer from the server (404, 409 conflict, 5xx).
 * - `unreachable`: the request did not get an answer (network failure, or the dev proxy
 *   could not reach the server).
 * - `aborted`: the caller cancelled the request (for example after a timeout).
 * - `reload`: the server runs a different API version; the page is reloading.
 */
export type ApiErrorKind = 'validation' | 'server' | 'unreachable' | 'aborted' | 'reload' | 'session'

export class ApiError extends Error {
  readonly kind: ApiErrorKind
  readonly status: number | null
  /** Field errors keyed by camelCase JSON path, for example `newFood.kcal`. */
  readonly fieldErrors: Record<string, string[]>
  /** The problem's `category` extension when the server sends one (recognition errors), else null. */
  readonly category: string | null
  /** The problem's `reason` extension (e.g. what to clarify in the description), else null. */
  readonly reason: string | null

  constructor(kind: ApiErrorKind, message: string, status: number | null = null, fieldErrors: Record<string, string[]> = {}, category: string | null = null, reason: string | null = null) {
    super(message)
    this.name = 'ApiError'
    this.kind = kind
    this.status = status
    this.fieldErrors = fieldErrors
    this.category = category
    this.reason = reason
  }
}

export interface ApiResponse<T> {
  status: number
  data: T
}

const VERSION_RELOAD_KEY = 'calcalc.versionReloadAt'
const VERSION_RELOAD_GAP_MS = 30_000
const SKIP_WAITING_WAIT_MS = 3_000

/**
 * Reloads for a new API version. With a service worker the reload would get the cached bundle
 * again, so a newer service worker that waits is told to take over first. A second mismatch within
 * 30 s does not reload again: the page stays, the sync engine shows the error, and the "new version"
 * banner offers the reload once the new service worker is ready. This keeps a reload loop out.
 */
export async function reloadForNewVersion(reload: () => void = () => window.location.reload()): Promise<void> {
  try {
    const last = Number(sessionStorage.getItem(VERSION_RELOAD_KEY) ?? 0)
    if (Date.now() - last < VERSION_RELOAD_GAP_MS) {
      return
    }
    sessionStorage.setItem(VERSION_RELOAD_KEY, String(Date.now()))
  } catch {
    // No session storage: reload anyway.
  }
  const registration = await navigator.serviceWorker?.getRegistration().catch(() => undefined)
  if (registration) {
    await registration.update().catch(() => undefined)
    const waiting = registration.waiting
    if (waiting) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, SKIP_WAITING_WAIT_MS)
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          clearTimeout(timer)
          resolve()
        }, { once: true })
        waiting.postMessage({ type: 'SKIP_WAITING' })
      })
    }
  }
  reload()
}

/** Called on `409 { reload: true }`. Replaceable for tests. */
let reloadPage: () => void = () => void reloadForNewVersion()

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

/** Sends `body` as JSON, or a `FormData` as it is (multipart; the browser sets the content type). */
export async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<ApiResponse<T>> {
  const headers: Record<string, string> = {
    [API_HEADER]: String(__API_VERSION__),
    Accept: 'application/json',
  }
  const dataRequest = path.startsWith('/api/') && !path.startsWith('/api/auth/') && path !== '/api/health'
  const identity = dataRequest ? localAccountId() : null
  if (dataRequest && !identity) throw new ApiError('session', 'Sign in to continue.', 401)
  if (identity) headers['X-CalCalc-User'] = identity
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())) headers['X-CalCalc-Request'] = '1'
  const form = body instanceof FormData
  if (body !== undefined && !form) {
    headers['Content-Type'] = 'application/json'
  }

  let response: Response
  try {
    response = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers,
      body: body === undefined ? undefined : form ? body : JSON.stringify(body),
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

  const changed = dataRequest && identity !== localAccountId()
  const wrongUser = response.status === 409 && !!data && typeof data === 'object' && (data as { category?: string }).category === 'user_changed'
  if (changed || wrongUser || (dataRequest && response.status === 401)) {
    sessionFailure()
    throw new ApiError('session', 'Your session changed. Sign in again.', response.status, {}, changed || wrongUser ? 'user_changed' : null)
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
  const category = data && typeof data === 'object' && typeof (data as { category?: unknown }).category === 'string'
    ? (data as { category: string }).category
    : null
  const reason = data && typeof data === 'object' && typeof (data as { reason?: unknown }).reason === 'string'
    ? (data as { reason: string }).reason.trim() || null
    : null
  throw new ApiError(kind, message, response.status, fieldErrors, category, reason)
}

function isProblem(data: unknown): boolean {
  return !!data && typeof data === 'object' && 'status' in data && 'title' in data
}

const enc = encodeURIComponent

// The screens read and write the device's copy (src/data/repo.ts), which the sync engine keeps in
// step with the server. The app itself calls only these endpoints: sync, health, label recognition,
// the Open Food Facts lookup, and for days older than the device keeps, the day, entry update and entry delete endpoints
// (online only). The other food, manufacturer and entry endpoints stay on the server for curl and tests.

/** A day from the server, for days older than the device keeps (see src/data/repo.ts). */
export const getServerDay = async (date: string, signal?: AbortSignal): Promise<ServerDayView> =>
  (await request<ServerDayView>('GET', `/api/days/${enc(date)}`, undefined, signal)).data
/** Changes an entry of a day older than the device keeps, straight on the server (online only). */
export const updateServerEntry = async (id: string, body: EntryUpdate, signal?: AbortSignal): Promise<ServerEntryView> =>
  (await request<ServerEntryView>('PUT', `/api/entries/${enc(id)}`, body, signal)).data
/** Deletes an entry of a day older than the device keeps, straight on the server (online only). */
export const deleteServerEntry = async (id: string, signal?: AbortSignal): Promise<void> => {
  await request<null>('DELETE', `/api/entries/${enc(id)}`, undefined, signal)
}

// Sync
export const pullSync = async (since: number, entriesFrom: string, limit: number, signal?: AbortSignal): Promise<SyncPullView> =>
  (await request<SyncPullView>('GET', `/api/sync/pull?since=${since}&entriesFrom=${enc(entriesFrom)}&limit=${limit}`, undefined, signal)).data
export const pushSync = async (ops: PushOp[], signal?: AbortSignal): Promise<SyncPushView> =>
  (await request<SyncPushView>('POST', '/api/sync/push', { ops }, signal)).data

// Health
export const getHealth = async (signal?: AbortSignal): Promise<HealthView> =>
  (await request<HealthView>('GET', '/api/health', undefined, signal)).data

// Label recognition (stage 2)
/** Sends a label photo as the multipart field `image`; the server writes nothing. */
export const recognize = async (image: Blob, signal?: AbortSignal): Promise<RecognitionView> => {
  const body = new FormData()
  body.append('image', image, 'label.jpg')
  return (await request<RecognitionView>('POST', '/api/recognitions', body, signal)).data
}
/** Asks Hermes for typical values of the named food (design item 75); the server writes nothing. */
export const estimateByName = async (food: EstimateRequest, signal?: AbortSignal): Promise<EstimateView> =>
  (await request<EstimateView>('POST', '/api/recognitions/by-name', food, signal)).data
/** The backend estimates the entire meal without looking up or creating foods. */
export const estimateQuickMeal = async (description: string, signal: AbortSignal): Promise<QuickMealEstimate> =>
  (await request<QuickMealEstimate>('POST', '/api/recognitions/quick-meal', { description }, signal)).data
/** Voice entry (design item 77): Hermes matches the spoken text to the user's foods; the server writes nothing. */
export const entryText = async (body: EntryTextRequest, signal?: AbortSignal): Promise<EntryTextView> =>
  (await request<EntryTextView>('POST', '/api/recognitions/entry-text', body, signal)).data

// Open Food Facts lookup (design: Barcodes)

/**
 * The lookup's outcome by the server's status and `category`:
 * - `found`: the product, as a proposal for the create form;
 * - `not_found`, `disabled`, `rate_limited`: as the categories say;
 * - `failed`: Open Food Facts didn't answer usably (`timeout`, `unreachable`, `upstream_error`,
 *   `invalid_response`);
 * - `server_unreachable`: no answer from the CalCalc server itself;
 * - `error`: anything else (an invalid code, an unexpected answer), with its message.
 * A cancelled request throws `ApiError` `aborted`, and a version mismatch `reload`.
 */
export type OpenFoodFactsResult =
  | { kind: 'found'; lookup: OpenFoodFactsLookup }
  | { kind: 'not_found' | 'disabled' | 'rate_limited' | 'server_unreachable' }
  | { kind: 'failed'; category: string }
  | { kind: 'error'; message: string }

const OFF_FAILURES = new Set(['timeout', 'unreachable', 'upstream_error', 'invalid_response'])

export async function lookupOpenFoodFacts(code: string, signal?: AbortSignal): Promise<OpenFoodFactsResult> {
  try {
    const { data } = await request<OpenFoodFactsLookup>('GET', `/api/barcodes/${enc(code)}/openfoodfacts`, undefined, signal)
    return { kind: 'found', lookup: data }
  } catch (error) {
    if (!(error instanceof ApiError) || error.kind === 'aborted' || error.kind === 'reload') {
      throw error
    }
    if (error.kind === 'unreachable') {
      return { kind: 'server_unreachable' }
    }
    const category = error.category
    if (category === 'not_found' || category === 'disabled' || category === 'rate_limited') {
      return { kind: category }
    }
    if (category && OFF_FAILURES.has(category)) {
      return { kind: 'failed', category }
    }
    const field = error.fieldErrors.barcode?.[0]
    return { kind: 'error', message: field ?? error.message }
  }
}
