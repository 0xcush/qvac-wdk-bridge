// Copyright 2026 The qvac-wdk-bridge authors
// SPDX-License-Identifier: Apache-2.0

// Operations fired at the same time. The caps, the counts and the wallet ticket must hold
// exactly as they do when the operations run one after another.

import test from 'node:test'
import assert from 'node:assert/strict'
import { CODES, createPolicy, createLock } from '../src/index.js'
import { makeBridge, fakeAccount, toolCall, USDT, SELF, ANA, STRANGER } from './helpers.js'

const SEND_5 = { token: 'USDT', amount: '5', to: 'Ana' }
const AUTH_TYPE = [
  { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
  { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }
]
const tick = () => new Promise((resolve) => setImmediate(resolve))
const settled = (promises) => Promise.allSettled(promises)
const codes = (results) => results.map((r) => (r.status === 'fulfilled' ? 'signed' : r.reason.code)).sort()

function authorization (clock, n, value = '1000000') {
  return {
    domain: { name: 'USDT0', version: '1', chainId: 9745, verifyingContract: USDT },
    types: { TransferWithAuthorization: AUTH_TYPE },
    primaryType: 'TransferWithAuthorization',
    message: { from: SELF, to: STRANGER, value, validAfter: '0', validBefore: String(Math.floor(clock.t / 1000) + 60), nonce: '0x' + n.toString(16).padStart(64, '0') }
  }
}

/** A ledger store whose load and save take a few turns of the event loop, like real storage. */
function slowStore () {
  let entries = []
  const store = {
    saves: 0,
    async load () {
      await tick()
      return entries.slice()
    },
    async save (next) {
      await tick()
      await tick()
      store.saves++
      entries = next.slice()
    },
    peek: () => entries.slice()
  }
  return store
}

function gate () {
  let open
  const promise = new Promise((resolve) => { open = resolve })
  return { promise, open }
}

test('lock: sections run one at a time, in order, and a failure does not block the next', async () => {
  const lock = createLock()
  const order = []
  const section = (name, fail) => lock.run(async () => {
    order.push(`${name}:start`)
    await tick()
    order.push(`${name}:end`)
    if (fail) throw new Error(name)
    return name
  })
  const all = [section('a'), section('b', true), section('c')]
  assert.equal(lock.pending, 3)
  const results = await settled(all)
  assert.deepEqual(order, ['a:start', 'a:end', 'b:start', 'b:end', 'c:start', 'c:end'])
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled'])
  assert.equal(lock.pending, 0)
})

test('policy: parallel reserve and release never lose a ledger entry', async () => {
  const store = slowStore()
  const clock = { t: 1_765_000_000_000 }
  const policy = createPolicy({ chain: { id: 9745 }, tokens: { USDT: { address: USDT, decimals: 6, perTx: '20', daily: '50' } }, store, now: () => clock.t })
  const entries = await Promise.all(Array.from({ length: 8 }, () => policy.reserve({ token: 'USDT', amount: 1_000000n, kind: 'send' })))
  assert.equal(store.peek().length, 8)
  assert.equal(await policy.spent('USDT'), 8_000000n)

  await Promise.all([
    policy.release(entries[0]),
    policy.reserve({ token: 'USDT', amount: 2_000000n, kind: 'x402' }),
    policy.release(entries[1]),
    policy.reserve({ token: 'USDT', amount: 3_000000n, kind: 'x402' })
  ])
  assert.equal(store.peek().length, 8)
  assert.equal(await policy.spent('USDT'), 11_000000n)
})

test('policy: parallel commits admit exactly what the cap and the count allow', async () => {
  const clock = { t: 1_765_000_000_000 }
  const make = (policy) => createPolicy({ chain: { id: 9745 }, tokens: { USDT: { address: USDT, decimals: 6, perTx: '20', daily: '50' } }, policy, store: slowStore(), now: () => clock.t })
  const intent = { token: 'USDT', amount: 20_000000n, to: ANA, isContact: true }

  const capped = make({ maxOpsPerDay: 100 })
  const byCap = await Promise.all(Array.from({ length: 6 }, () => capped.commit(intent)))
  assert.equal(byCap.filter((r) => r.ok).length, 2)
  assert.ok(byCap.filter((r) => !r.ok).every((r) => r.code === CODES.DAILY_LIMIT))
  assert.equal(await capped.spent('USDT'), 40_000000n)

  const counted = make({ maxOpsPerDay: 3 })
  const byCount = await Promise.all(Array.from({ length: 6 }, () => counted.commit({ ...intent, amount: 1_000000n })))
  assert.equal(byCount.filter((r) => r.ok).length, 3)
  assert.ok(byCount.filter((r) => !r.ok).every((r) => r.code === CODES.RATE_LIMIT))
  assert.equal(await counted.spent('USDT'), 3_000000n)
})

test('x402: two parallel signatures against a cap that fits one: exactly one signs', async () => {
  const { bridge, account, confirms, clock } = makeBridge({
    store: slowStore(),
    x402: { perPayment: '1', autoApproveUpTo: '1' },
    tokens: { USDT: { address: USDT, decimals: 6, perTx: '20', daily: '1.5' } }
  })
  const signer = await bridge.x402Signer()
  const results = await settled([signer.signTypedData(authorization(clock, 1)), signer.signTypedData(authorization(clock, 2))])
  assert.deepEqual(codes(results), [CODES.DAILY_LIMIT, 'signed'])
  assert.equal(account.count('signTypedData'), 1)
  assert.equal(confirms.length, 0)
  assert.equal(await bridge.spentToday('USDT'), '1')
})

test('x402: five parallel auto-approved payments stop at the 24-hour cap', async () => {
  const store = slowStore()
  const { bridge, account, clock } = makeBridge({
    store,
    x402: { perPayment: '1', autoApproveUpTo: '1' },
    tokens: { USDT: { address: USDT, decimals: 6, perTx: '20', daily: '2' } }
  })
  const signer = await bridge.x402Signer()
  const results = await settled(Array.from({ length: 5 }, (_, i) => signer.signTypedData(authorization(clock, i + 1))))
  assert.deepEqual(codes(results), [CODES.DAILY_LIMIT, CODES.DAILY_LIMIT, CODES.DAILY_LIMIT, 'signed', 'signed'])
  assert.equal(account.count('signTypedData'), 2)
  assert.equal(await bridge.spentToday('USDT'), '2')
  assert.equal(store.peek().length, 2)
  assert.equal(bridge.auditLog().filter((e) => e.type === 'x402_signed').length, 2)
})

test('x402: parallel payments stop at maxPaymentsPerDay', async () => {
  const { bridge, account, clock } = makeBridge({ store: slowStore(), x402: { autoApproveUpTo: '0.001', maxPaymentsPerDay: 3 } })
  const signer = await bridge.x402Signer()
  const results = await settled(Array.from({ length: 7 }, (_, i) => signer.signTypedData(authorization(clock, i + 1, '1000'))))
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 3)
  assert.ok(results.filter((r) => r.status === 'rejected').every((r) => r.reason.code === CODES.RATE_LIMIT))
  assert.equal(account.count('signTypedData'), 3)
  assert.equal(await bridge.spentToday('USDT'), '0.003')
})

