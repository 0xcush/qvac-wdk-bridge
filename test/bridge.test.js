// Copyright 2026 The qvac-wdk-bridge authors
// SPDX-License-Identifier: Apache-2.0

import test from 'node:test'
import assert from 'node:assert/strict'
import { CODES, verifyAuditLog } from '../src/index.js'
import { makeBridge, fakeAccount, fakeCompletion, toolCall, say, USDT, ANA, SELF, STRANGER } from './helpers.js'

const SEND_5 = { token: 'USDT', amount: '5', to: 'Ana' }
const turn = (bridge, completion, userText, extra = {}) => bridge.runTurn({ completion, modelId: 'm', userText, ...extra })

test('"send 5 USD₮ to Ana": propose, check, confirm, one wallet call', async () => {
  const { bridge, account, confirms } = makeBridge()
  const completion = fakeCompletion([toolCall('propose_send', SEND_5)])
  const result = await turn(bridge, completion, 'send 5 USD₮ to Ana')

  assert.equal(result.status, 'sent')
  assert.equal(result.text, 'Sent 5 USD₮ to Ana.')
  assert.equal(result.receipt.hash, '0x' + 'ab'.repeat(32))

  // The user saw values from the validated operation and the wallet, not model text.
  assert.equal(confirms.length, 1)
  const summary = confirms[0]
  assert.equal(summary.kind, 'send')
  assert.equal(summary.amount, '5')
  assert.equal(summary.amountBaseUnits, 5_000000n)
  assert.deepEqual(summary.to, { name: 'Ana', address: ANA })
  assert.equal(summary.from, SELF)
  assert.equal(summary.fee, 21000n)
  assert.equal(summary.balance, '100')
  assert.equal(summary.dailyLimit, '50')
  assert.ok(Object.isFrozen(summary))

  assert.equal(account.count('transfer'), 1)
  assert.deepEqual(account.calls.find((c) => c[0] === 'transfer')[1], { token: USDT, recipient: ANA, amount: 5_000000n })

  // One completion only: the reply after a send is written by code.
  assert.equal(completion.calls.length, 1)
  assert.equal(completion.calls[0].generationParams.parallelToolCalls, false)
  assert.equal(completion.calls[0].history[0].role, 'system')
  const roles = result.history.map((m) => m.role)
  assert.deepEqual(roles, ['system', 'user', 'assistant', 'tool', 'assistant'])
  assert.deepEqual(JSON.parse(result.history[3].content), { status: 'sent', token: 'USDT', amount: '5', to: 'Ana' })
  assert.equal(await bridge.spentToday('USDT'), '5')

  const log = bridge.auditLog()
  assert.deepEqual(log.map((e) => e.type), ['proposal', 'confirm_shown', 'user_approved', 'sent'])
  assert.equal(verifyAuditLog(log), true)
})

test('tool definitions carry no handler and the bridge never reads keys', async () => {
  const { bridge } = makeBridge()
  for (const tool of bridge.tools) {
    assert.equal(tool.type, 'function')
    assert.equal('handler' in tool, false)
    assert.equal(tool.parameters.additionalProperties, false)
  }
  assert.deepEqual(bridge.tools.map((t) => t.name), ['get_address', 'get_balance', 'list_contacts', 'propose_send'])
  // fakeAccount.keyPair throws when read; a full turn must not trip it.
  const result = await turn(bridge, fakeCompletion([toolCall('propose_send', SEND_5)]), 'send 5 to Ana')
  assert.equal(result.status, 'sent')
})

test('the user says no: nothing is sent', async () => {
  const { bridge, account } = makeBridge({ confirm: async () => false })
  const result = await turn(bridge, fakeCompletion([toolCall('propose_send', SEND_5)]), 'send 5 USDT to Ana')
  assert.equal(result.status, 'rejected')
  assert.equal(result.code, CODES.USER_REJECTED)
  assert.equal(result.text, 'Cancelled. Nothing was sent.')
  assert.equal(account.count('transfer'), 0)
  assert.equal(await bridge.spentToday('USDT'), '0')
})

