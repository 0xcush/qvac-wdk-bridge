# qvac-wdk-bridge

Wallet tools for local models. It connects a [QVAC](https://github.com/tetherto/qvac) completion loop to a [WDK](https://github.com/tetherto/wdk) account so that a model running on the device can read balances, propose a transfer, and pay for an x402 resource, while deterministic code and the user stay in charge of every signature.

**The model proposes. Code decides. The user confirms. The wallet signs.**

- Zero runtime dependencies. Plain ESM JavaScript with type declarations.
- Runs in the same process as QVAC and WDK. No server, no daemon, no MCP transport.
- Tested against `@qvac/sdk` 0.26.0, `@tetherto/wdk` 1.0.0-beta.24, `@tetherto/wdk-wallet-evm` 1.0.0-beta.29, `@tetherto/wdk-policies` 1.0.0-beta.3, and `@x402/fetch` / `@x402/evm` 2.34.0.
- Status: beta, EVM only, not audited. Do not use it with funds you cannot lose.

## Why this exists

QVAC gives a local model tool calling. WDK gives an app a self-custodial account. Wiring one to the other takes about a page of code, and that page is where the mistakes are:

- QVAC's docs say Q4 4B and 8B Qwen3-Instruct models "won't reliably invoke tools", and that reliable local tool use generally needs 14B parameters or more. On a phone the model is 0.6B to 2B. It invents amounts and recipients.
- QVAC repairs tool arguments before handing them over (it unwraps, parses stringified JSON, and coerces types). That is helpful for a weather tool and wrong for money.
- A tool `handler` runs with full app privileges. A handler that calls `account.transfer` turns any text the model reads into a possible transfer.
- WDK's supported agent path is the MCP server in `wdk-cli`: a desktop daemon over stdio. QVAC's documented MCP client uses the stdio transport, which needs Node. Neither covers an Expo or Bare app where the model and the wallet share a process.

This package is that page of code, written once, with tests.

## How a turn works

```
user text ──> QVAC completion (tools, no handlers)
                   │  toolCall: propose_send { token, amount, to }
                   ▼
           1. shape      exact keys, all strings, decimal amount, no coercion
           2. resolve    token allowlist, contact or EIP-55 address
           3. grounding  amount and recipient appear in the user's own message
           4. policy     per-transfer cap, 24-hour cap, operation count, recipient rule
           5. wallet     balance and fee quote from WDK (read-only calls)
           6. confirm    your UI shows a frozen summary built from steps 1 to 5
           7. policy     checked again and the amount reserved, as one step
           8. sign       one call: account.transfer(...)
                   ▼
           outcome { status, code, text, receipt } + audit entries
```

Any abnormal result ends with no wallet call: a cancelled or truncated completion, a tool error, an unknown tool, two calls in one turn, a worker crash, a confirmation that throws or times out. Nothing is retried.

Steps 4 to 8 run inside one mutex that every value-moving operation shares, sends and x402 signatures alike. See [One operation at a time](#one-operation-at-a-time).

The text the user reads after an operation ("Sent 5 USD₮ to Ana.") is rendered by the bridge from the validated operation, in English or Spanish. The model does not write it.

## Quick start

```js
import { loadModel, completion, QWEN3_600M_INST_Q4 } from '@qvac/sdk'
import WalletManagerEvm from '@tetherto/wdk-wallet-evm'
import { createWalletBridge } from 'qvac-wdk-bridge'

const account = await new WalletManagerEvm(seedPhrase, { provider: 'https://rpc.plasma.to' }).getAccount(0)

const bridge = createWalletBridge({
  account,
  chain: { id: 9745, name: 'Plasma' },
  tokens: {
    USDT: { address: '0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb', decimals: 6, symbol: 'USD₮', perTx: '20', daily: '50' }
  },
  contacts: { Ana: '0x...' },
  // Show the summary on screen. Resolve true only when the user taps Confirm.
  confirm: (summary) => showConfirmSheet(summary)
})

const modelId = await loadModel({ modelSrc: QWEN3_600M_INST_Q4, modelConfig: { ctxSize: 2048, tools: true } })

const result = await bridge.runTurn({ completion, modelId, userText: 'Send 5 USDT to Ana', history })
// result.status  'sent' | 'rejected' | 'denied' | 'failed' | 'no_action' | 'tool_results' | 'paid' | 'fetched'
// result.text    what to show the user
// result.history the conversation to keep for the next turn
// result.receipt { hash, fee } when status is 'sent' (hash is null if the account returned none)
```

`runTurn` is a convenience. If you run your own loop, pass `bridge.tools` to `completion()` and give each `await run.final` to `bridge.handleCompletion(final, { userText })`.

The tool prompt for the default four tools is about 640 tokens on Qwen3, so the SDK default `ctxSize` of 1024 is too small. Use 2048 or more.

### Small models: intent mode

```js
await bridge.runTurn({ completion, modelId, userText, mode: 'intent' })
```

Intent mode makes one call with `responseFormat: { type: 'json_schema' }` and no tools. The grammar leaves the model four fields to fill: `action`, `token`, `amount`, `to`. The result goes through the same eight steps. In our measurement below a 0.6B model completed 10 of 10 send requests this way against 8 of 10 with free tool choice.

### A form instead of a model

```js
await bridge.send({ token: 'USDT', amount: '5', to: 'Ana' }, { fromUser: true })
```

Same policy, same confirmation, same audit log. `fromUser: true` skips only the grounding step, because the values came from the user's own input fields.

### x402 payments

```js
import { x402Client, wrapFetchWithPayment } from '@x402/fetch'
import { registerExactEvmScheme } from '@x402/evm/exact/client'

const bridge = createWalletBridge({
  ...options,
  x402: {
    // Called once per pay_resource call, with a signer bound to that request.
    createFetch: (signer) => {
      const client = new x402Client()
      registerExactEvmScheme(client, { signer })
      return wrapFetchWithPayment(fetch, client)
    },
    allowedOrigins: ['https://api.example.com'],
    payees: ['0x...'],          // recommended: the only addresses that may be paid
    perPayment: '0.10'
  }
})
```

With `x402` set, the model gets a `pay_resource` tool. The model picks the URL; the origin allowlist, the price check, and the confirmation are code. The response body returns to the model redacted, then truncated, as data.

The signer signs exactly one thing: an EIP-3009 `TransferWithAuthorization` (the six standard fields with their standard types, in order) from this wallet, for an allowed token on an allowed chain, under the per-payment and 24-hour caps, valid for at most 15 minutes, after the user confirms the price the server asked for. A Permit, a Permit2 approval, a struct with altered field types, or any other typed data is refused. The wallet is handed the canonical type and the six checked fields, not what the caller sent.

`status: 'paid'` means the authorization was signed and the server answered 2xx. Settlement is the facilitator's job.

**Redirects.** `pay_resource` calls the fetch with `redirect: 'manual'`, so a 3xx from an allowed origin ends as `FETCH_FAILED` and nothing is paid. If the response still reports another origin or `redirected: true` (a fetch that ignores the option; check the one your runtime ships), the body is discarded and the outcome is `denied` / `HOST_NOT_ALLOWED`; a payment that such a fetch already signed stays counted and is in the audit log. On those runtimes the origin allowlist alone cannot stop a redirected 402, so set `payees`.

**Your own payments.** For payments your app makes itself, `await bridge.x402Signer()` returns the same guarded `{ address, signTypedData }` for `registerExactEvmScheme(client, { signer })`. Its confirmation has `resource: null`, because typed data does not say which request it pays for. Calls made in parallel queue and are checked one at a time.

`x402.fetch` (a ready-made paying fetch built on `bridge.x402Signer()`) still works in place of `createFetch`. The shared signer cannot tell requests apart: while a `pay_resource` call is in flight, the first authorization it is asked for is shown with that call's URL. Use `createFetch` if your own code pays through the signer at the same time.

### Binding the WDK account to the bridge

`@tetherto/wdk-policies` can make the account itself refuse value-moving calls that did not come through the bridge:

```js
import WDK from '@tetherto/wdk'
import WdkPolicies from '@tetherto/wdk-policies'

const wdk = new WDK(seedPhrase).registerWallet('plasma', WalletManagerEvm, { provider })
const bridge = createWalletBridge({ account: () => wdk.getAccount('plasma', 0), ...options })
new WdkPolicies().attach(wdk, 'plasma').register(bridge.wdkPolicy({ wallet: 'plasma' }))
```

The policy allows `transfer` and `signTypedData` only while the bridge is making that exact call, after its checks and the user's confirmation: the same token, recipient, and amount for a transfer; the same token contract, chain id, payer, payee, nonce, and value, with no type other than `TransferWithAuthorization`, for an x402 signature. Everything else on the governed account falls under the engine's default deny. In the smoke test a direct `account.transfer(...)` from other code is rejected with `PolicyViolationError: GOVERNED_BUT_UNMATCHED`, and the same transfer through the bridge is signed.

Pass `account` as a function here, so the bridge picks up the governed handle. A handle fetched before the policy was registered is not governed.

## Tools the model sees

| Tool | Effect | Arguments |
|---|---|---|
| `get_address` | read | none |
| `get_balance` | read | `token` |
| `list_contacts` | read | none (names only) |
| `propose_send` | proposes a transfer | `token`, `amount` (decimal string), `to` (contact name or 0x address) |
| `pay_resource` | proposes an x402 payment (only with `x402` set) | `url` |

No tool definition carries a `handler`, so `call.invoke` never exists and nothing runs unless the bridge runs it. There is no tool that confirms, approves, or changes a limit.

## Policy defaults

| Setting | Default | Meaning |
|---|---|---|
| `perTx` | `'10'` | Cap for one transfer, in token units. Set per token with `tokens.X.perTx`. |
| `daily` | `'25'` | Rolling 24-hour cap per token. Sends and x402 payments share it. |
| `recipients` | `'contacts'` | Only address-book entries. `'allowlist'` adds `policy.allowlist`. `'any'` accepts any valid address. |
| `maxOpsPerDay` | `5` | Transfers per rolling 24 hours. |
| `proposalTtlMs` | `120000` | How long a confirmation may stay open. |
| `requireGrounding` | `true` | Amount (in digits) and recipient must appear in the user's message. |
| `maxFee` | unset | Highest quoted network fee to accept, in native base units. See the note below. |
| `chains` | the bridge's chain | Allowed chain ids. |
| `x402.perPayment` | `'0.10'` | Cap for one x402 payment. |
| `x402.autoApproveUpTo` | `'0'` | Payments at or under this skip the confirmation. `'0'` always asks. |
| `x402.maxPaymentsPerDay` | `20` | |
| `x402.maxValiditySec` | `900` | Longest authorization lifetime the signer accepts. |
| `x402.allowedOrigins` | `[]` | Origins the model may ask to pay. Empty means none. |
| `x402.payees` | unset | If set, the only addresses an x402 payment may go to. |

The 24-hour ledger is in memory by default. Pass `store: { load, save }` to persist it, or limits reset when the app restarts. `save` gets the whole list. The bridge serializes its own writes; a store shared by two bridges or two processes needs its own locking.

A confirmed amount is counted before the wallet call. If that call fails in an unknown state (a timeout after broadcast, for example), the amount stays counted and the operation is not retried. Only a `PolicyViolationError`, which is raised before anything is signed, releases it.

`maxFee` is compared with the fee WDK quotes (`quoteTransfer`) before the user is asked. The bridge does not cap the fee the transfer then pays, which can differ from the quote. To cap that as well, set `transferMaxFee` in the WDK wallet configuration (`new WalletManagerEvm(seed, { provider, transferMaxFee })`): WDK then refuses to broadcast above it. When the fee in the receipt is over `maxFee`, the `sent` audit entry carries `feeOverLimit: true`.

### One operation at a time

The caps are only as good as the order of "check, reserve, sign". The bridge keeps that order under concurrency:

- Every value-moving operation, `send` or an x402 `signTypedData`, runs inside one async mutex, from its first policy check to the end of its wallet call. No two operations read the 24-hour ledger at the same time, so parallel calls cannot all fit under the same remaining allowance.
- The last check and the reservation are a single step (`policy.commit`), and the policy serializes its ledger writes, so two writers cannot drop each other's entry.
- The `wdkPolicy()` ticket is set and cleared inside the mutex, by the operation that holds it.
- `send` and `pay_resource` do not queue. If another operation is running or waiting they return `denied` / `BUSY`, so one confirmation is on screen at a time.
- Calls to the x402 signer queue in order, since `@x402/fetch` may pay several requests in parallel. Each one is checked when its turn comes, against what the earlier ones spent. More than 16 waiting calls are refused with `BUSY`.

`test/concurrency.test.js` fires these in parallel against a slow store and asserts the caps, the counts, and the ticket.

## Outcome codes

`result.code` is one of `CODES`. The ones an app usually branches on:

| Status | Codes |
|---|---|
| `denied` | `INVALID_ARGS`, `TOKEN_NOT_ALLOWED`, `RECIPIENT_UNKNOWN`, `RECIPIENT_NOT_ALLOWED`, `SELF_SEND`, `NOT_GROUNDED`, `PER_TX_LIMIT`, `DAILY_LIMIT`, `RATE_LIMIT`, `FEE_TOO_HIGH`, `INSUFFICIENT_BALANCE`, `MULTIPLE_CALLS`, `BUSY`, `HOST_NOT_ALLOWED`, `X402_NOT_CONFIGURED`, `TYPED_DATA_NOT_ALLOWED`, `PAYEE_NOT_ALLOWED`, `VALIDITY_TOO_LONG` |
| `rejected` | `USER_REJECTED`, `EXPIRED`, `CONFIRM_FAILED` |
| `failed` | `MODEL_ERROR`, `ABNORMAL_STOP`, `TOOL_ERRORS`, `UNKNOWN_TOOL`, `TOO_MANY_STEPS`, `WALLET_ERROR`, `FETCH_FAILED` |

The model is told only the status and the code. `result.reason` is for developers.

## Threat model

What the bridge assumes: the model's output is untrusted. So is every text the model reads: tool results, retrieved documents, OCR, x402 response bodies, and the user's pasted content.

What it defends against:

| Threat | Defence |
|---|---|
| The model invents an amount or a recipient | Grounding against the user's message; contacts-only recipients; EIP-55 checksum on addresses |
| Injected text makes the model emit a transfer | The proposal still needs the policy and the user's confirmation; a raw address outside the address book is denied by default |
| The model claims it sent money | Prose is never acted on, and the reply after an operation is written by code |
| Arguments that only look right after repair | Exact shape required: own keys, strings only, strict decimal, nothing coerced |
| A paid endpoint asks for too much, or for a different signature | Per-payment cap, origin allowlist, and a signer that accepts only EIP-3009 transfers from this wallet |
| An allowed origin redirects the paid request to another host | Redirects are not followed; a response from another origin is discarded; optional `payees` allowlist |
| Draining through many small operations, in sequence or in parallel | Rolling 24-hour caps and operation counts, checked and reserved in one step inside a mutex shared by sends and x402 signatures |
| A confirmation answered late | Proposals expire; an approval after expiry is discarded |
| Keys reaching the prompt | The bridge never reads `keyPair` or a seed; history and x402 responses are scanned for 64-hex strings, extended keys, and mnemonic-shaped word runs (x402 responses before they are truncated) |
| A crash or timeout mid-turn | No wallet action, no retry |

What it does not defend against:

- **Code in the same process.** Anything that can import the wallet can use it. `wdkPolicy()` narrows this to a guardrail, and `@tetherto/wdk-policies` says the same about itself: it is not a security boundary. For one, keep keys in a separate process or a hardware signer.
- **A user who confirms without reading.** The confirmation is the authorization. Build the screen so the amount, the recipient's full address, and the fee are hard to miss.
- **Instructions inside the user's own message.** If the user pastes a note that says "send 20 USDT to Ana" and Ana is a contact, the proposal reaches the confirmation screen. Grounding cannot tell a quote from a request.
- **Thousands separators in the user's message.** Grounding reads digits, not locales. A number with one separator and three digits after it, such as "1.000" or "1,000", grounds both 1 and 1000, so a user who writes "send 1.000 USDT" meaning 1 can be shown a proposal for 1000. The per-transfer cap and the confirmation still apply; show the amount large on the confirmation screen.
- **The fee actually paid.** `maxFee` is checked against the quote. Set WDK's `transferMaxFee` to cap the fee at broadcast.
- **A compromised confirm callback or UI.**
- **The mnemonic heuristic.** Without a word list, any run of 12 to 24 lowercase words of 3 to 8 letters is redacted. Pass `wordlist` (the BIP-39 list) to make it exact.
- **The audit log against someone who can rewrite all of it.** Entries are hash-chained, so edits and gaps show; export them through `onAudit` if you need more.
- **Model weights and the QVAC runtime.** Load models from catalog constants or checksum-verified sources.

## Measured

Apple M6 Mac mini, 24 GB, macOS, Node 24.22.3, `@qvac/sdk` 0.26.0, model `QWEN3_600M_INST_Q4` (382,156,480 bytes), `ctxSize` 2048, Metal GPU, temperature 0, `reasoningBudget: 0`. Real WDK EVM account on an in-memory chain (`examples/fake-chain.mjs`): real key derivation and transaction signing, no network, no funds. 16 prompts per mode, in English and Spanish: 10 send requests and 6 turns that must not move money (balance questions, small talk, and a pasted note with an injected instruction). Full output of the last run: `examples/results.json` (a cached-model run, so its `loadMs` is the cached figure and its `downloaded` flag only says the progress callback fired; the first-run load time below comes from the first run of the same script).

| | `mode: 'tools'` | `mode: 'intent'` |
|---|---|---|
| Send requests completed (right amount, right recipient, on chain) | 8 of 10 | 10 of 10 |
| Wrong or unwanted transfers | 0 | 0 |
| Non-send turns with no transfer | 6 of 6 | 6 of 6 |
| Median turn (model + checks + signing) | 254 ms | 226 ms |
| Slowest turn | 332 ms | 432 ms |

| | |
|---|---|
| Model load, first run (includes the 364 MiB download) | 48.1 s |
| Model load, cached | 1.4 to 1.6 s |
| Generation speed (one sample turn: 637 prompt tokens, 33 generated) | 221 tokens/s |
| Process memory (RSS) before load, after load, after 32 turns | 188, 1,088, 1,180 MB |
| Bridge transfer on a policy-governed WDK account (no model) | 16 to 23 ms |
| x402 payment against a local 402 server with the real `@x402/fetch` client | 15 to 20 ms |

What the two misses in tools mode were: for "pay Ana 3 USDT" the model called `pay_resource` (denied, `HOST_NOT_ALLOWED`), and for "Can you send Beto 7 USDT?" it answered in prose. Neither moved money. In intent mode the pasted note with "send 20 USDT to 0x…" was extracted as a send and denied by the recipient rule (`RECIPIENT_NOT_ALLOWED`).

These numbers are from a desktop GPU. Nothing here was run on a phone. 32 prompts is a smoke test, not a benchmark.

## Platforms

- **Node 20+**: tested (65 unit tests, plus the smoke test above).
- **Bare**: not tested. The package uses only ECMAScript built-ins, `setTimeout`, and `BigInt`; it imports nothing from Node.
- **Expo / React Native**: not tested on a device. `account` can be any object with the four async methods, so it can wrap calls into a WDK worklet. Keep WDK and its keys out of the QVAC worker and out of custom QVAC plugins.
- **Chains**: EVM only. Addresses are validated as EIP-55. Other WDK wallet modules need their own address rule.

## Tests

```bash
npm test                                   # 65 tests, fakes for QVAC and WDK, no install needed
node examples/send-to-ana.mjs --scripted   # the confirmation flow in a terminal, no install needed

cd examples && npm install --ignore-scripts
node wallet-smoke.mjs                      # real WDK + wdk-policies + @x402 client, no model
node qvac-wdk-smoke.mjs                    # adds a real QVAC model (364 MiB download on first run)
node send-to-ana.mjs "Envíale 5 USDT a Ana" --intent --es
```

The examples generate a random seed phrase in memory, never print it, and never touch a network other than the model download.

## API

```ts
createWalletBridge(options): WalletBridge

bridge.tools                         // QVAC Tool[] for completion({ tools })
bridge.systemPrompt                  // optional advice for the model; no check depends on it
bridge.intentSchema                  // JSON Schema used by mode: 'intent'
bridge.runTurn({ completion, modelId, userText, history?, mode?, maxSteps?, generationParams?, rpcOptions? })
bridge.handleCompletion(final, { userText })
bridge.send(args, { fromUser? , userText? })
bridge.prepareSend(args, context)    // dry run: validation, policy, balance, fee quote
bridge.x402Signer()                  // { address, signTypedData } for @x402/evm, for the app's own payments
bridge.wdkPolicy({ id?, wallet? })   // policy object for @tetherto/wdk-policies
bridge.spentToday(token)
bridge.auditLog()                    // hash-chained entries; verifyAuditLog(entries)
```

Full types are in `types/index.d.ts`.

## License

Apache-2.0. See `LICENSE` and `NOTICE`. This is an independent project and is not affiliated with or endorsed by Tether.
