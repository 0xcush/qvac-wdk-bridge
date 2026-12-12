// Copyright 2026 The qvac-wdk-bridge authors
// SPDX-License-Identifier: Apache-2.0

export declare const CODES: Readonly<Record<
  | 'INVALID_CONFIG' | 'MODEL_ERROR' | 'ABNORMAL_STOP' | 'TOOL_ERRORS' | 'MULTIPLE_CALLS' | 'UNKNOWN_TOOL'
  | 'INVALID_ARGS' | 'TOO_MANY_STEPS' | 'CHAIN_NOT_ALLOWED' | 'TOKEN_NOT_ALLOWED' | 'RECIPIENT_UNKNOWN'
  | 'RECIPIENT_NOT_ALLOWED' | 'SELF_SEND' | 'NOT_GROUNDED' | 'PER_TX_LIMIT' | 'DAILY_LIMIT' | 'RATE_LIMIT'
  | 'FEE_TOO_HIGH' | 'INSUFFICIENT_BALANCE' | 'BUSY' | 'EXPIRED' | 'USER_REJECTED' | 'CONFIRM_FAILED'
  | 'WALLET_ERROR' | 'X402_NOT_CONFIGURED' | 'HOST_NOT_ALLOWED' | 'TYPED_DATA_NOT_ALLOWED'
  | 'PAYEE_NOT_ALLOWED' | 'VALIDITY_TOO_LONG' | 'FETCH_FAILED', string>>

export declare class BridgeError extends Error {
  code: string
  constructor (code: string, message: string, options?: { cause?: unknown })
}

/** The part of a WDK `IWalletAccount` the bridge calls. It never reads `keyPair`. */
export interface WalletAccountLike {
  getAddress (): Promise<string>
  getTokenBalance (tokenAddress: string): Promise<bigint>
  quoteTransfer (options: { token: string, recipient: string, amount: bigint }): Promise<{ fee: bigint }>
  transfer (options: { token: string, recipient: string, amount: bigint }): Promise<{ hash: string, fee: bigint }>
  /** Needed for x402 only. */
  signTypedData? (data: { domain: object, types: object, message: object }): Promise<string>
}

export interface TokenConfig {
  address: string
  decimals: number
  /** Display symbol. Defaults to the key. */
  symbol?: string
  /** Per-transaction cap, decimal string in token units. */
  perTx?: string
  /** Rolling 24-hour cap, decimal string in token units. */
  daily?: string
}

export interface PolicyConfig {
  perTx?: string
  daily?: string
  recipients?: 'contacts' | 'allowlist' | 'any'
  allowlist?: string[]
  chains?: number[]
  /** Highest quoted network fee to accept, in native base units. The fee actually paid is capped by WDK's `transferMaxFee`, not here. */
  maxFee?: bigint
  maxOpsPerDay?: number
  proposalTtlMs?: number
  requireGrounding?: boolean
}

export declare const DEFAULT_POLICY: Readonly<Required<Pick<PolicyConfig, 'perTx' | 'daily' | 'recipients' | 'maxOpsPerDay' | 'proposalTtlMs' | 'requireGrounding'>>>

export interface LedgerEntry { ts: number, token: string, amount: string, kind: string }
export interface LedgerStore {
  load (): Promise<LedgerEntry[]> | LedgerEntry[]
  save (entries: LedgerEntry[]): Promise<void> | void
}
export declare function memoryStore (): LedgerStore

export interface X402Signer { address: string, signTypedData (data: object): Promise<string> }
export interface X402Response { ok: boolean, status: number, url?: string, redirected?: boolean, text (): Promise<string> }
export type X402Fetch = (url: string, init?: { method: 'GET', redirect: 'manual' }) => Promise<X402Response>