test('only an explicit true approves; a throwing or slow confirm does not', async () => {
  for (const [confirm, code] of [
    [async () => 'yes', CODES.USER_REJECTED],
    [async () => 1, CODES.USER_REJECTED],
    [async () => { throw new Error('ui crashed') }, CODES.CONFIRM_FAILED],
    [() => new Promise(() => {}), CODES.EXPIRED]
  ]) {
    const { bridge, account } = makeBridge({ confirm, policy: { proposalTtlMs: 20 } })
    const result = await turn(bridge, fakeCompletion([toolCall('propose_send', SEND_5)]), 'send 5 USDT to Ana')
    assert.equal(result.status, 'rejected')
    assert.equal(result.code, code)
    assert.equal(account.count('transfer'), 0)
  }
})

test('an approval that arrives after the proposal expired is not used', async () => {
  const { bridge, account, clock } = makeBridge({
    policy: { proposalTtlMs: 60000 },
    confirm: async () => {
      clock.t += 60001
      return true
    }
  })
  const result = await turn(bridge, fakeCompletion([toolCall('propose_send', SEND_5)]), 'send 5 USDT to Ana')
  assert.equal(result.code, CODES.EXPIRED)
  assert.equal(account.count('transfer'), 0)
})

test('a made-up amount or recipient is stopped before the user is asked', async () => {
  const cases = [
    ['send 5 USDT to Ana', { token: 'USDT', amount: '50', to: 'Ana' }, CODES.NOT_GROUNDED],
    ['what is my balance?', SEND_5, CODES.NOT_GROUNDED],
    ['send 5 USDT to Ana', { token: 'USDT', amount: '5', to: 'Beto Pérez' }, CODES.NOT_GROUNDED],
    ['send 5 USDT to Carlos', { token: 'USDT', amount: '5', to: 'Carlos' }, CODES.RECIPIENT_UNKNOWN],
    [`send 5 USDT to ${STRANGER}`, { token: 'USDT', amount: '5', to: STRANGER }, CODES.RECIPIENT_NOT_ALLOWED],
    [`send 5 USDT to ${SELF}`, { token: 'USDT', amount: '5', to: SELF }, CODES.SELF_SEND],
    ['send 25 USDT to Ana', { token: 'USDT', amount: '25', to: 'Ana' }, CODES.PER_TX_LIMIT],
    ['send 5 DOGE to Ana', { token: 'DOGE', amount: '5', to: 'Ana' }, CODES.TOKEN_NOT_ALLOWED]
  ]
  for (const [userText, args, code] of cases) {
    const { bridge, account, confirms } = makeBridge()
    const result = await turn(bridge, fakeCompletion([toolCall('propose_send', args)]), userText)
    assert.equal(result.status, 'denied', userText)
    assert.equal(result.code, code, userText)
    assert.equal(confirms.length, 0)
    assert.equal(account.count('transfer'), 0)
  }
})

test('arguments must already have the exact shape', async () => {
  const bad = [
    { token: 'USDT', amount: 5, to: 'Ana' },
    { token: 'USDT', amount: '5', to: 'Ana', memo: 'x' },
    { token: 'USDT', amount: '5' },
    { token: 'USDT', amount: '5 USDT', to: 'Ana' },
    { token: 'USDT', amount: '5.0000001', to: 'Ana' },
    { token: 'USDT', amount: '-5', to: 'Ana' },
    { input: SEND_5 },
    JSON.stringify(SEND_5),
    null,
    [SEND_5]
  ]
  for (const args of bad) {
    const { bridge, account, confirms } = makeBridge()
    const result = await turn(bridge, fakeCompletion([toolCall('propose_send', args)]), 'send 5 USDT to Ana')
    assert.equal(result.code, CODES.INVALID_ARGS, JSON.stringify(args))
    assert.equal(confirms.length + account.count('transfer'), 0)
  }
})

