// Copyright 2026 The qvac-wdk-bridge authors
// SPDX-License-Identifier: Apache-2.0

// Real WDK, real wdk-policies, real @x402 client; no model, no network, no funds.
// The seed phrase is random, lives in this process only, and is never printed.

import http from 'node:http'
import assert from 'node:assert/strict'
import WDK from '@tetherto/wdk'
import WalletManagerEvm from '@tetherto/wdk-wallet-evm'
import WdkPolicies from '@tetherto/wdk-policies'
import { x402Client, wrapFetchWithPayment } from '@x402/fetch'
import { registerExactEvmScheme } from '@x402/evm/exact/client'
import { verifyTypedData } from 'ethers'
import { createWalletBridge, verifyAuditLog } from '../src/index.js'
import { createFakeChain } from './fake-chain.mjs'

const USDT0_ADDRESS = '0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb'
const ANA = '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359'
const BETO = '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB'
const SELLER = '0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb'
const CHAIN_ID = 31337

export async function setup ({ confirm, createFetch, origins = [] } = {}) {
  const seed = WalletManagerEvm.getRandomSeedPhrase()
  const self = await (await new WalletManagerEvm(seed, {}).getAccount(0)).getAddress()
  const chain = createFakeChain({ chainId: CHAIN_ID, token: USDT0_ADDRESS, balances: { [self]: 100_000000n } })
  const wdk = new WDK(seed).registerWallet('local', WalletManagerEvm, { provider: chain.provider })
  const confirms = []
  const bridge = createWalletBridge({
    account: () => wdk.getAccount('local', 0),
    chain: { id: CHAIN_ID, name: 'local' },
    tokens: { USDT: { address: USDT0_ADDRESS, decimals: 6, symbol: 'USD₮', perTx: '20', daily: '50' } },
    contacts: { Ana: ANA, Beto: BETO },
    confirm: async (summary) => {
      confirms.push(summary)
      return confirm ? confirm(summary) : true
    },
    x402: { allowedOrigins: origins, createFetch, perPayment: '0.10' }
  })
  const policies = new WdkPolicies().attach(wdk, 'local').register(bridge.wdkPolicy({ wallet: 'local' }))
  return { wdk, bridge, chain, self, confirms, policies, contacts: { Ana: ANA, Beto: BETO } }
}

export async function walletChecks () {
  const { wdk, bridge, chain, self } = await setup()
  const governed = await wdk.getAccount('local', 0)

  // Code that bypasses the bridge is refused by the policy engine.
  let direct = 'allowed'
  try {
    await governed.transfer({ token: USDT0_ADDRESS, recipient: ANA, amount: 5_000000n })
  } catch (err) {
    direct = `${err.name}:${err.code}`
  }
  assert.equal(direct, 'PolicyViolationError:GOVERNED_BUT_UNMATCHED')
  assert.equal(chain.balanceOf(ANA), 0n)

  // The same transfer through the bridge is signed by WDK and lands on the chain.
  const t0 = performance.now()
  const sent = await bridge.send({ token: 'USDT', amount: '5', to: 'Ana' }, { fromUser: true })
  const sendMs = performance.now() - t0
  assert.equal(sent.status, 'sent')
  assert.equal(chain.balanceOf(ANA), 5_000000n)
  assert.equal(chain.balanceOf(self), 95_000000n)
  assert.equal(chain.transfers()[0].hash, sent.receipt.hash)

  // And the ticket is gone afterwards.
  await assert.rejects(governed.transfer({ token: USDT0_ADDRESS, recipient: ANA, amount: 5_000000n }), { name: 'PolicyViolationError' })
  await assert.rejects(governed.signTypedData({ domain: {}, types: { Permit: [] }, message: {} }), { name: 'PolicyViolationError' })
  assert.equal(verifyAuditLog(bridge.auditLog()), true)
  return { directTransfer: direct, bridgeTransfer: sent.status, sendMs: Math.round(sendMs), fee: sent.receipt.fee.toString() }
}

export async function x402Checks () {
  const seen = { paid: 0, signer: null, value: null }
  const requirement = {
    scheme: 'exact',
    network: `eip155:${CHAIN_ID}`,
    amount: '1000',
    asset: USDT0_ADDRESS,
    payTo: SELLER,
    maxTimeoutSeconds: 60,
    extra: { name: 'USDT0', version: '1', decimals: 6 }
  }
  const server = http.createServer((req, res) => {
    const header = req.headers['payment-signature'] ?? req.headers['x-payment']
    if (!header) {
      const body = { x402Version: 2, resource: { url: `http://${req.headers.host}${req.url}`, description: 'weather', mimeType: 'application/json' }, accepts: [requirement], extensions: {} }
      res.writeHead(402, { 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(body)).toString('base64'), 'content-type': 'application/json' })
      return res.end(JSON.stringify(body))
    }
    // Stand-in for a facilitator's /verify: recover the signer of the EIP-3009 authorization.
    const payload = JSON.parse(Buffer.from(header, 'base64').toString())
    const { authorization, signature } = payload.payload
    seen.signer = verifyTypedData(
      { name: 'USDT0', version: '1', chainId: CHAIN_ID, verifyingContract: USDT0_ADDRESS },
      { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
      authorization, signature)
    seen.value = authorization.value
    seen.paid++
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ weather: 'sunny', temperature: 24 }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  try {
    // The bridge calls createFetch once per pay_resource, with a signer bound to that request.
    const createFetch = (signer) => {
      const client = new x402Client()
      if (typeof client.setSpendControls === 'function') {
        client.setSpendControls({ allowedAssets: [{ network: `eip155:${CHAIN_ID}`, asset: USDT0_ADDRESS, maxAmountPerPayment: '1000000' }] })
      }
      registerExactEvmScheme(client, { signer })
      return wrapFetchWithPayment(fetch, client)
    }
    const ctx = await setup({ createFetch, origins: [origin] })

    const call = { contentText: '', toolErrors: [], stopReason: 'eos', toolCalls: [{ id: 'c1', name: 'pay_resource', arguments: { url: `${origin}/weather` } }] }
    const t0 = performance.now()
    const paid = await ctx.bridge.handleCompletion(call)
    const payMs = performance.now() - t0
    assert.equal(paid.status, 'paid', JSON.stringify({ code: paid.code, reason: paid.reason }))
    assert.equal(seen.signer, ctx.self)
    assert.equal(seen.value, '1000')
    assert.equal(ctx.confirms[0].kind, 'x402')
    assert.equal(ctx.confirms[0].amount, '0.001')
    assert.equal(ctx.confirms[0].payTo, SELLER)
    assert.equal(ctx.confirms[0].resource, `${origin}/weather`)
    assert.equal(await ctx.bridge.spentToday('USDT'), '0.001')

    // A server that asks for more than the per-payment cap is refused before the user is asked.
    requirement.amount = '500000'
    const tooMuch = await ctx.bridge.handleCompletion(call)
    assert.equal(tooMuch.code, 'PER_TX_LIMIT', JSON.stringify(tooMuch.reason))
    assert.equal(seen.paid, 1)
    assert.equal(ctx.confirms.length, 1)
    return { paid: paid.status, text: paid.text, recoveredSignerMatches: seen.signer === ctx.self, payMs: Math.round(payMs), overCap: `${tooMuch.status}:${tooMuch.code}` }
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const results = { wallet: await walletChecks(), x402: await x402Checks() }
  console.log(JSON.stringify(results, null, 2))
}
