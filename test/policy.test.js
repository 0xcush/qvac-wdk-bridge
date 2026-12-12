// Copyright 2026 The qvac-wdk-bridge authors
// SPDX-License-Identifier: Apache-2.0

import test from 'node:test'
import assert from 'node:assert/strict'
import { createPolicy, DEFAULT_POLICY, CODES } from '../src/index.js'
import { USDT, ANA, STRANGER } from './helpers.js'

const HOUR = 3600_000

function make (policy = {}, tokens = { USDT: { address: USDT, decimals: 6, perTx: '20', daily: '50' } }) {
  const clock = { t: 1_765_000_000_000 }
  return { clock, policy: createPolicy({ chain: { id: 9745 }, tokens, policy, now: () => clock.t }) }
}

test('defaults are small and closed', () => {
  assert.deepEqual({ ...DEFAULT_POLICY }, { perTx: '10', daily: '25', recipients: 'contacts', maxOpsPerDay: 5, proposalTtlMs: 120000, requireGrounding: true })
  const { policy } = make({}, { USDT: { address: USDT, decimals: 6 } })
  assert.equal(policy.limits.USDT.perTx, 10_000000n)
  assert.equal(policy.limits.USDT.daily, 25_000000n)
})

test('token, chain and recipient allowlists', async () => {
  const { policy } = make()
  const base = { token: 'USDT', amount: 5_000000n, to: ANA, isContact: true }
  assert.equal((await policy.check(base)).ok, true)
  assert.equal((await policy.check({ ...base, token: 'DOGE' })).code, CODES.TOKEN_NOT_ALLOWED)
  assert.equal((await policy.check({ ...base, chainId: 1 })).code, CODES.CHAIN_NOT_ALLOWED)
  assert.equal((await policy.check({ ...base, to: STRANGER, isContact: false })).code, CODES.RECIPIENT_NOT_ALLOWED)

  const listed = make({ recipients: 'allowlist', allowlist: [STRANGER.toLowerCase()] }).policy
  assert.equal((await listed.check({ ...base, to: STRANGER, isContact: false })).ok, true)
  const open = make({ recipients: 'any' }).policy
  assert.equal((await open.check({ ...base, to: STRANGER, isContact: false })).ok, true)
})

test('per-transaction and rolling 24-hour limits', async () => {
  const { policy, clock } = make()
  const op = (amount) => ({ token: 'USDT', amount, to: ANA, isContact: true })
  assert.equal((await policy.check(op(20_000001n))).code, CODES.PER_TX_LIMIT)
  assert.equal((await policy.check(op(20_000000n))).ok, true)

  await policy.reserve({ token: 'USDT', amount: 20_000000n, kind: 'send' })
  await policy.reserve({ token: 'USDT', amount: 20_000000n, kind: 'send' })
  assert.equal(await policy.spent('USDT'), 40_000000n)
  assert.equal((await policy.check(op(10_000001n))).code, CODES.DAILY_LIMIT)
  assert.equal((await policy.check(op(10_000000n))).ok, true)

  clock.t += 24 * HOUR + 1
  assert.equal(await policy.spent('USDT'), 0n)
  assert.equal((await policy.check(op(20_000000n))).ok, true)
})

test('operation count limit, per kind', async () => {
  const { policy } = make({ maxOpsPerDay: 2 })
  const op = { token: 'USDT', amount: 1_000000n, to: ANA, isContact: true }
  await policy.reserve({ token: 'USDT', amount: 1_000000n, kind: 'send' })
  await policy.reserve({ token: 'USDT', amount: 1_000000n, kind: 'send' })
  assert.equal((await policy.check(op)).code, CODES.RATE_LIMIT)
  assert.equal((await policy.check({ token: 'USDT', amount: 1000n, kind: 'x402', maxOps: 20 })).ok, true)
})

test('fee cap and release', async () => {
  const { policy } = make({ maxFee: 1000n })
  const op = { token: 'USDT', amount: 1_000000n, to: ANA, isContact: true }
  assert.equal((await policy.check({ ...op, fee: 1001n })).code, CODES.FEE_TOO_HIGH)
  assert.equal((await policy.check({ ...op, fee: 1000n })).ok, true)
  const entry = await policy.reserve({ token: 'USDT', amount: 1_000000n, kind: 'send' })
  await policy.release(entry)
  assert.equal(await policy.spent('USDT'), 0n)
})

test('bad configuration is refused at construction', () => {
  assert.throws(() => make({ recipients: 'everyone' }), { code: CODES.INVALID_CONFIG })
  assert.throws(() => make({ allowlist: ['0x123'] }), { code: CODES.INVALID_CONFIG })
  assert.throws(() => make({}, { USDT: { address: USDT, decimals: 6, perTx: '-1' } }), { code: CODES.INVALID_CONFIG })
})