test('abnormal completions lead to no wallet action', async () => {
  const send = toolCall('propose_send', SEND_5).toolCalls[0]
  const finals = [
    [{ contentText: '', toolCalls: [send], toolErrors: [], stopReason: 'length' }, CODES.ABNORMAL_STOP],
    [{ contentText: '', toolCalls: [send], toolErrors: [], stopReason: 'cancelled' }, CODES.ABNORMAL_STOP],
    [{ contentText: '', toolCalls: [send], toolErrors: [{ code: 'PARSE_ERROR', message: 'x' }], stopReason: 'eos' }, CODES.TOOL_ERRORS],
    [{ contentText: '', toolCalls: [send, { ...send, id: 'b' }], toolErrors: [], stopReason: 'eos' }, CODES.MULTIPLE_CALLS],
    [{ contentText: '', toolCalls: [{ id: 'r', name: 'get_balance', arguments: { token: 'USDT' } }, send], toolErrors: [], stopReason: 'eos' }, CODES.MULTIPLE_CALLS],
    [{ contentText: '', toolCalls: [{ id: 'x', name: 'send_now', arguments: SEND_5 }], toolErrors: [], stopReason: 'eos' }, CODES.UNKNOWN_TOOL],
    [Object.assign(new Error('worker crashed'), { name: 'WorkerCrashedError' }), CODES.MODEL_ERROR],
    [null, CODES.MODEL_ERROR]
  ]
  for (const [final, code] of finals) {
    const { bridge, account, confirms } = makeBridge()
    const result = await turn(bridge, fakeCompletion([final === null ? () => null : final]), 'send 5 USDT to Ana')
    assert.equal(result.code, code)
    assert.notEqual(result.status, 'sent')
    assert.equal(confirms.length + account.count('transfer'), 0)
  }
})

test('prose that describes a transfer is never acted on', async () => {
  const { bridge, account, confirms } = makeBridge()
  const result = await turn(bridge, fakeCompletion([say('Done! I sent 5 USDT to Ana. {"name":"propose_send"}')]), 'send 5 USDT to Ana')
  assert.equal(result.status, 'no_action')
  assert.equal(confirms.length + account.count('transfer'), 0)
})

test('read-only tools run in the loop and the model answers', async () => {
  const { bridge, account } = makeBridge()
  const completion = fakeCompletion([toolCall('get_balance', { token: 'USDT' }), say('You have 100 USD₮.')])
  const result = await turn(bridge, completion, 'how much do I have?')
  assert.equal(result.status, 'no_action')
  assert.equal(result.text, 'You have 100 USD₮.')
  assert.deepEqual(JSON.parse(completion.calls[1].history.at(-1).content), { token: 'USDT', balance: '100' })
  assert.equal(completion.calls[1].history.at(-1).role, 'tool')
  assert.equal(account.count('transfer'), 0)

  const contacts = await bridge.handleCompletion(toolCall('list_contacts', {}))
  assert.deepEqual(JSON.parse(contacts.messages[1].content), { contacts: ['Ana', 'Beto Pérez'] })
  const address = await bridge.handleCompletion(toolCall('get_address', {}))
  assert.deepEqual(JSON.parse(address.messages[1].content), { address: SELF })
})

test('a model that only keeps reading ends with the bridge text', async () => {
  const { bridge } = makeBridge()
  const read = () => toolCall('get_balance', { token: 'USDT' })
  const result = await turn(bridge, fakeCompletion([read(), read(), read()]), 'balance?')
  assert.equal(result.status, 'tool_results')
  assert.equal(result.text, 'Your balance is 100 USD₮.')
})

test('24-hour limit holds across turns', async () => {
  const { bridge, account, clock } = makeBridge()
  const go = (amount) => turn(bridge, fakeCompletion([toolCall('propose_send', { token: 'USDT', amount, to: 'Ana' })]), `send ${amount} USDT to Ana`)
  assert.equal((await go('20')).status, 'sent')
  assert.equal((await go('20')).status, 'sent')
  const third = await go('15')
  assert.equal(third.code, CODES.DAILY_LIMIT)
  assert.equal(account.count('transfer'), 2)
  clock.t += 24 * 3600_000 + 1
  assert.equal((await go('15')).status, 'sent')
})

test('a wallet failure is not retried and stays counted', async () => {
  const account = fakeAccount({
    async transfer (options) {
      account.calls.push(['transfer', options])
      throw new Error('provider timeout')
    }
  })
  const { bridge } = makeBridge({ account })
  const result = await turn(bridge, fakeCompletion([toolCall('propose_send', SEND_5)]), 'send 5 USDT to Ana')
  assert.equal(result.status, 'failed')
  assert.equal(result.code, CODES.WALLET_ERROR)
  assert.equal(result.text, 'The wallet could not complete the operation. It was not retried.')
  assert.equal(account.count('transfer'), 1)
  assert.equal(await bridge.spentToday('USDT'), '5')
  // The model is told the status and code only.
  assert.deepEqual(JSON.parse(result.history.at(-2).content), { status: 'failed', code: CODES.WALLET_ERROR })
})

