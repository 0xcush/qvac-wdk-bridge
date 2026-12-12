// Copyright 2026 The qvac-wdk-bridge authors
// SPDX-License-Identifier: Apache-2.0

import { keccak256 } from './keccak.js'

const GENESIS = '0'.repeat(64)

function plain (value) {
  if (typeof value === 'bigint') return value.toString()
  if (Array.isArray(value)) return value.map(plain)
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = plain(value[key])
    }
    return out
  }
  return value
}

/**
 * @typedef {Object} AuditEntry
 * @property {number} seq
 * @property {number} ts - Milliseconds since the epoch.
 * @property {string} type
 * @property {Record<string, unknown>} data - Structured facts only. Never prompt text,
 *   model output, or key material.
 * @property {string} prev - Hash of the previous entry.
 * @property {string} hash - keccak256 of prev, seq, ts, type and data.
 */

function digest (prev, seq, ts, type, data) {
  return keccak256(prev + JSON.stringify([seq, ts, type, data]))
}

/**
 * An append-only, hash-chained log. Each entry commits to the one before it, so removing
 * or editing an entry is detectable with {@link verifyAuditLog}. It does not stop someone
 * who can rewrite the whole log; export the entries if you need that.
 *
 * @param {{ sink?: (entry: AuditEntry) => void, now?: () => number, maxEntries?: number }} [options]
 */
export function createAuditLog (options = {}) {
  const now = options.now ?? Date.now
  const max = options.maxEntries ?? 1000
  /** @type {AuditEntry[]} */
  const entries = []
  let prev = GENESIS
  let seq = 0

  return {
    /**
     * @param {string} type
     * @param {Record<string, unknown>} [data]
     * @returns {AuditEntry}
     */
    record (type, data = {}) {
      const clean = plain(data)
      const ts = now()
      const entry = Object.freeze({ seq, ts, type, data: clean, prev, hash: digest(prev, seq, ts, type, clean) })
      seq++
      prev = entry.hash
      entries.push(entry)
      if (entries.length > max) entries.shift()
      if (options.sink) {
        try { options.sink(entry) } catch { /* a failing sink must not change wallet behaviour */ }
      }
      return entry
    },
    /** @returns {AuditEntry[]} */
    entries () {
      return entries.slice()
    }
  }
}

/**
 * @param {AuditEntry[]} entries - Consecutive entries, oldest first.
 * @returns {boolean} True when every entry hashes correctly and links to its predecessor.
 */
export function verifyAuditLog (entries) {
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    if (i > 0 && (e.prev !== entries[i - 1].hash || e.seq !== entries[i - 1].seq + 1)) return false
    if (digest(e.prev, e.seq, e.ts, e.type, plain(e.data)) !== e.hash) return false
  }
  return true
}
