// Copyright 2026 The qvac-wdk-bridge authors
// SPDX-License-Identifier: Apache-2.0

import { keccak256 } from './keccak.js'

const HEX_ADDRESS = /^0x[0-9a-fA-F]{40}$/

/**
 * @param {string} address - A 0x-prefixed, 40-hex-character address in any case.
 * @returns {string} The EIP-55 checksummed form.
 */
export function toChecksumAddress (address) {
  const lower = address.slice(2).toLowerCase()
  const hash = keccak256(lower)
  let out = '0x'
  for (let i = 0; i < 40; i++) out += parseInt(hash[i], 16) >= 8 ? lower[i].toUpperCase() : lower[i]
  return out
}

/**
 * Validates an EVM address. All-lowercase and all-uppercase forms are accepted; a
 * mixed-case address must carry a valid EIP-55 checksum, which catches an address a
 * model has altered by a character.
 *
 * @param {unknown} value
 * @returns {string | null} The checksummed address, or null.
 */
export function normalizeAddress (value) {
  if (typeof value !== 'string' || !HEX_ADDRESS.test(value)) return null
  const body = value.slice(2)
  const checksummed = toChecksumAddress(value)
  if (body === body.toLowerCase() || body === body.toUpperCase()) return checksummed
  return checksummed === value ? checksummed : null
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function sameAddress (a, b) {
  return typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase()
}