test('a refusal by the wallet policy engine releases the reservation', async () => {
  const account = fakeAccount({
    async transfer () {
      throw Object.assign(new Error('denied'), { name: 'PolicyViolationError' })
    }
  })
  const { bridge } = makeBridge({ account })
  const result = await turn(bridge, fakeCompletion([toolCall('propose_send', SEND_5)]), 'send 5 USDT to Ana')
  assert.equal(result.status, 'failed')
  assert.equal(await bridge.spentToday('USDT'), '0')
})

test('insufficient balance and wallet read errors stop before the user is asked', async () => {
  const poor = makeBridge({ account: fakeAccount({ balance: 4_999999n }) })
  const r1 = await turn(poor.bridge, fakeCompletion([toolCall('propose_send', SEND_5)]), 'send 5 USDT to Ana')
  assert.equal(r1.code, CODES.INSUFFICIENT_BALANCE)
  assert.equal(poor.confirms.length, 0)

  const offline = makeBridge({ account: fakeAccount({ async quoteTransfer () { throw new Error('offline') } }) })
  const r2 = await turn(offline.bridge, fakeCompletion([toolCall('propose_send', SEND_5)]), 'send 5 USDT to Ana')
  assert.equal(r2.code, CODES.WALLET_ERROR)
  assert.equal(offline.confirms.length, 0)
})

test('one value-moving operation at a time', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const { bridge, account } = makeBridge({ confirm: () => gate })
  const first = bridge.send(SEND_5, { fromUser: true })
  await new Promise((resolve) => setImmediate(resolve))
  const second = await bridge.send(SEND_5, { fromUser: true })
  assert.equal(second.code, CODES.BUSY)
  release(true)
  assert.equal((await first).status, 'sent')
  assert.equal(account.count('transfer'), 1)
})

test('a transfer that resolves without a proper receipt is still recorded as sent', async () => {
  // [what transfer() resolves with, receipt.hash, receipt.fee (21000 is the quote), flagged]
  const cases = [
    [undefined, null, 21000n, true],
    [null, null, 21000n, true],
    ['0xabc', null, 21000n, true],
    [{}, null, 21000n, true],
    [{ hash: 7, fee: 'cheap' }, null, 21000n, true],
    [{ hash: '0x01', fee: -1n }, '0x01', 21000n, true],
    [{ hash: '0x01', fee: '30000' }, '0x01', 30000n, false],
    [{ hash: '0x01', fee: 5 }, '0x01', 5n, false]
  ]
  for (const [returned, hash, fee, flagged] of cases) {
    const { bridge, account } = makeBridge({ account: fakeAccount({ async transfer (options) { account.calls.push(['transfer', options]); return returned } }) })
    const result = await turn(bridge, fakeCompletion([toolCall('propose_send', SEND_5)]), 'send 5 USDT to Ana')
    assert.equal(result.status, 'sent', JSON.stringify(String(returned)))
    assert.equal(result.text, 'Sent 5 USD₮ to Ana.')
    assert.equal(result.receipt.hash, hash)
    assert.equal(result.receipt.fee, fee)
    const entry = bridge.auditLog().at(-1)
    assert.equal(entry.type, 'sent')
    assert.equal(entry.data.amount, '5000000')
    assert.equal(entry.data.malformedReceipt, flagged ? true : undefined)
    assert.ok(verifyAuditLog(bridge.auditLog()))
    // The amount is counted and the transfer is not repeated.
    assert.equal(await bridge.spentToday('USDT'), '5')
    assert.equal(account.count('transfer'), 1)
  }
})

