import { describe, expect, it } from 'vitest'
import { newUuid } from './uuid'

const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

describe('newUuid', () => {
  it('uses randomUUID when the context has it', () => {
    const c = { randomUUID: () => '11111111-2222-4333-8444-555555555555', getRandomValues: crypto.getRandomValues.bind(crypto) }
    expect(newUuid(c)).toBe('11111111-2222-4333-8444-555555555555')
  })

  it('builds a v4 UUID from getRandomValues on plain HTTP, where randomUUID is missing', () => {
    const c = { getRandomValues: crypto.getRandomValues.bind(crypto) }
    const a = newUuid(c)
    const b = newUuid(c)
    expect(a).toMatch(V4)
    expect(b).toMatch(V4)
    expect(a).not.toBe(b)
  })
})
