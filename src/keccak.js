// Copyright 2026 The qvac-wdk-bridge authors
// SPDX-License-Identifier: Apache-2.0

// Keccak-256 (the pre-NIST padding Ethereum uses). Small BigInt implementation so the
// package needs no crypto dependency on Node, Bare or React Native. It hashes addresses
// and audit entries, a few hundred bytes at a time; it is not meant for bulk data.

const MASK = (1n << 64n) - 1n
const RATE = 136

const RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n
]
const ROTC = [1, 3, 6, 10, 15, 21, 28, 36, 45, 55, 2, 14, 27, 41, 56, 8, 25, 43, 62, 18, 39, 61, 20, 44]
const PILN = [10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4, 15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1]

function rotl (x, n) {
  const b = BigInt(n)
  return ((x << b) | (x >> (64n - b))) & MASK
}

function permute (s) {
  const bc = new Array(5)
  for (let round = 0; round < 24; round++) {
    for (let i = 0; i < 5; i++) bc[i] = s[i] ^ s[i + 5] ^ s[i + 10] ^ s[i + 15] ^ s[i + 20]
    for (let i = 0; i < 5; i++) {
      const t = bc[(i + 4) % 5] ^ rotl(bc[(i + 1) % 5], 1)
      for (let j = 0; j < 25; j += 5) s[j + i] ^= t
    }
    let t = s[1]
    for (let i = 0; i < 24; i++) {
      const j = PILN[i]
      const next = s[j]
      s[j] = rotl(t, ROTC[i])
      t = next
    }
    for (let j = 0; j < 25; j += 5) {
      for (let i = 0; i < 5; i++) bc[i] = s[j + i]
      for (let i = 0; i < 5; i++) s[j + i] ^= (~bc[(i + 1) % 5] & MASK) & bc[(i + 2) % 5]
    }
    s[0] ^= RC[round]
  }
}

/**
 * Encodes a string as UTF-8 without relying on a global TextEncoder.
 *
 * @param {string} text
 * @returns {Uint8Array}
 */
export function utf8 (text) {
  const out = []
  for (const ch of String(text)) {
    const c = ch.codePointAt(0)
    if (c < 0x80) out.push(c)
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63))
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
  }
  return Uint8Array.from(out)
}

/**
 * @param {Uint8Array | string} input - Bytes, or a string hashed as UTF-8.
 * @returns {string} The digest as 64 lowercase hex characters (no 0x prefix).
 */
export function keccak256 (input) {
  const data = typeof input === 'string' ? utf8(input) : input
  const padded = new Uint8Array(Math.ceil((data.length + 1) / RATE) * RATE)
  padded.set(data)
  padded[data.length] ^= 0x01
  padded[padded.length - 1] ^= 0x80

  const s = new Array(25).fill(0n)
  for (let off = 0; off < padded.length; off += RATE) {
    for (let i = 0; i < RATE / 8; i++) {
      let lane = 0n
      for (let b = 7; b >= 0; b--) lane = (lane << 8n) | BigInt(padded[off + i * 8 + b])
      s[i] ^= lane
    }
    permute(s)
  }

  let hex = ''
  for (let i = 0; i < 4; i++) {
    let lane = s[i]
    for (let b = 0; b < 8; b++) {
      hex += Number(lane & 0xffn).toString(16).padStart(2, '0')
      lane >>= 8n
    }
  }
  return hex
}