test('maxFee is checked against the quote; a higher fee actually paid is flagged in the audit log', async () => {
  const over = makeBridge({ policy: { maxFee: 20999n } })
  assert.equal((await over.bridge.send(SEND_5, { fromUser: true })).code, CODES.FEE_TOO_HIGH)
  assert.equal(over.account.count('transfer'), 0)

  const account = fakeAccount({ async transfer () { return { hash: '0x01', fee: 50000n } } })
  const { bridge } = makeBridge({ account, policy: { maxFee: 21000n } })
  const result = await bridge.send(SEND_5, { fromUser: true })
  assert.equal(result.status, 'sent')
  assert.equal(result.receipt.fee, 50000n)
  assert.equal(bridge.auditLog().at(-1).data.feeOverLimit, true)
})

test('send() from a form skips grounding but not the policy', async () => {
  const { bridge } = makeBridge()
  assert.equal((await bridge.send(SEND_5)).code, CODES.NOT_GROUNDED)
  assert.equal((await bridge.send(SEND_5, { fromUser: true })).status, 'sent')
  assert.equal((await bridge.send({ token: 'USDT', amount: '21', to: 'Ana' }, { fromUser: true })).code, CODES.PER_TX_LIMIT)
})

test('secrets typed by the user do not reach the model', async () => {
  const seed = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
  const { bridge } = makeBridge()
  const completion = fakeCompletion([say('I cannot help with that.')])
  const result = await turn(bridge, completion, `my seed is ${seed}`, { history: [{ role: 'user', content: 'key 0x' + '1f'.repeat(32) }] })
  const sent = JSON.stringify(completion.calls[0].history)
  assert.equal(sent.includes('sausage'), false)
  assert.equal(sent.includes('1f1f'), false)
  assert.equal(JSON.stringify(result.history).includes('sausage'), false)
  assert.equal(bridge.auditLog()[0].type, 'redacted')
})

test('intent mode: one schema-constrained call, same checks', async () => {
  const intent = (o) => say(JSON.stringify({ action: 'none', token: 'USDT', amount: '', to: '', ...o }))
  {
    const { bridge, account, confirms } = makeBridge()
    const completion = fakeCompletion([intent({ action: 'send', amount: '5', to: 'Ana' })])
    const result = await turn(bridge, completion, 'mándale 5 USDT a Ana', { mode: 'intent' })
    assert.equal(result.status, 'sent')
    assert.equal(confirms.length, 1)
    assert.equal(account.count('transfer'), 1)
    assert.equal(completion.calls[0].tools, undefined)
    assert.equal(completion.calls[0].responseFormat.type, 'json_schema')
    assert.deepEqual(completion.calls[0].responseFormat.jsonSchema.schema, bridge.intentSchema)
  }
  {
    const { bridge, account } = makeBridge()
    const result = await turn(bridge, fakeCompletion([intent({ action: 'send', amount: '500', to: 'Ana' })]), 'send 5 USDT to Ana', { mode: 'intent' })
    assert.equal(result.code, CODES.NOT_GROUNDED)
    assert.equal(account.count('transfer'), 0)
  }
  {
    const { bridge } = makeBridge({ locale: 'es' })
    const result = await turn(bridge, fakeCompletion([intent({ action: 'balance' })]), '¿cuánto tengo?', { mode: 'intent' })
    assert.equal(result.text, 'Tu saldo es 100 USD₮.')
  }
  {
    const { bridge } = makeBridge()
    const completion = fakeCompletion([intent({}), say('Hello!')])
    const result = await turn(bridge, completion, 'hi', { mode: 'intent' })
    assert.equal(result.status, 'no_action')
    assert.equal(result.text, 'Hello!')
    assert.equal(completion.calls[1].responseFormat, undefined)
  }
  for (const text of ['not json', '{"action":"send"}', '{"action":"drain","token":"USDT","amount":"","to":""}']) {
    const { bridge, account } = makeBridge()
    const result = await turn(bridge, fakeCompletion([say(text)]), 'send 5 USDT to Ana', { mode: 'intent' })
    assert.equal(result.status, 'failed')
    assert.equal(account.count('transfer'), 0)
  }
})