test('x402: confirmations are shown one at a time, each with the amount spent so far', async () => {
  let open = 0
  let most = 0
  const seen = []
  const { bridge, account, clock } = makeBridge({
    x402: { perPayment: '1' },
    tokens: { USDT: { address: USDT, decimals: 6, perTx: '20', daily: '2.5' } },
    confirm: async (summary) => {
      most = Math.max(most, ++open)
      seen.push(summary.spentToday)
      await tick()
      open--
      return true
    }
  })
  const signer = await bridge.x402Signer()
  const results = await settled(Array.from({ length: 4 }, (_, i) => signer.signTypedData(authorization(clock, i + 1))))
  assert.equal(most, 1)
  // The third and fourth are over the cap before the user is asked.
  assert.deepEqual(seen, ['0', '1'])
  assert.deepEqual(codes(results), [CODES.DAILY_LIMIT, CODES.DAILY_LIMIT, 'signed', 'signed'])
  assert.equal(account.count('signTypedData'), 2)
})

test('a send waiting for the user and an x402 payment share one cap', async () => {
  const wait = gate()
  const account = fakeAccount()
  const { bridge, clock } = makeBridge({
    account,
    x402: { perPayment: '1', autoApproveUpTo: '1' },
    tokens: { USDT: { address: USDT, decimals: 6, perTx: '20', daily: '5.5' } },
    confirm: () => wait.promise
  })
  const signer = await bridge.x402Signer()
  const sending = bridge.send(SEND_5, { fromUser: true })
  await tick()
  // The payment queues behind the send. It does not sign while the send is open.
  const paying = settled([signer.signTypedData(authorization(clock, 1))])
  await tick()
  await tick()
  assert.equal(account.count('signTypedData'), 0)
  // A second send does not queue: it is refused.
  assert.equal((await bridge.send(SEND_5, { fromUser: true })).code, CODES.BUSY)

  wait.open(true)
  assert.equal((await sending).status, 'sent')
  // 5 of 5.5 is now spent, so the 1 USDT payment no longer fits.
  assert.deepEqual(codes(await paying), [CODES.DAILY_LIMIT])
  assert.equal(account.count('transfer'), 1)
  assert.equal(account.count('signTypedData'), 0)
  assert.equal(await bridge.spentToday('USDT'), '5')
})

