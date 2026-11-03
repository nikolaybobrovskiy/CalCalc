// Search text normalisation, the same as SearchText.Normalize on the server (design item 15):
// trim, collapse inner whitespace to one space, lower-case, and ё → е.
export function normalizeSearch(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase().replace(/ё/g, 'е')
}
