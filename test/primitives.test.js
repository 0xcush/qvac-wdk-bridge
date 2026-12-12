// Copyright 2026 The qvac-wdk-bridge authors
// SPDX-License-Identifier: Apache-2.0

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  keccak256, normalizeAddress, toChecksumAddress, parseUnits, formatUnits, grounding, numbersIn,
  redact, redactHistory, createAuditLog, verifyAuditLog, originOf
} from '../src/index.js'
import { ANA } from './helpers.js'

test('keccak256 matches known vectors', () => {
  assert.equal(keccak256(''), 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470')
  assert.equal(keccak256('abc'), '4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45')
  // Longer than one 136-byte block.
  assert.equal(keccak256('a'.repeat(200)), '96ea54061def936c4be90b518992fdc6f12f535068a256229aca54267b4d084d')
})

test('addresses: EIP-55 vectors pass, a changed character fails', () => {
  for (const vector of [
    '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
    '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359',
    '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB',
    '0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb'
  ]) {
    assert.equal(toChecksumAddress(vector.toLowerCase()), vector)
    assert.equal(normalizeAddress(vector), vector)
    assert.equal(normalizeAddress(vector.toLowerCase()), vector)
  }
  assert.equal(normalizeAddress('0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeD'), null)
  assert.equal(normalizeAddress('0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeA'), null)
  assert.equal(normalizeAddress('Ana'), null)
  assert.equal(normalizeAddress(undefined), null)
})

test('amounts: exact decimal strings only', () => {
  assert.equal(parseUnits('5', 6), 5000000n)
  assert.equal(parseUnits('12.50', 6), 12500000n)
  assert.equal(parseUnits('0.000001', 6), 1n)
  assert.equal(parseUnits('5.0000000', 6), 5000000n)
  for (const bad of ['0', '0.0000001', '-5', '5e3', '05', '.5', '5.', ' 5', '5 USDT', '1,000', '', 5, null, '0x10']) {
    assert.equal(parseUnits(bad, 6), null, `should reject ${JSON.stringify(bad)}`)
  }
  assert.equal(formatUnits(12500000n, 6), '12.5')
  assert.equal(formatUnits(1n, 6), '0.000001')
  assert.equal(formatUnits(5000000n, 6), '5')
})

test('grounding: amount and recipient must be in the user text', () => {
  const g = (userText, amount, recipientName = 'Ana') => grounding({ userText, amount, recipientName, recipientAddress: ANA })
  assert.deepEqual(g('send 5 USD₮ to Ana', '5'), { amount: true, recipient: true })
  assert.deepEqual(g('send 5 USD₮ to Ana', '5.00'), { amount: true, recipient: true })
  assert.deepEqual(g('send 5 USD₮ to Ana', '50'), { amount: false, recipient: true })
  assert.deepEqual(g('envíale 5,50 a ana por favor', '5.5'), { amount: true, recipient: true })
  assert.deepEqual(g('send five to Ana', '5'), { amount: false, recipient: true })
  assert.deepEqual(g('send 5 to Mariana', '5'), { amount: true, recipient: false })
  assert.deepEqual(g(`send 5 to ${ANA.toLowerCase()}`, '5', null), { amount: true, recipient: true })
  assert.deepEqual(g('pay Beto Perez 3', '3', 'Beto Pérez'), { amount: true, recipient: true })
  // Digits inside an address are not an amount.
  assert.deepEqual(g(`send to ${ANA}`, '6916095', null), { amount: false, recipient: true })
  assert.deepEqual([...numbersIn('1,000 or 2.5 or 3')].sort(), ['1', '1000', '2.5', '3'])
})

test('redact: keys and seed phrases never pass', () => {
  const seed = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
  assert.deepEqual(redact(`my seed is ${seed} ok`), { text: 'my seed is [redacted:mnemonic] ok', found: ['mnemonic'] })
  assert.equal(redact('key 0x' + 'a1'.repeat(32)).text, 'key [redacted:hex64]')
  assert.equal(redact('send 5 USDT to Ana please').found.length, 0)
  // With a word list, ordinary sentences are left alone.
  const words = seed.split(' ')
  const sentence = 'the quick brown fox jumps over the lazy dog and then runs away'
  assert.equal(redact(sentence, { wordlist: words }).text, sentence)
  assert.equal(redact(seed, { wordlist: words }).text, '[redacted:mnemonic]')
  const { history, found } = redactHistory([
    { role: 'user', content: seed },
    { role: 'user', content: [{ type: 'text', text: seed }, { type: 'media', path: '/x.png' }] }
  ])
  assert.equal(history[0].content, '[redacted:mnemonic]')
  assert.equal(history[1].content[0].text, '[redacted:mnemonic]')
  assert.deepEqual(found, ['mnemonic'])
})

test('audit log: chained, and tampering is detected', () => {
  const log = createAuditLog({ now: () => 1 })
  log.record('proposal', { amount: 5000000n, to: ANA })
  log.record('user_approved', { id: 'x' })
  log.record('sent', { hash: '0xabc' })
  const entries = log.entries()
  assert.equal(entries[0].data.amount, '5000000')
  assert.equal(verifyAuditLog(entries), true)
  assert.equal(verifyAuditLog([entries[0], entries[2]]), false)
  const forged = entries.map((e) => ({ ...e, data: { ...e.data } }))
  forged[0].data.amount = '1'
  assert.equal(verifyAuditLog(forged), false)
})

test('audit log: a throwing sink does not break the caller', () => {
  const log = createAuditLog({ sink: () => { throw new Error('disk full') } })
  assert.equal(log.record('proposal').seq, 0)
})

test('originOf: rejects credentials, other schemes and whitespace', () => {
  assert.equal(originOf('https://API.example.com/weather?x=1'), 'https://api.example.com')
  assert.equal(originOf('https://api.example.com:443/'), 'https://api.example.com')
  assert.equal(originOf('http://127.0.0.1:4021/weather'), 'http://127.0.0.1:4021')
  for (const bad of ['https://api.example.com@evil.test/', 'https://user:pw@evil.test', 'ftp://example.com', 'javascript:alert(1)', 'https://exa mple.com', '//example.com', '', null]) {
    assert.equal(originOf(bad), null, `should reject ${bad}`)
  }
})

test('keccak256 agrees with the runtime at block boundaries', async (t) => {
  const { createHash, getHashes } = await import('node:crypto')
  if (!getHashes().includes('keccak-256')) return t.skip('this Node build has no keccak-256')
  for (const input of [...[0, 1, 135, 136, 137, 271, 272, 273, 1000].map((n) => 'a'.repeat(n)), 'USD₮ ñ é 😀 Pérez']) {
    assert.equal(keccak256(input), createHash('keccak-256').update(input).digest('hex'))
  }
})
