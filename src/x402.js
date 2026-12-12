// Copyright 2026 The qvac-wdk-bridge authors
// SPDX-License-Identifier: Apache-2.0

import { BridgeError, CODES } from './errors.js'
import { parseUnits, formatUnits } from './amount.js'
import { normalizeAddress, sameAddress } from './address.js'
import { redact } from './redact.js'
import { strictArgs } from './tools.js'

/**
 * @typedef {Object} X402Signer
 * @property {string} address
 * @property {(data: object) => Promise<string>} signTypedData
 */

/**
 * @typedef {Object} X402Config
 * @property {(signer: X402Signer) => (url: string, init?: object) => Promise<{ ok: boolean, status: number, url?: string, redirected?: boolean, text: () => Promise<string> }>} [createFetch]
 *   Builds a fetch that pays with the given signer, for example
 *   `(signer) => wrapFetchWithPayment(fetch, clientWith(signer))` from `@x402/fetch`. The
 *   bridge calls it once per `pay_resource` call with a signer bound to that request, so
 *   the confirmation shows the URL the payment is for and nothing else. Preferred.
 * @property {(url: string, init?: object) => Promise<{ ok: boolean, status: number, url?: string, redirected?: boolean, text: () => Promise<string> }>} [fetch]
 *   A ready fetch that pays through `await bridge.x402Signer()`. The shared signer cannot
 *   see which request a payment belongs to: while a `pay_resource` call is in flight, the
 *   first authorization it is asked for is shown with that call's URL. Use `createFetch`
 *   if host code also pays through the signer at the same time.
 * @property {string[]} [allowedOrigins] - Origins the model may ask to pay, such as
 *   "https://api.example.com". Empty means none.
 * @property {string} [perPayment] - Cap for one payment, in token units (default "0.10").
 * @property {string} [autoApproveUpTo] - Payments at or under this amount skip the
 *   confirmation (default "0": always ask).
 * @property {number} [maxPaymentsPerDay] - Default 20.
 * @property {number} [maxValiditySec] - Longest authorization lifetime to sign (default 900).
 * @property {string[]} [payees] - If set, the only addresses that may be paid.
 * @property {number} [maxResponseChars] - How much of the response the model sees (default 2000).
 */

