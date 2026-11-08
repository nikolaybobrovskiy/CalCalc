import { expect, it } from 'vitest'

const styles = Object.values(import.meta.glob<string>('./styles/**/*.css', { query: '?raw', import: 'default', eager: true })).join('\n')
const base = import.meta.glob<string>('./styles/base.css', { query: '?raw', import: 'default', eager: true })['./styles/base.css']

it('keeps form text at least 16px even inside compact themes and picker labels', () => {
  // iPhone focus zoom is triggered by small control text, not the surrounding page text.
  expect(base).toMatch(/:root\s*\{[^}]*font-size:\s*16px;/)
  const input = base.match(/\.input\s*\{([^}]+)\}/)?.[1] ?? ''
  expect(input).toMatch(/font:\s*inherit;/)
  expect(input).toMatch(/font-size:\s*max\(1rem,\s*1em\);/)
  expect(input.indexOf('font-size:')).toBeGreaterThan(input.indexOf('font:'))
})

it('keeps date fields in the form width instead of using iOS native minimum sizing', () => {
  const date = base.match(/\.input\[type=['"]date['"]\]\s*\{([^}]+)\}/)?.[1] ?? ''
  // Native iOS date appearance can force content-box sizing despite the shared border-box rule.
  expect(date).toMatch(/-webkit-appearance:\s*none;/)
  expect(date).toMatch(/(?:^|\n)\s*appearance:\s*none;/)
  expect(date).toMatch(/min-width:\s*0;/)
  expect(date).toMatch(/max-width:\s*100%;/)
})

it('defines the six reference palettes without letting system dark mode replace explicit themes', () => {
  const palettes = {
    peach: ['#fff8f2', '#ffffffcc', '#3b2a28', '#8a6f6a', '#f0d9cf', '#ff7a59', '#ffffff', '#ffe1d6', '18px'],
    terminal: ['#0b0f0d', '#111a15', '#c9f5d9', '#5b7a69', '#1f3a2b', '#4cff91', '#04140a', '#12301f', '3px'],
    'violet-oled': ['#000000', '#16171c', '#f2f2f5', '#8b8f9a', '#26282f', '#8b6cff', '#ffffff', '#241e44', '16px'],
    ocean: ['#f5f8fc', '#e8eef6', '#14233a', '#5c6f8a', '#cfd9e6', '#2563eb', '#ffffff', '#dbe7ff', '12px'],
    paper: ['#faf7f0', '#f0ebdf', '#1c1a17', '#6e675b', '#d8d0bf', '#1c1a17', '#faf7f0', '#e6dfcd', '4px'],
    'sunset-card': ['#14101f', '#211a33', '#f3eefc', '#a79cc4', '#32294a', '#ff5ca8', '#1a0a14', '#3b1f3a', '16px'],
  }
  const tokens = ['color-bg', 'color-surface', 'color-text', 'color-muted', 'color-border', 'color-accent', 'color-accent-fg', 'color-accent-soft', 'radius']
  for (const [id, values] of Object.entries(palettes)) {
    const block = styles.match(new RegExp(`:root\\[data-theme=['"]${id}['"]\\]\\s*\\{([^}]+)\\}`))?.[1] ?? ''
    for (const [index, token] of tokens.entries()) {
      expect(block, `${id}: --${token}`).toMatch(new RegExp(`--${token}:\\s*${values[index]};`))
    }
    expect(block, `${id}: native controls`).toMatch(/color-scheme:\s*(light|dark);/)
  }

  expect(base).toMatch(/@media\s*\(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-theme\]\),\s*:root\[data-theme=['"]current['"]\]/)
})