test('the ticket belongs to the call in progress and is never overwritten by another', async () => {
  let policy
  const allows = (operation, arg) => policy.rules.filter((r) => r.operation === operation).some((r) => r.conditions.every((c) => c({ operation, args: [arg] })))
  const first = gate()
  const during = []
  const { bridge, clock } = makeBridge({
    account: fakeAccount({
      async transfer (options) {
        during.push(['transfer', allows('transfer', options), allows('signTypedData', dataA), allows('signTypedData', dataB)])
        return { hash: '0x01', fee: 1n }
      },
      async signTypedData (passed) {
        const mine = passed.message.nonce === dataA.message.nonce ? 'A' : 'B'
        if (mine === 'A') await first.promise
        during.push([mine, allows('signTypedData', dataA), allows('signTypedData', dataB), allows('transfer', { token: USDT, recipient: ANA, amount: 5_000000n })])
        return '0x01'
      }
    }),
    x402: { perPayment: '1', autoApproveUpTo: '1' }
  })
  policy = bridge.wdkPolicy()
  const dataA = authorization(clock, 0xa)
  const dataB = authorization(clock, 0xb)
  const signer = await bridge.x402Signer()

  const a = signer.signTypedData(dataA)
  const b = signer.signTypedData(dataB)
  for (let i = 0; i < 5; i++) await tick()
  // A is inside the wallet call. B is queued and has not replaced A's ticket.
  assert.equal(allows('signTypedData', dataA), true)
  assert.equal(allows('signTypedData', dataB), false)
  first.open()
  await Promise.all([a, b])
  assert.equal((await bridge.send(SEND_5, { fromUser: true })).status, 'sent')

  assert.deepEqual(during, [
    ['A', true, false, false],
    ['B', false, true, false],
    ['transfer', true, false, false]
  ])
  assert.equal(allows('signTypedData', dataA), false)
  assert.equal(allows('signTypedData', dataB), false)
  assert.equal(allows('transfer', { token: USDT, recipient: ANA, amount: 5_000000n }), false)
})

test('parallel sends: one runs, the rest are refused, the cap holds', async () => {
  const { bridge, account } = makeBridge({ store: slowStore() })
  const results = await Promise.all(Array.from({ length: 4 }, () => bridge.send(SEND_5, { fromUser: true })))
  assert.deepEqual(results.map((r) => r.code ?? r.status).sort(), [CODES.BUSY, CODES.BUSY, CODES.BUSY, 'sent'])
  assert.equal(account.count('transfer'), 1)
  assert.equal(await bridge.spentToday('USDT'), '5')
})

test('pay_resource in flight: a send and a second pay_resource are refused', async () => {
  const wait = gate()
  const ctx = makeBridge({
    x402: {
      allowedOrigins: ['https://api.example.com'],
      createFetch: () => async () => {
        await wait.promise
        return { ok: true, status: 200, text: async () => 'ok' }
      }
    }
  })
  const call = () => ctx.bridge.handleCompletion(toolCall('pay_resource', { url: 'https://api.example.com/a' }))
  const first = call()
  await tick()
  assert.equal((await ctx.bridge.send(SEND_5, { fromUser: true })).code, CODES.BUSY)
  assert.equal((await call()).code, CODES.BUSY)
  wait.open()
  assert.equal((await first).status, 'fetched')
  assert.equal((await ctx.bridge.send(SEND_5, { fromUser: true })).status, 'sent')
})

test('signer: a flood of waiting calls is refused, not queued without bound', async () => {
  const wait = gate()
  const { bridge, account, clock } = makeBridge({ x402: {}, confirm: () => wait.promise })
  const signer = await bridge.x402Signer()
  const calls = Array.from({ length: 20 }, (_, i) => signer.signTypedData(authorization(clock, i + 1, '1000')))
  const pending = settled(calls)
  await tick()
  wait.open(false)
  const results = await pending
  assert.equal(results.filter((r) => r.reason.code === CODES.BUSY).length, 4)
  assert.equal(results.filter((r) => r.reason.code === CODES.USER_REJECTED).length, 16)
  assert.equal(account.count('signTypedData'), 0)
})
