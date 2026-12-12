// Copyright 2026 The qvac-wdk-bridge authors
// SPDX-License-Identifier: Apache-2.0

/** Tools whose only effect is to read. */
export const READ_ONLY = Object.freeze(['get_address', 'get_balance', 'list_contacts'])
/** Tools that move value. The bridge never runs them straight from a model call. */
export const STATE_CHANGING = Object.freeze(['propose_send', 'pay_resource'])

/**
 * Builds the tool definitions in QVAC's `Tool` format (`type: 'function'` with a JSON
 * Schema). None of them carries a handler, so `call.invoke` never exists on a tool call
 * and nothing runs unless the bridge runs it.
 *
 * @param {Object} input
 * @param {string[]} input.tokenKeys
 * @param {boolean} input.x402 - Include `pay_resource`.
 */
export function buildTools ({ tokenKeys, x402 }) {
  const token = { type: 'string', enum: tokenKeys, description: 'Token symbol.' }
  const tools = [
    {
      type: 'function',
      name: 'get_address',
      description: "Returns the user's own wallet address.",
      parameters: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
      type: 'function',
      name: 'get_balance',
      description: "Returns the user's balance of one token.",
      parameters: { type: 'object', properties: { token }, required: ['token'], additionalProperties: false }
    },
    {
      type: 'function',
      name: 'list_contacts',
      description: "Lists the names in the user's address book.",
      parameters: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
      type: 'function',
      name: 'propose_send',
      description: 'Proposes sending tokens to one recipient. It does not send. The user reviews and confirms on screen.',
      parameters: {
        type: 'object',
        properties: {
          token,
          amount: { type: 'string', description: 'Amount in token units, digits only, as the user wrote it. Example: "5" or "12.50".' },
          to: { type: 'string', description: 'A contact name as the user wrote it, or a 0x address.' }
        },
        required: ['token', 'amount', 'to'],
        additionalProperties: false
      }
    }
  ]
  if (x402) {
    tools.push({
      type: 'function',
      name: 'pay_resource',
      description: 'Fetches a paid HTTP resource (x402). The price comes from the server and the user confirms it on screen.',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: 'The https URL of the resource.' } },
        required: ['url'],
        additionalProperties: false
      }
    })
  }
  return tools
}

/**
 * JSON Schema for the single-call intent mode (`responseFormat`), for models too small
 * to choose tools reliably. Every field is required so the grammar leaves no room for
 * free text; unused fields are empty strings.
 *
 * @param {string[]} tokenKeys
 */
export function buildIntentSchema (tokenKeys) {
  return {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['none', 'balance', 'send'] },
      token: { type: 'string', enum: tokenKeys },
      amount: { type: 'string' },
      to: { type: 'string' }
    },
    required: ['action', 'token', 'amount', 'to'],
    additionalProperties: false
  }
}

/**
 * Checks a tool call's arguments against an exact shape: a plain object, only the listed
 * keys, every value a string. QVAC repairs arguments before it hands them over (it
 * unwraps, parses stringified JSON, coerces types); for money the bridge accepts only
 * what already has the right shape.
 *
 * @param {unknown} args
 * @param {string[]} keys - Required keys.
 * @returns {Record<string, string> | null}
 */
export function strictArgs (args, keys) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return null
  const proto = Object.getPrototypeOf(args)
  if (proto !== Object.prototype && proto !== null) return null
  const own = Object.keys(args)
  if (own.length !== keys.length) return null
  const out = {}
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(args, key) || typeof args[key] !== 'string') return null
    if (args[key].length > 2048) return null
    out[key] = args[key]
  }
  return out
}
