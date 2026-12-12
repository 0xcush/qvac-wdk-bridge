// Copyright 2026 The qvac-wdk-bridge authors
// SPDX-License-Identifier: Apache-2.0

import { BridgeError, CODES } from './errors.js'
import { parseUnits } from './amount.js'
import { normalizeAddress } from './address.js'
import { createLock } from './lock.js'

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * Policy defaults. They are deliberately small: a host app raises them on purpose.
 */
export const DEFAULT_POLICY = Object.freeze({
  /** Per-transaction cap for a token that sets none, in token units. */
  perTx: '10',
  /** Rolling 24-hour cap for a token that sets none, in token units. Sends and x402 payments share it. */
  daily: '25',
  /** 'contacts': only address-book entries. 'allowlist': contacts plus `allowlist`. 'any': any valid address. */
  recipients: 'contacts',
  /** State-changing operations allowed per rolling 24 hours. */
  maxOpsPerDay: 5,
  /** How long a proposal waits for the user before it expires. */
  proposalTtlMs: 120000,
  /** Require the amount and the recipient to appear in the user's own message. */
  requireGrounding: true
})

/**
 * @typedef {Object} TokenConfig
 * @property {string} address - The token contract.
 * @property {number} decimals
 * @property {string} [symbol] - Display symbol; defaults to the key.
 * @property {string} [perTx] - Per-transaction cap, decimal string in token units.
 * @property {string} [daily] - Rolling 24-hour cap, decimal string in token units.
 */

/**
 * @typedef {Object} PolicyConfig
 * @property {string} [perTx]
 * @property {string} [daily]
 * @property {'contacts' | 'allowlist' | 'any'} [recipients]
 * @property {string[]} [allowlist] - Extra recipient addresses for `recipients: 'allowlist'`.
 * @property {number[]} [chains] - Allowed chain ids. Defaults to the bridge's own chain.
 * @property {bigint} [maxFee] - Highest quoted network fee to accept, in the chain's native base
 *   units. It is checked against `quoteTransfer`; the fee the transfer then pays is capped by
 *   WDK's own `transferMaxFee` wallet setting, not by the bridge.
 * @property {number} [maxOpsPerDay]
 * @property {number} [proposalTtlMs]
 * @property {boolean} [requireGrounding]
 */

/**
 * @typedef {Object} LedgerEntry
 * @property {number} ts
 * @property {string} token - Token key.
 * @property {string} amount - Base units as a decimal string.
 * @property {string} kind - 'send' or 'x402'.
 */

/**
 * @typedef {Object} LedgerStore
 * @property {() => Promise<LedgerEntry[]> | LedgerEntry[]} load
 * @property {(entries: LedgerEntry[]) => Promise<void> | void} save
 *   Called with the whole list. One policy object serializes its own writes; a store
 *   shared by several bridges or processes needs its own locking.
 */

/** @returns {LedgerStore} A store that forgets on restart. Persist it in a real app. */
export function memoryStore () {
  let entries = []
  return { load: () => entries, save: (next) => { entries = next } }
}

function fail (code, message) {
  return { ok: false, code, reason: message }
}

/**
 * The deterministic part of the bridge. It never sees model text: it gets a validated
 * intent (token key, base-unit amount, checksummed address) and answers yes or no.
 *
 * @param {Object} input
 * @param {{ id: number, name?: string }} input.chain
 * @param {Record<string, TokenConfig>} input.tokens
 * @param {PolicyConfig} [input.policy]
 * @param {LedgerStore} [input.store]
 * @param {() => number} [input.now]
 */
