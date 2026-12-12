// Copyright 2026 The qvac-wdk-bridge authors
// SPDX-License-Identifier: Apache-2.0

// Money is never a float here. Amounts travel as decimal strings and become BigInt base
// units through one strict parser; anything that would need rounding is rejected.

export const DECIMAL_RE = /^(?:0|[1-9]\d{0,29})(?:\.\d{1,30})?$/

/**
 * @param {unknown} value - A decimal string such as "5" or "12.50".
 * @param {number} decimals - The token's decimals.
 * @returns {bigint | null} Base units, or null when the string is not a positive amount
 *   that the token can represent exactly.
 */
export function parseUnits (value, decimals) {
  if (typeof value !== 'string' || !DECIMAL_RE.test(value)) return null
  const [whole, frac = ''] = value.split('.')
  const trimmed = frac.replace(/0+$/, '')
  if (trimmed.length > decimals) return null
  const units = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(trimmed.padEnd(decimals, '0') || '0')
  return units > 0n ? units : null
}

/**
 * @param {bigint} units
 * @param {number} decimals
 * @returns {string} The shortest exact decimal string.
 */
export function formatUnits (units, decimals) {
  const neg = units < 0n
  const abs = neg ? -units : units
  const base = 10n ** BigInt(decimals)
  const frac = (abs % base).toString().padStart(decimals, '0').replace(/0+$/, '')
  return (neg ? '-' : '') + (abs / base).toString() + (frac ? '.' + frac : '')
}

/**
 * Canonical form of a decimal string, for comparing what the user typed with what the
 * model proposed ("5.0" and "5" are the same amount).
 *
 * @param {string} value
 * @returns {string | null}
 */
export function canonicalDecimal (value) {
  if (typeof value !== 'string' || !DECIMAL_RE.test(value)) return null
  const [whole, frac = ''] = value.split('.')
  const trimmed = frac.replace(/0+$/, '')
  return trimmed ? whole + '.' + trimmed : whole
}