export interface X402Config {
  /**
   * Builds a fetch that pays with the given signer, e.g.
   * `(signer) => wrapFetchWithPayment(fetch, clientWith(signer))` from `@x402/fetch`.
   * Called once per `pay_resource` call with a signer bound to that request. Preferred.
   */
  createFetch?: (signer: X402Signer) => X402Fetch | Promise<X402Fetch>
  /**
   * A ready fetch that pays through `await bridge.x402Signer()`. While a `pay_resource`
   * call is in flight, the first authorization the shared signer is asked for is shown
   * with that call's URL; use `createFetch` if host code pays through it at the same time.
   */
  fetch?: X402Fetch
  allowedOrigins?: string[]
  perPayment?: string
  autoApproveUpTo?: string
  maxPaymentsPerDay?: number
  maxValiditySec?: number
  payees?: string[]
  maxResponseChars?: number
}

export interface TokenInfo { key: string, symbol: string, address: string, decimals: number }
export interface ChainInfo { id: number, name?: string }

export interface SendSummary {
  kind: 'send'
  id: string
  chain: ChainInfo
  token: TokenInfo
  amount: string
  amountBaseUnits: bigint
  from: string
  to: { name: string | null, address: string }
  fee: bigint
  balance: string
  spentToday: string
  dailyLimit: string
  expiresAt: number
}

export interface X402Summary {
  kind: 'x402'
  id: string
  chain: ChainInfo
  token: TokenInfo
  amount: string
  amountBaseUnits: bigint
  from: string
  payTo: string
  resource: string | null
  origin: string | null
  validBefore: number
  spentToday: string
  dailyLimit: string
  expiresAt: number
}

export type ConfirmSummary = SendSummary | X402Summary

export interface AuditEntry {
  seq: number
  ts: number
  type: string
  data: Record<string, unknown>
  prev: string
  hash: string
}

export interface Outcome {
  status: 'no_action' | 'tool_results' | 'sent' | 'paid' | 'fetched' | 'rejected' | 'denied' | 'failed'
  /** One of CODES when status is rejected, denied or failed. */
  code?: string
  /** Developer-facing detail. Not for the model. */
  reason?: string
  /** What to show the user. */
  text: string
  /** QVAC history entries to append so the model sees what happened. */
  messages: object[]
  summary?: ConfirmSummary
  /** `hash` is null, and `fee` is the quoted fee, when the account's transfer() resolved without them. */
  receipt?: { hash: string | null, fee: bigint }
  /** Response body of a paid resource (truncated, redacted). Treat as untrusted data. */
  data?: string
}

/** QVAC tool definition (`Tool` format). No handler. */
export interface ToolDefinition { type: 'function', name: string, description: string, parameters: object }

export interface WalletBridgeOptions {
  account: WalletAccountLike | (() => WalletAccountLike | Promise<WalletAccountLike>)
  chain: ChainInfo
  tokens: Record<string, TokenConfig>
  contacts?: Record<string, string>
  /** Resolve true only on the user's explicit approval. */
  confirm: (summary: ConfirmSummary) => Promise<boolean> | boolean
  policy?: PolicyConfig
  store?: LedgerStore
  onAudit?: (entry: AuditEntry) => void
  x402?: X402Config
  locale?: 'en' | 'es'
  messages?: Record<string, string>
  /** BIP-39 word list, for exact mnemonic redaction. */
  wordlist?: Iterable<string>
  now?: () => number
}

export interface RunTurnInput {
  /** `completion` from `@qvac/sdk`. */
  completion: (params: any) => { final: Promise<any> }
  modelId: string
  userText: string
  history?: object[]
  /** 'tools': the model picks tools. 'intent': one schema-constrained call, for small models. */
  mode?: 'tools' | 'intent'
  maxSteps?: number
  generationParams?: object
  rpcOptions?: object
}

