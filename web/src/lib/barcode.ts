// Product barcodes on the device (design: Barcodes, items 64 and 70). The same rules as the
// server's Domain/Barcode.cs: spaces and hyphens are removed; what remains must be 8, 12 or 13
// digits with a right GS1 check digit. 12 digits (UPC-A) get a leading 0. 8 digits are EAN-8 when
// that check digit is right, otherwise a UPC-E code expanded to its 13-digit form. A stored barcode
// is 8 or 13 digits.

export const BARCODE_LENGTH_MESSAGE = 'Barcode must be 8, 12 or 13 digits'
export const BARCODE_CHECK_DIGIT_MESSAGE = "Barcode check digit doesn't match: check the digits"

export type BarcodeError = 'length' | 'check_digit'

/** `code` null and `error` null: blank text, no barcode. */
export interface BarcodeResult {
  code: string | null
  error: BarcodeError | null
}

export function barcodeMessage(error: BarcodeError): string {
  return error === 'length' ? BARCODE_LENGTH_MESSAGE : BARCODE_CHECK_DIGIT_MESSAGE
}

function strip(text: string): string {
  return text.replace(/[ -]/g, '').trim()
}

function isDigits(text: string): boolean {
  return /^[0-9]+$/.test(text)
}

/** True when the last digit is the GS1 check digit of the others. */
export function hasValidCheckDigit(digits: string): boolean {
  if (digits.length < 2 || !isDigits(digits)) {
    return false
  }
  // From the right, leaving out the check digit, the weights are 3, 1, 3, 1, ...
  let sum = 0
  let weight = 3
  for (let i = digits.length - 2; i >= 0; i--) {
    sum += Number(digits[i]) * weight
    weight = weight === 3 ? 1 : 3
  }
  return (10 - (sum % 10)) % 10 === Number(digits[digits.length - 1])
}

/**
 * Expands an 8-digit UPC-E code (number system 0 or 1, six digits, check digit) to its 12-digit
 * UPC-A form by the last of the six digits, keeping the check digit. Null when it isn't 8 digits or
 * the number system is not 0 or 1.
 */
export function upcEToUpcA(upcE: string): string | null {
  if (upcE.length !== 8 || !isDigits(upcE) || (upcE[0] !== '0' && upcE[0] !== '1')) {
    return null
  }
  const d = upcE.slice(1, 7)
  let body: string
  switch (d[5]) {
    case '0':
    case '1':
    case '2':
      body = `${d[0]}${d[1]}${d[5]}0000${d[2]}${d[3]}${d[4]}`
      break
    case '3':
      body = `${d[0]}${d[1]}${d[2]}00000${d[3]}${d[4]}`
      break
    case '4':
      body = `${d[0]}${d[1]}${d[2]}${d[3]}00000${d[4]}`
      break
    default:
      body = `${d[0]}${d[1]}${d[2]}${d[3]}${d[4]}0000${d[5]}`
  }
  return upcE[0] + body + upcE[7]
}

/** The valid readings of 8, 12 or 13 digits, EAN-8 before UPC-E. */
function readings(digits: string): string[] {
  const result: string[] = []
  if (digits.length === 8) {
    if (hasValidCheckDigit(digits)) {
      result.push(digits)
    }
    const upcA = upcEToUpcA(digits)
    if (upcA && hasValidCheckDigit(upcA)) {
      result.push(`0${upcA}`)
    }
  } else if (digits.length === 12) {
    if (hasValidCheckDigit(digits)) {
      result.push(`0${digits}`)
    }
  } else if (hasValidCheckDigit(digits)) {
    result.push(digits)
  }
  return result
}

/** The stored form of a typed or scanned barcode, or why it isn't one. */
export function normalizeBarcode(text: string | null | undefined): BarcodeResult {
  if (text == null || text.trim() === '') {
    return { code: null, error: null }
  }
  const digits = strip(text)
  if (!isDigits(digits) || ![8, 12, 13].includes(digits.length)) {
    return { code: null, error: 'length' }
  }
  const code = readings(digits)[0] ?? null
  return code ? { code, error: null } : { code: null, error: 'check_digit' }
}

/**
 * The barcodes a search text can mean: for 8 digits both the EAN-8 and the UPC-E reading when
 * they are valid, for 12 or 13 digits the one code. Empty when the text isn't a barcode.
 */
export function queryCodes(q: string | null | undefined): string[] {
  if (q == null || q.trim() === '') {
    return []
  }
  const digits = strip(q)
  return isDigits(digits) && [8, 12, 13].includes(digits.length) ? readings(digits) : []
}
