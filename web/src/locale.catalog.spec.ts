import { expect, it } from 'vitest'
import { systemMessages } from './locales/system'
import { uiMessages } from './locales/ui'

it('preserves every source interpolation placeholder in Russian translations', () => {
  const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort()
  for (const catalog of [systemMessages, uiMessages]) {
    for (const [source, translated] of Object.entries(catalog)) {
      expect(translated.trim(), source).not.toBe('')
      expect(placeholders(translated), source).toEqual(placeholders(source))
    }
  }
})