export interface WalletBridge {
  readonly tools: readonly ToolDefinition[]
  readonly systemPrompt: string
  readonly intentSchema: object
  readonly policy: Readonly<PolicyConfig>
  /** Handles `await run.final` from QVAC `completion()`. Fails closed. */
  handleCompletion (final: object, context?: { userText?: string }): Promise<Outcome>
  /** One user turn, tool loop included. */
  runTurn (input: RunTurnInput): Promise<Outcome & { history: object[] }>
  /** The same checks and confirmation without a model, e.g. from a form. */
  send (args: { token: string, amount: string, to: string }, context?: { userText?: string, fromUser?: boolean }): Promise<Outcome>
  /** Dry run: validation, policy, balance and fee quote. Signs nothing. */
  prepareSend (args: unknown, context?: { userText?: string, fromUser?: boolean }): Promise<{ ok: true, summary: SendSummary } | { ok: false, code: string, reason: string }>
  /** A policy object for `new WdkPolicies().attach(wdk, wallet).register(...)`. */
  wdkPolicy (input?: { id?: string, wallet?: string | string[] }): object
  /** A signer for `registerExactEvmScheme(client, { signer })` from `@x402/evm`. */
  x402Signer (): Promise<X402Signer>
  spentToday (token: string): Promise<string>
  auditLog (): AuditEntry[]
}

export declare function createWalletBridge (options: WalletBridgeOptions): WalletBridge

export interface PolicyIntent {
  token: string
  amount: bigint
  to?: string
  isContact?: boolean
  fee?: bigint
  chainId?: number
  perTxOverride?: bigint
  kind?: string
  maxOps?: number
}
export type PolicyVerdict = { ok: true, spent: bigint, daily: bigint } | { ok: false, code: string, reason: string }
export interface Policy {
  readonly config: Readonly<PolicyConfig>
  readonly limits: Record<string, { perTx: bigint, daily: bigint }>
  spent (token: string): Promise<bigint>
  check (intent: PolicyIntent): Promise<PolicyVerdict>
  /** Check and reserve as one step. Ledger writes are serialized. */
  commit (intent: PolicyIntent): Promise<{ ok: true, spent: bigint, daily: bigint, entry: LedgerEntry } | { ok: false, code: string, reason: string }>
  reserve (op: { token: string, amount: bigint, kind: string }): Promise<LedgerEntry>
  release (entry: LedgerEntry): Promise<void>
}
export declare function createPolicy (input: { chain: ChainInfo, tokens: Record<string, TokenConfig>, policy?: PolicyConfig, store?: LedgerStore, now?: () => number }): Policy
/** A first-in, first-out async mutex. `pending` counts the running section plus the queued ones. */
export declare function createLock (): { readonly pending: number, run<T> (fn: () => T | Promise<T>): Promise<T> }
export declare function createAuditLog (options?: { sink?: (entry: AuditEntry) => void, now?: () => number, maxEntries?: number }): { record (type: string, data?: Record<string, unknown>): AuditEntry, entries (): AuditEntry[] }
export declare function verifyAuditLog (entries: AuditEntry[]): boolean
export declare function redact (text: unknown, options?: { wordlist?: Iterable<string> }): { text: string, found: string[] }
export declare function redactHistory<M extends { role: string, content: unknown }> (history: M[], options?: { wordlist?: Iterable<string> }): { history: M[], found: string[] }
export declare function grounding (input: { userText: string, amount: string, recipientName?: string | null, recipientAddress: string }): { amount: boolean, recipient: boolean }
export declare function numbersIn (text: string): Set<string>
export declare function parseUnits (value: unknown, decimals: number): bigint | null
export declare function formatUnits (units: bigint, decimals: number): string
export declare function normalizeAddress (value: unknown): string | null
export declare function toChecksumAddress (address: string): string
export declare function keccak256 (input: Uint8Array | string): string
export declare function originOf (url: string): string | null
export declare function buildTools (input: { tokenKeys: string[], x402: boolean }): ToolDefinition[]
export declare function buildIntentSchema (tokenKeys: string[]): object
export declare const READ_ONLY: readonly string[]
export declare const STATE_CHANGING: readonly string[]
