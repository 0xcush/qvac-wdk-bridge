// Copyright 2026 The qvac-wdk-bridge authors
// SPDX-License-Identifier: Apache-2.0

// A terminal agent that answers "send 5 USDT to Ana" with a confirmation.
//
//   node examples/send-to-ana.mjs --scripted            no install: scripted model, in-memory account
//   cd examples && npm install --ignore-scripts
//   node send-to-ana.mjs                                real QVAC model + real WDK account, in-memory chain
//   node send-to-ana.mjs "Envíale 5 USDT a Ana" --intent --es --yes
//
// No network (after the model download), no testnet, no funds. The seed phrase is random,
// stays in this process, and is never printed.

import readline from 'node:readline/promises'
import { createWalletBridge } from '../src/index.js'

const flags = new Set(process.argv.slice(2).filter((a) => a.startsWith('--')))
const userText = process.argv.slice(2).find((a) => !a.startsWith('--')) ?? 'Send 5 USDT to Ana'
const USDT0_ADDRESS = '0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb'
const ANA = '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359'

// The confirmation is the user's, on a channel the model cannot write to. Here it is the
// terminal; in an app it is a screen with the same fields and two buttons.
async function confirm (summary) {
  console.log('\n  Confirm transfer')
  console.log(`    Amount     ${summary.amount} ${summary.token.symbol}`)
  console.log(`    To         ${summary.to.name ?? '(not in contacts)'}  ${summary.to.address}`)
  console.log(`    From       ${summary.from}`)
  console.log(`    Network    ${summary.chain.name} (chain ${summary.chain.id}), fee ${summary.fee} wei`)
  console.log(`    Today      ${summary.spentToday} of ${summary.dailyLimit} ${summary.token.symbol} used`)
  if (flags.has('--yes')) return true
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  const answer = await rl.question('  Type "yes" to send: ')
  rl.close()
  return answer.trim().toLowerCase() === 'yes'
}

let account, completion, modelId, cleanup, chain
if (flags.has('--scripted')) {
  // Stand-ins with the same shapes as WDK and QVAC, so the flow runs with no install.
  const self = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed'
  const balances = { [self]: 100_000000n, [ANA]: 0n }
  account = {
    getAddress: async () => self,
    getTokenBalance: async () => balances[self],
    quoteTransfer: async () => ({ fee: 156000000000000n }),
    transfer: async ({ recipient, amount }) => {
      balances[self] -= amount
      balances[recipient] += amount
      return { hash: '0x' + '5c'.repeat(32), fee: 156000000000000n }
    }
  }
  chain = { balanceOf: (a) => balances[a] }
  completion = () => ({
    final: Promise.resolve({ contentText: '', toolErrors: [], stopReason: 'eos', toolCalls: [{ id: 'call_1', name: 'propose_send', arguments: { token: 'USDT', amount: '5', to: 'Ana' } }] })
  })
  modelId = 'scripted'
} else {
  const sdk = await import('@qvac/sdk')
  const { default: WalletManagerEvm } = await import('@tetherto/wdk-wallet-evm')
  const { createFakeChain } = await import('./fake-chain.mjs')
  const seed = WalletManagerEvm.getRandomSeedPhrase()
  const self = await (await new WalletManagerEvm(seed, {}).getAccount(0)).getAddress()
  chain = createFakeChain({ token: USDT0_ADDRESS, balances: { [self]: 100_000000n } })
  account = await new WalletManagerEvm(seed, { provider: chain.provider }).getAccount(0)
  console.log('Loading QWEN3_600M_INST_Q4 (364 MiB download on the first run)...')
  modelId = await sdk.loadModel({ modelSrc: sdk.QWEN3_600M_INST_Q4, modelConfig: { ctxSize: 2048, tools: true } })
  completion = sdk.completion
  cleanup = async () => {
    await sdk.unloadModel({ modelId, clearStorage: false })
    await sdk.close()
  }
}

const bridge = createWalletBridge({
  account,
  chain: { id: 31337, name: 'in-memory' },
  tokens: { USDT: { address: USDT0_ADDRESS, decimals: 6, symbol: 'USD₮', perTx: '20', daily: '50' } },
  contacts: { Ana: ANA },
  confirm,
  locale: flags.has('--es') ? 'es' : 'en'
})

try {
  console.log(`\nUser: ${userText}`)
  const result = await bridge.runTurn({
    completion,
    modelId,
    userText,
    mode: flags.has('--intent') ? 'intent' : 'tools',
    generationParams: { reasoningBudget: 0 }
  })
  console.log(`\nAssistant: ${result.text}`)
  console.log(`\n  status   ${result.status}${result.code ? ' (' + result.code + ')' : ''}`)
  if (result.receipt) console.log(`  tx       ${result.receipt.hash}`)
  console.log(`  Ana now  ${chain.balanceOf(ANA)} base units`)
  console.log(`  audit    ${bridge.auditLog().map((e) => e.type).join(' > ')}`)
} finally {
  if (cleanup) await cleanup()
}
