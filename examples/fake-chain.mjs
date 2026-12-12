// Copyright 2026 The qvac-wdk-bridge authors
// SPDX-License-Identifier: Apache-2.0

// An in-memory EVM chain behind an EIP-1193 provider, with one ERC-20 token. It exists so
// the smoke test can drive a real WDK account (real key derivation, real transaction
// signing) with no network, no testnet and no funds. Every raw transaction the wallet
// sends is decoded and its signature checked before the token ledger changes.

import { Transaction, Interface, getAddress, toBeHex, zeroPadValue, keccak256 } from 'ethers'

const erc20 = new Interface([
  'function balanceOf(address) view returns (uint256)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)'
])
const hex = (n) => '0x' + BigInt(n).toString(16)

export function createFakeChain ({ chainId = 31337, token, balances = {} }) {
  const tokenAddress = getAddress(token)
  const ledger = new Map(Object.entries(balances).map(([a, v]) => [getAddress(a), BigInt(v)]))
  const nonces = new Map()
  const receipts = new Map()
  const log = []
  let block = 1n

  function call (to, data) {
    if (getAddress(to) !== tokenAddress) return '0x'
    const tx = erc20.parseTransaction({ data })
    if (tx.name === 'balanceOf') return erc20.encodeFunctionResult('balanceOf', [ledger.get(getAddress(tx.args[0])) ?? 0n])
    if (tx.name === 'decimals') return erc20.encodeFunctionResult('decimals', [6])
    if (tx.name === 'symbol') return erc20.encodeFunctionResult('symbol', ['USDT'])
    if (tx.name === 'transfer') return erc20.encodeFunctionResult('transfer', [true])
    return '0x'
  }

  const provider = {
    async request ({ method, params = [] }) {
      log.push(method)
      switch (method) {
        case 'eth_chainId': return hex(chainId)
        case 'net_version': return String(chainId)
        case 'eth_blockNumber': return hex(block)
        case 'eth_getBalance': return hex(10n ** 18n)
        case 'eth_gasPrice': return hex(1_000_000_000n)
        case 'eth_maxPriorityFeePerGas': return hex(1_000_000_000n)
        case 'eth_estimateGas': return hex(52_000n)
        case 'eth_getTransactionCount': return hex(nonces.get(getAddress(params[0])) ?? 0n)
        case 'eth_getCode': return getAddress(params[0]) === tokenAddress ? '0x60' : '0x'
        case 'eth_call': return call(params[0].to, params[0].data)
        case 'eth_feeHistory': return { oldestBlock: hex(block), baseFeePerGas: [hex(1_000_000_000n), hex(1_000_000_000n)], gasUsedRatio: [0.5], reward: [[hex(1_000_000_000n)]] }
        case 'eth_getBlockByNumber': return {
          number: hex(block), hash: zeroPadValue(toBeHex(block), 32), parentHash: zeroPadValue('0x00', 32), timestamp: hex(Math.floor(Date.now() / 1000)),
          nonce: '0x0000000000000000', difficulty: '0x0', gasLimit: hex(30_000_000n), gasUsed: '0x0', miner: '0x' + '00'.repeat(20), extraData: '0x', baseFeePerGas: hex(1_000_000_000n), transactions: []
        }
        case 'eth_sendRawTransaction': {
          const tx = Transaction.from(params[0])
          if (!tx.from) throw new Error('unsigned transaction')
          if (tx.chainId !== BigInt(chainId)) throw new Error('wrong chain id')
          const from = getAddress(tx.from)
          const parsed = erc20.parseTransaction({ data: tx.data })
          if (getAddress(tx.to) !== tokenAddress || parsed.name !== 'transfer') throw new Error('only token transfers exist on this chain')
          const [to, amount] = parsed.args
          const have = ledger.get(from) ?? 0n
          if (have < amount) throw new Error('ERC20: transfer amount exceeds balance')
          ledger.set(from, have - amount)
          ledger.set(getAddress(to), (ledger.get(getAddress(to)) ?? 0n) + amount)
          nonces.set(from, (nonces.get(from) ?? 0n) + 1n)
          block++
          const hash = keccak256(params[0])
          receipts.set(hash, { from, to: getAddress(to), amount })
          return hash
        }
        case 'eth_getTransactionReceipt': {
          const r = receipts.get(params[0])
          return r ? { transactionHash: params[0], blockNumber: hex(block), blockHash: zeroPadValue(toBeHex(block), 32), status: '0x1', from: r.from, to: tokenAddress, gasUsed: hex(52_000n), cumulativeGasUsed: hex(52_000n), effectiveGasPrice: hex(1_000_000_000n), logs: [], logsBloom: '0x' + '00'.repeat(256), transactionIndex: '0x0', type: '0x2', contractAddress: null } : null
        }
        default: throw Object.assign(new Error(`fake chain: ${method} is not implemented`), { code: -32601 })
      }
    }
  }

  return {
    provider,
    token: tokenAddress,
    chainId,
    balanceOf: (address) => ledger.get(getAddress(address)) ?? 0n,
    transfers: () => [...receipts.entries()].map(([hash, r]) => ({ hash, ...r })),
    methods: () => [...new Set(log)]
  }
}
