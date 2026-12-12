// Copyright 2026 The qvac-wdk-bridge authors
// SPDX-License-Identifier: Apache-2.0

/**
 * Stable machine-readable reasons. Branch on these, not on message text.
 */
export const CODES = Object.freeze({
  // configuration
  INVALID_CONFIG: 'INVALID_CONFIG',
  // model output
  MODEL_ERROR: 'MODEL_ERROR',
  ABNORMAL_STOP: 'ABNORMAL_STOP',
  TOOL_ERRORS: 'TOOL_ERRORS',
  MULTIPLE_CALLS: 'MULTIPLE_CALLS',
  UNKNOWN_TOOL: 'UNKNOWN_TOOL',
  INVALID_ARGS: 'INVALID_ARGS',
  TOO_MANY_STEPS: 'TOO_MANY_STEPS',
  // policy
  CHAIN_NOT_ALLOWED: 'CHAIN_NOT_ALLOWED',
  TOKEN_NOT_ALLOWED: 'TOKEN_NOT_ALLOWED',
  RECIPIENT_UNKNOWN: 'RECIPIENT_UNKNOWN',
  RECIPIENT_NOT_ALLOWED: 'RECIPIENT_NOT_ALLOWED',
  SELF_SEND: 'SELF_SEND',
  NOT_GROUNDED: 'NOT_GROUNDED',
  PER_TX_LIMIT: 'PER_TX_LIMIT',
  DAILY_LIMIT: 'DAILY_LIMIT',
  RATE_LIMIT: 'RATE_LIMIT',
  FEE_TOO_HIGH: 'FEE_TOO_HIGH',
  INSUFFICIENT_BALANCE: 'INSUFFICIENT_BALANCE',
  // flow
  BUSY: 'BUSY',
  EXPIRED: 'EXPIRED',
  USER_REJECTED: 'USER_REJECTED',
  CONFIRM_FAILED: 'CONFIRM_FAILED',
  WALLET_ERROR: 'WALLET_ERROR',
  // x402
  X402_NOT_CONFIGURED: 'X402_NOT_CONFIGURED',
  HOST_NOT_ALLOWED: 'HOST_NOT_ALLOWED',
  TYPED_DATA_NOT_ALLOWED: 'TYPED_DATA_NOT_ALLOWED',
  PAYEE_NOT_ALLOWED: 'PAYEE_NOT_ALLOWED',
  VALIDITY_TOO_LONG: 'VALIDITY_TOO_LONG',
  FETCH_FAILED: 'FETCH_FAILED'
})

export class BridgeError extends Error {
  /**
   * @param {string} code - One of {@link CODES}.
   * @param {string} message
   * @param {{ cause?: unknown }} [options]
   */
  constructor (code, message, options) {
    super(message, options)
    this.name = 'BridgeError'
    this.code = code
  }
}