export function createPolicy ({ chain, tokens, policy = {}, store = memoryStore(), now = Date.now }) {
  const cfg = { ...DEFAULT_POLICY, ...policy }
  if (!['contacts', 'allowlist', 'any'].includes(cfg.recipients)) {
    throw new BridgeError(CODES.INVALID_CONFIG, `policy.recipients must be 'contacts', 'allowlist' or 'any'`)
  }
  const chains = new Set(cfg.chains ?? [chain.id])
  const allowlist = new Set()
  for (const entry of cfg.allowlist ?? []) {
    const address = normalizeAddress(entry)
    if (!address) throw new BridgeError(CODES.INVALID_CONFIG, `policy.allowlist has an invalid address: ${entry}`)
    allowlist.add(address)
  }

  /** @type {Record<string, { perTx: bigint, daily: bigint }>} */
  const limits = Object.create(null)
  for (const [key, token] of Object.entries(tokens)) {
    const perTx = parseUnits(token.perTx ?? cfg.perTx, token.decimals)
    const daily = parseUnits(token.daily ?? cfg.daily, token.decimals)
    if (perTx === null || daily === null) {
      throw new BridgeError(CODES.INVALID_CONFIG, `token ${key}: perTx and daily must be positive decimal strings`)
    }
    limits[key] = { perTx, daily }
  }

  async function recent () {
    const cutoff = now() - DAY_MS
    return (await store.load()).filter((e) => e.ts > cutoff)
  }

  // Every ledger write is a load followed by a save. This queue runs them one at a time,
  // so two writers never start from the same list and drop each other's entry.
  const ledger = createLock()

  function evaluate (intent, entries) {
    const chainId = intent.chainId ?? chain.id
    if (!chains.has(chainId)) return fail(CODES.CHAIN_NOT_ALLOWED, `chain ${chainId} is not allowed`)
    const limit = limits[intent.token]
    if (!limit) return fail(CODES.TOKEN_NOT_ALLOWED, `token ${intent.token} is not allowed`)
    if (typeof intent.amount !== 'bigint' || intent.amount <= 0n) return fail(CODES.INVALID_ARGS, 'amount must be positive')

    if (intent.to !== undefined) {
      const allowed = cfg.recipients === 'any' || intent.isContact === true ||
        (cfg.recipients === 'allowlist' && allowlist.has(intent.to))
      if (!allowed) return fail(CODES.RECIPIENT_NOT_ALLOWED, 'recipient is not in the address book or allowlist')
    }

    const perTx = intent.perTxOverride !== undefined && intent.perTxOverride < limit.perTx ? intent.perTxOverride : limit.perTx
    if (intent.amount > perTx) return fail(CODES.PER_TX_LIMIT, 'amount is over the per-transaction limit')

    const kind = intent.kind ?? 'send'
    const maxOps = intent.maxOps ?? cfg.maxOpsPerDay
    if (entries.filter((e) => e.kind === kind).length >= maxOps) return fail(CODES.RATE_LIMIT, 'too many operations in the last 24 hours')
    const spent = entries.filter((e) => e.token === intent.token).reduce((sum, e) => sum + BigInt(e.amount), 0n)
    if (spent + intent.amount > limit.daily) return fail(CODES.DAILY_LIMIT, 'amount is over the 24-hour limit')

    if (cfg.maxFee !== undefined && intent.fee !== undefined && intent.fee > cfg.maxFee) {
      return fail(CODES.FEE_TOO_HIGH, 'network fee is over the limit')
    }
    return { ok: true, spent, daily: limit.daily }
  }

  return {
    config: Object.freeze({ ...cfg, chains: [...chains], allowlist: [...allowlist] }),
    limits,

    /**
     * @param {string} token - Token key.
     * @returns {Promise<bigint>} Base units spent or reserved in the last 24 hours.
     */
    async spent (token) {
      return (await recent()).filter((e) => e.token === token).reduce((sum, e) => sum + BigInt(e.amount), 0n)
    },

    /**
     * @param {Object} intent
     * @param {string} intent.token - Token key.
     * @param {bigint} intent.amount - Base units.
     * @param {string} [intent.to] - Checksummed recipient. Omit for checks that have no recipient rule.
     * @param {boolean} [intent.isContact]
     * @param {bigint} [intent.fee] - Quoted network fee in native base units.
     * @param {number} [intent.chainId]
     * @param {bigint} [intent.perTxOverride] - A tighter per-operation cap (x402 uses one).
     * @param {string} [intent.kind] - 'send' (default) or 'x402'. Each kind has its own operation count.
     * @param {number} [intent.maxOps] - Operation count limit for this kind; defaults to maxOpsPerDay.
     * @returns {Promise<{ ok: true, spent: bigint, daily: bigint } | { ok: false, code: string, reason: string }>}
     */
    async check (intent) {
      return evaluate(intent, await recent())
    },

    /**
     * The check and the reservation as one step: no other ledger write can land between
     * them. This is the last thing to run before a wallet call. If that call then fails
     * in an unknown state, the amount stays counted, which is the safe direction.
     *
     * @param {object} intent - Same shape as for {@link check}.
     * @returns {Promise<{ ok: true, spent: bigint, daily: bigint, entry: LedgerEntry } | { ok: false, code: string, reason: string }>}
     */
    commit (intent) {
      return ledger.run(async () => {
        const entries = await recent()
        const verdict = evaluate(intent, entries)
        if (!verdict.ok) return verdict
        const entry = { ts: now(), token: intent.token, amount: intent.amount.toString(), kind: intent.kind ?? 'send' }
        await store.save([...entries, entry])
        return { ...verdict, entry }
      })
    },

    /**
     * Records an operation against the 24-hour limits without checking them. Prefer
     * {@link commit}, which checks and records in one step.
     *
     * @param {{ token: string, amount: bigint, kind: string }} op
     * @returns {Promise<LedgerEntry>}
     */
    reserve (op) {
      return ledger.run(async () => {
        const entry = { ts: now(), token: op.token, amount: op.amount.toString(), kind: op.kind }
        await store.save([...(await recent()), entry])
        return entry
      })
    },

    /**
     * Gives a reservation back. Only for failures known to happen before anything was signed.
     *
     * @param {LedgerEntry} entry
     * @returns {Promise<void>}
     */
    release (entry) {
      return ledger.run(async () => {
        const entries = await recent()
        const index = entries.findIndex((e) => e.ts === entry.ts && e.token === entry.token && e.amount === entry.amount && e.kind === entry.kind)
        if (index >= 0) {
          entries.splice(index, 1)
          await store.save(entries)
        }
      })
    }
  }
}
