// The barcode rules on the device (design item 64, used by item 70): the same cases as the server's
// BarcodeTests, plus the UPC-E expansion.
import { describe, expect, it } from 'vitest'
import { BARCODE_CHECK_DIGIT_MESSAGE, BARCODE_LENGTH_MESSAGE, barcodeMessage, hasValidCheckDigit, normalizeBarcode, queryCodes, upcEToUpcA } from './barcode'

describe('normalizeBarcode', () => {
  it('keeps a valid EAN-13', () => {
    expect(normalizeBarcode('4600605012345')).toEqual({ code: '4600605012345', error: null })
  })

  it('removes spaces and hyphens', () => {
    expect(normalizeBarcode('4600 6050 12345').code).toBe('4600605012345')
    expect(normalizeBarcode('4600-605-012345').code).toBe('4600605012345')
  })

  it('stores a UPC-A code as its EAN-13 form', () => {
    expect(normalizeBarcode('036000291452').code).toBe('0036000291452')
  })

  it('keeps a valid EAN-8', () => {
    expect(normalizeBarcode('96385074').code).toBe('96385074')
  })

  it('reports a wrong check digit', () => {
    expect(normalizeBarcode('4600605012346')).toEqual({ code: null, error: 'check_digit' })
  })

  it('reports a wrong length or a letter', () => {
    expect(normalizeBarcode('46006050123').error).toBe('length')
    expect(normalizeBarcode('46006a5012345').error).toBe('length')
  })

  it('expands 8 typed digits that are not a valid EAN-8 as UPC-E', () => {
    expect(normalizeBarcode('04252614').code).toBe('0042100005264')
  })

  it('reads blank text as no barcode', () => {
    expect(normalizeBarcode('  ')).toEqual({ code: null, error: null })
    expect(normalizeBarcode(null)).toEqual({ code: null, error: null })
  })

  it('has the server messages', () => {
    expect(barcodeMessage('length')).toBe(BARCODE_LENGTH_MESSAGE)
    expect(barcodeMessage('check_digit')).toBe(BARCODE_CHECK_DIGIT_MESSAGE)
    expect(BARCODE_LENGTH_MESSAGE).toBe('Barcode must be 8, 12 or 13 digits')
    expect(BARCODE_CHECK_DIGIT_MESSAGE).toBe("Barcode check digit doesn't match: check the digits")
  })
})

describe('upcEToUpcA', () => {
  it('expands by the last of the six digits', () => {
    expect(upcEToUpcA('04252614')).toBe('042100005264')
    expect(hasValidCheckDigit('042100005264')).toBe(true)
  })

  it('refuses a number system other than 0 or 1', () => {
    expect(upcEToUpcA('24252614')).toBeNull()
  })
})

describe('queryCodes', () => {
  it('gives the code of a typed EAN-13', () => {
    expect(queryCodes('4600605012345')).toEqual(['4600605012345'])
  })

  it('gives both valid readings of 8 digits', () => {
    // 01234565 is a valid EAN-8 and also a valid UPC-E.
    expect(queryCodes('01234565')).toEqual(['01234565', '0012345000065'])
  })

  it('gives the one valid reading of 8 digits', () => {
    expect(queryCodes('04252614')).toEqual(['0042100005264'])
    expect(queryCodes('96385074')).toEqual(['96385074'])
  })

  it('is empty for a name or a wrong check digit', () => {
    expect(queryCodes('kefir')).toEqual([])
    expect(queryCodes('4600605012346')).toEqual([])
  })
})