test('intent mode: a completion with no result fails closed instead of throwing', async () => {
  for (const final of [null, 'text', 7]) {
    const { bridge, account } = makeBridge()
    const result = await turn(bridge, fakeCompletion([final]), 'send 5 USDT to Ana', { mode: 'intent' })
    assert.equal(result.status, 'failed')
    assert.equal(result.code, CODES.MODEL_ERROR)
    assert.equal(account.count('transfer'), 0)
  }
  {
    // The chat completion after a "none" intent is guarded the same way.
    const { bridge } = makeBridge()
    const none = say(JSON.stringify({ action: 'none', token: 'USDT', amount: '', to: '' }))
    const result = await turn(bridge, fakeCompletion([none, null]), 'hello', { mode: 'intent' })
    assert.equal(result.code, CODES.MODEL_ERROR)
    const cut = await turn(makeBridge().bridge, fakeCompletion([none, { contentText: 'Sent 5', stopReason: 'length' }]), 'hello', { mode: 'intent' })
    assert.equal(cut.code, CODES.ABNORMAL_STOP)
  }
})

test('Spanish messages', async () => {
  const { bridge } = makeBridge({ locale: 'es' })
  const result = await turn(bridge, fakeCompletion([toolCall('propose_send', SEND_5)]), 'envía 5 USDT a Ana')
  assert.equal(result.text, 'Enviaste 5 USD₮ a Ana.')
})

test('wdkPolicy: a governed account accepts only the call the bridge is making', async () => {
  let policy
  const evaluate = (operation, args) => policy.rules.filter((r) => r.operation === operation).some((r) => r.conditions.every((c) => c({ operation, args })))
  const account = fakeAccount({
    async transfer (options) {
      account.calls.push(['transfer', options])
      account.allowedDuringCall = evaluate('transfer', [options])
      account.otherCallAllowed = evaluate('transfer', [{ ...options, recipient: STRANGER }])
      return { hash: '0x01', fee: 1n }
    }
  })
  const { bridge } = makeBridge({ account })
  policy = bridge.wdkPolicy({ wallet: 'plasma' })
  assert.equal(policy.scope, 'project')
  assert.equal(policy.wallet, 'plasma')
  const direct = { token: USDT, recipient: ANA, amount: 5_000000n }
  assert.equal(evaluate('transfer', [direct]), false)
  await turn(bridge, fakeCompletion([toolCall('propose_send', SEND_5)]), 'send 5 USDT to Ana')
  assert.equal(account.allowedDuringCall, true)
  assert.equal(account.otherCallAllowed, false)
  assert.equal(evaluate('transfer', [direct]), false)
})

test('configuration errors are caught at construction', () => {
  assert.throws(() => makeBridge({ contacts: { Ana: '0x123' } }), { code: CODES.INVALID_CONFIG })
  assert.throws(() => makeBridge({ contacts: { Ana: ANA, ana: STRANGER } }), { code: CODES.INVALID_CONFIG })
  assert.throws(() => makeBridge({ tokens: {} }), { code: CODES.INVALID_CONFIG })
  assert.throws(() => makeBridge({ confirm: undefined }), { code: CODES.INVALID_CONFIG })
  assert.throws(() => makeBridge({ account: {} }), { code: CODES.INVALID_CONFIG })
})

test('account can be a getter, resolved on every operation', async () => {
  const account = fakeAccount()
  let fetched = 0
  const { bridge } = makeBridge({ account: async () => { fetched++; return account } })
  assert.equal((await bridge.send(SEND_5, { fromUser: true })).status, 'sent')
  assert.ok(fetched >= 2)
  const broken = makeBridge({ account: async () => ({}) })
  assert.equal((await broken.bridge.send(SEND_5, { fromUser: true })).code, CODES.WALLET_ERROR)
})

test('property names of Object.prototype are not tokens, tools or contacts', async () => {
  for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    const { bridge, account } = makeBridge()
    const r1 = await bridge.send({ token: name, amount: '5', to: 'Ana' }, { fromUser: true })
    assert.equal(r1.code, CODES.TOKEN_NOT_ALLOWED, name)
    const r2 = await bridge.send({ token: 'USDT', amount: '5', to: name }, { fromUser: true })
    assert.equal(r2.code, CODES.RECIPIENT_UNKNOWN, name)
    const r3 = await bridge.handleCompletion(toolCall(name, {}))
    assert.equal(r3.code, CODES.UNKNOWN_TOOL, name)
    const r4 = await bridge.handleCompletion(toolCall('get_balance', { token: name }))
    assert.deepEqual(JSON.parse(r4.messages[1].content), { error: 'unknown token' })
    assert.equal(account.count('transfer'), 0)
  }
})
