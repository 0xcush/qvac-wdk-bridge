// Copyright 2026 The qvac-wdk-bridge authors
// SPDX-License-Identifier: Apache-2.0

import { createWalletBridge } from '../src/index.js'

export const USDT = '0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb'
export const SELF = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed'
export const ANA = '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359'
export const BETO = '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB'
export const STRANGER = '0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb'

/** A stand-in for a WDK account. Reading keyPair fails the test that does it. */
export function fakeAccount (overrides = {}) {
  const account = {
    calls: [],
    balance: 100_000000n,
    get keyPair () {
      throw new Error('the bridge must never read keyPair')
    },
    async getAddress () { return SELF },
    async getTokenBalance (token) {
      account.calls.push(['getTokenBalance', token])
      return account.balance
    },
    async quoteTransfer (options) {
      account.calls.push(['quoteTransfer', options])
      return { fee: 21000n }
    },
    async transfer (options) {
      account.calls.push(['transfer', options])
      return { hash: '0x' + 'ab'.repeat(32), fee: 21000n }
    },
    async signTypedData (data) {
      account.calls.push(['signTypedData', data])
      return '0x' + 'cd'.repeat(65)
    },
    ...overrides
  }
  account.count = (name) => account.calls.filter((c) => c[0] === name).length
  return account
}

/** A stand-in for QVAC `completion`: each call returns the next scripted final. */
export function fakeCompletion (finals) {
  const queue = [...finals]
  const fn = (params) => {
    fn.calls.push(params)
    const next = queue.shift()
    if (next instanceof Error) return { final: Promise.reject(next) }
    if (next === undefined) return { final: Promise.reject(new Error('script exhausted')) }
    return { final: Promise.resolve(typeof next === 'function' ? next(params) : next) }
  }
  fn.calls = []
  return fn
}

let callId = 0
export function toolCall (name, args) {
  return { contentText: '', toolCalls: [{ id: `call_${++callId}`, name, arguments: args }], toolErrors: [], stopReason: 'eos' }
}

export function say (text) {
  return { contentText: text, toolCalls: [], toolErrors: [], stopReason: 'eos' }
}

export function makeBridge (options = {}) {
  const account = options.account ?? fakeAccount()
  const confirms = []
  const clock = { t: 1_765_000_000_000 }
  const bridge = createWalletBridge({
    account,
    chain: { id: 9745, name: 'Plasma' },
    tokens: { USDT: { address: USDT, decimals: 6, symbol: 'USD₮', perTx: '20', daily: '50' } },
    contacts: { Ana: ANA, 'Beto Pérez': BETO },
    confirm: async (summary) => {
      confirms.push(summary)
      return true
    },
    now: () => clock.t,
    ...options
  })
  return { bridge, account, confirms, clock }
}