// EIP-3009 TransferWithAuthorization, field for field. The order and the types are part
// of the struct hash, so anything else is a different struct.
const AUTH_TYPE = Object.freeze([
  ['from', 'address'], ['to', 'address'], ['value', 'uint256'],
  ['validAfter', 'uint256'], ['validBefore', 'uint256'], ['nonce', 'bytes32']
])
const NONCE_RE = /^0x[0-9a-fA-F]{64}$/
const ORIGIN_RE = /^(https?):\/\/([A-Za-z0-9.-]+|\[[0-9a-fA-F:]+\])(?::(\d{1,5}))?(?:[/?#]|$)/
// Signer calls allowed to wait for the mutex. More than this is refused with BUSY.
const MAX_WAITING = 16
// Extra text scanned past the cut, so a secret that straddles it is still matched whole.
const REDACT_MARGIN = 1024

function isAuthorizationType (list) {
  return Array.isArray(list) && list.length === AUTH_TYPE.length && list.every((field, i) =>
    field !== null && typeof field === 'object' && Object.keys(field).length === 2 &&
    field.name === AUTH_TYPE[i][0] && field.type === AUTH_TYPE[i][1])
}

function toBigInt (value) {
  if (typeof value === 'bigint') return value
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value)
  if (typeof value === 'string' && /^(?:\d+|0x[0-9a-fA-F]+)$/.test(value)) return BigInt(value)
  return null
}

/**
 * @param {string} url
 * @returns {string | null} "scheme://host[:port]" in lowercase, or null when the URL has
 *   credentials, another scheme, or does not parse.
 */
export function originOf (url) {
  if (typeof url !== 'string' || /\s/.test(url) || /[@\\]/.test(url.split(/[/?#]/, 3).join('/'))) return null
  const m = url.match(ORIGIN_RE)
  if (!m) return null
  const defaultPort = m[1] === 'https' ? '443' : '80'
  return `${m[1]}://${m[2].toLowerCase()}${m[3] && m[3] !== defaultPort ? ':' + m[3] : ''}`
}

export function createX402 ({ wallet, chain, tokenTable, policy, audit, askUser, ownAddress, state, lock, now, t, deny, outcome, config, redactOptions }) {
  const enabled = Boolean(config)
  const cfg = { perPayment: '0.10', autoApproveUpTo: '0', maxPaymentsPerDay: 20, maxValiditySec: 900, maxResponseChars: 2000, ...config }
  if (cfg.createFetch !== undefined && typeof cfg.createFetch !== 'function') throw new BridgeError(CODES.INVALID_CONFIG, 'x402.createFetch must be a function')
  if (cfg.fetch !== undefined && typeof cfg.fetch !== 'function') throw new BridgeError(CODES.INVALID_CONFIG, 'x402.fetch must be a function')
  const origins = new Set()
  for (const entry of cfg.allowedOrigins ?? []) {
    const origin = originOf(entry)
    if (!origin) throw new BridgeError(CODES.INVALID_CONFIG, `x402.allowedOrigins has an invalid origin: ${entry}`)
    origins.add(origin)
  }
  const payees = cfg.payees ? new Set(cfg.payees.map((p) => {
    const address = normalizeAddress(p)
    if (!address) throw new BridgeError(CODES.INVALID_CONFIG, `x402.payees has an invalid address: ${p}`)
    return address
  })) : null

  // `context` is the pay_resource call this signature belongs to, or null.
  function refuse (context, code, message, status = 'denied') {
    audit.record(status, { code, kind: 'x402' })
    if (context && !context.denial) context.denial = { status, code, reason: message }
    return new BridgeError(code, message)
  }

  /**
   * The checks, the confirmation and the signature for one authorization. Runs only
   * inside the mutex, so the ledger it checks cannot change before it reserves.
   */
  async function authorize (data, context) {
    let account
    try {
      account = await wallet()
    } catch (err) {
      throw refuse(context, CODES.WALLET_ERROR, String(err && err.message), 'failed')
    }
    if (typeof account.signTypedData !== 'function') throw refuse(context, CODES.X402_NOT_CONFIGURED, 'account cannot sign typed data')
    const { domain, types, message, primaryType } = data ?? {}
    const isAuthorization = domain && typeof domain === 'object' && message && typeof message === 'object' &&
      types && typeof types === 'object' && isAuthorizationType(types.TransferWithAuthorization) &&
      (primaryType === undefined || primaryType === 'TransferWithAuthorization') &&
      Object.keys(types).every((name) => name === 'TransferWithAuthorization' || name === 'EIP712Domain')
    if (!isAuthorization) throw refuse(context, CODES.TYPED_DATA_NOT_ALLOWED, 'only EIP-3009 TransferWithAuthorization is signed')

    const token = Object.values(tokenTable).find((tk) => sameAddress(tk.address, domain.verifyingContract))
    if (!token) throw refuse(context, CODES.TOKEN_NOT_ALLOWED, 'the payment asset is not an allowed token')
    const chainIdRaw = toBigInt(domain.chainId)
    const chainId = chainIdRaw !== null && chainIdRaw <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(chainIdRaw) : -1
    const value = toBigInt(message.value)
    const validAfter = toBigInt(message.validAfter)
    const validBefore = toBigInt(message.validBefore)
    const payTo = normalizeAddress(message.to)
    let from
    try {
      from = await ownAddress()
    } catch (err) {
      throw refuse(context, CODES.WALLET_ERROR, String(err && err.message), 'failed')
    }
    if (value === null || value <= 0n || validAfter === null || validBefore === null || !payTo ||
      !sameAddress(message.from, from) || typeof message.nonce !== 'string' || !NONCE_RE.test(message.nonce)) {
      throw refuse(context, CODES.TYPED_DATA_NOT_ALLOWED, 'the authorization is malformed or not from this wallet')
    }
    if (sameAddress(payTo, from)) throw refuse(context, CODES.SELF_SEND, 'the payee is the wallet itself')
    if (payees && !payees.has(payTo)) throw refuse(context, CODES.PAYEE_NOT_ALLOWED, 'the payee is not allowed')
    const nowSec = BigInt(Math.floor(now() / 1000))
    if (validBefore <= nowSec || validBefore > nowSec + BigInt(cfg.maxValiditySec)) {
      throw refuse(context, CODES.VALIDITY_TOO_LONG, 'the authorization is expired or valid for too long')
    }

    const perPayment = parseUnits(cfg.perPayment, token.decimals)
    if (perPayment === null) throw new BridgeError(CODES.INVALID_CONFIG, 'x402.perPayment is not a valid amount for this token')
    const intent = { token: token.key, amount: value, chainId, kind: 'x402', perTxOverride: perPayment, maxOps: cfg.maxPaymentsPerDay }
    const checked = await policy.check(intent)
    if (!checked.ok) throw refuse(context, checked.code, checked.reason)

    const summary = Object.freeze({
      kind: 'x402',
      id: `x402-${now()}-${++state.counter}`,
      chain: Object.freeze({ ...chain }),
      token,
      amount: formatUnits(value, token.decimals),
      amountBaseUnits: value,
      from,
      payTo,
      resource: context ? context.url : null,
      origin: context ? context.origin : null,
      validBefore: Number(validBefore),
      spentToday: formatUnits(checked.spent, token.decimals),
      dailyLimit: formatUnits(checked.daily, token.decimals),
      expiresAt: now() + policy.config.proposalTtlMs
    })
    const facts = { id: summary.id, token: token.key, amount: value, payTo, origin: summary.origin }
    const auto = parseUnits(cfg.autoApproveUpTo, token.decimals) ?? 0n
    if (value <= auto) {
      audit.record('auto_approved', facts)
    } else {
      audit.record('confirm_shown', facts)
      const answer = await askUser(summary)
      if (!answer.approved) throw refuse(context, answer.code, 'user did not approve the payment', 'rejected')
      audit.record('user_approved', { id: summary.id })
    }

    // Check and reserve in one step, with or without a confirmation before it.
    const committed = await policy.commit(intent)
    if (!committed.ok) throw refuse(context, committed.code, committed.reason)

    // What the wallet signs is rebuilt from the checked values: the canonical type and
    // the six message fields, nothing the caller added.
    const typedData = {
      domain,
      types: { TransferWithAuthorization: AUTH_TYPE.map(([name, type]) => ({ name, type })) },
      message: { from: message.from, to: message.to, value: message.value, validAfter: message.validAfter, validBefore: message.validBefore, nonce: message.nonce }
    }
    const ticket = Object.freeze({ operation: 'signTypedData', verifyingContract: token.address, chainId, from, payTo, nonce: message.nonce.toLowerCase(), amount: value })
    state.ticket = ticket
    let signature
    try {
      // WDK takes { domain, types, message }; EIP712Domain is implied by the domain.
      signature = await account.signTypedData(typedData)
    } catch (err) {
      if (err && err.name === 'PolicyViolationError') await policy.release(committed.entry)
      throw refuse(context, CODES.WALLET_ERROR, String(err && err.message), 'failed')
    } finally {
      if (state.ticket === ticket) state.ticket = null
    }
    audit.record('x402_signed', facts)
    if (context) context.payments.push(summary)
    return signature
  }

  /**
   * Signs one EIP-3009 `TransferWithAuthorization`, and nothing else, after the policy
   * check and the user's confirmation. A Permit, a Permit2 approval or any other typed
   * data is refused. Calls queue behind the bridge's mutex and run one at a time, so
   * parallel payments cannot pass the 24-hour cap or the payment count together.
   *
   * @param {{ domain: object, types: object, message: object, primaryType?: string }} data
   * @param {object | null} context - The pay_resource call this signer is bound to.
   * @returns {Promise<string>} The signature.
   */
  async function signTypedData (data, context) {
    if (lock.pending >= MAX_WAITING) throw refuse(context, CODES.BUSY, 'too many payments are waiting')
    return lock.run(() => authorize(data, context))
  }

  // The shared signer has no request to go with a payment. While a pay_resource made
  // through `x402.fetch` is in flight, its first authorization is taken to be that call's.
  function claimShared () {
    const context = state.resource
    if (!context || context.bound || context.claimed) return null
    context.claimed = true
    return context
  }

  /**
   * @returns {Promise<X402Signer>} The signer shape `@x402/evm` expects, with a synchronous address.
   */
  async function signer () {
    return { address: await ownAddress(), signTypedData: (data) => signTypedData(data, claimShared()) }
  }

  /**
   * Runs a `pay_resource` call: origin allowlist, then the paying fetch. The price is
   * whatever the server's 402 response says; the signer above checks and confirms it.
   *
   * @param {unknown} rawArgs - `{ url }`.
   */
  async function payResource (rawArgs) {
    if (!enabled || (typeof cfg.createFetch !== 'function' && typeof cfg.fetch !== 'function')) {
      return deny('denied', CODES.X402_NOT_CONFIGURED, 'x402.createFetch or x402.fetch is not configured')
    }
    const args = strictArgs(rawArgs, ['url'])
    const origin = args && originOf(args.url)
    if (!origin || !origins.has(origin)) return deny('denied', CODES.HOST_NOT_ALLOWED, 'the URL is not on an allowed origin')
    // Same tick as taking the slot below: two calls cannot both pass.
    if (lock.pending > 0 || state.resource) return deny('denied', CODES.BUSY, 'another operation is in progress')

    const bound = typeof cfg.createFetch === 'function'
    const context = state.resource = { url: args.url, origin, bound, claimed: false, payments: [], denial: null }
    const denied = () => outcome(context.denial.status, { code: context.denial.code, reason: context.denial.reason, text: t(context.denial.code, {}, 'denied') })
    audit.record('x402_request', { origin })
    try {
      let response
      try {
        const pay = bound
          ? await cfg.createFetch({ address: await ownAddress(), signTypedData: (data) => signTypedData(data, context) })
          : cfg.fetch
        // A redirect could hand the request, and the payment, to a host that is not on
        // the allowlist. Redirects are not followed.
        response = await pay(args.url, { method: 'GET', redirect: 'manual' })
      } catch (err) {
        if (context.denial) return denied()
        return deny('failed', CODES.FETCH_FAILED, String(err && err.message), { audit: { origin } })
      }
      const paid = context.payments[0]
      // For a fetch that ignores `redirect`: an answer from anywhere else is not used.
      const landed = response && typeof response.url === 'string' && response.url !== '' ? originOf(response.url) : origin
      if (response && (response.redirected === true || landed !== origin)) {
        return deny('denied', CODES.HOST_NOT_ALLOWED, 'the request was redirected; the response was discarded', { summary: paid, audit: { origin, redirected: true, paid: Boolean(paid) } })
      }
      if (!response || !response.ok) {
        if (context.denial && !paid) return denied()
        return deny('failed', CODES.FETCH_FAILED, `the server answered ${response && response.status}`, { summary: paid, audit: { origin } })
      }
      let raw
      try {
        raw = String(await response.text())
      } catch (err) {
        return deny('failed', CODES.FETCH_FAILED, String(err && err.message), { summary: paid, audit: { origin } })
      }
      // Redact first, then cut: a key or a mnemonic that straddles the cut is still whole
      // when the patterns run.
      const body = redact(raw.slice(0, cfg.maxResponseChars + REDACT_MARGIN), redactOptions).text.slice(0, cfg.maxResponseChars)
      const host = origin.replace(/^https?:\/\//, '')
      return outcome(paid ? 'paid' : 'fetched', {
        summary: paid,
        data: body,
        modelData: body,
        text: paid ? t('paid', { amount: paid.amount, symbol: paid.token.symbol, host }) : t('fetched', { host })
      })
    } finally {
      state.resource = null
    }
  }

  return { enabled, signer, payResource }
}
