// Copyright 2026 The qvac-wdk-bridge authors
// SPDX-License-Identifier: Apache-2.0

import { canonicalDecimal } from './amount.js'

// A proposal is "grounded" when the amount and the recipient both appear in what the
// user typed in this turn. Text that reached the model some other way (a tool result, a
// retrieved document, OCR) can make it emit a proposal, but it cannot make the user's own
// message contain the numbers. Small models also invent amounts; this catches that too.

function fold (text) {
  return String(text).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
}

/**
 * Extracts the numbers written with digits in a text, as canonical decimal strings.
 * "1,000" and "1.000,50" style separators are read both ways when ambiguous, so
 * "5,50" yields "5.5" and "1,000" yields both "1000" and "1".
 *
 * Known limit: the reading is not locale-aware. "send 1.000 USDT" from a user who means 1
 * therefore also grounds a proposal of 1000. Grounding only says the digits came from the
 * user; the per-transfer cap and the confirmation screen decide the rest.
 *
 * @param {string} text
 * @returns {Set<string>}
 */
export function numbersIn (text) {
  const out = new Set()
  const add = (s) => {
    const c = canonicalDecimal(s.replace(/^0+(?=\d)/, ''))
    if (c) out.add(c)
  }
  const body = String(text).replace(/0x[0-9a-fA-F]+/g, ' ')
  for (const match of body.matchAll(/(?<![A-Za-z0-9.,])\d[\d.,]*/g)) {
    const raw = match[0].replace(/[.,]+$/, '')
    if (/^\d+$/.test(raw)) {
      add(raw)
      continue
    }
    const simple = raw.match(/^(\d+)([.,])(\d+)$/)
    if (simple) {
      const [, whole, , frac] = simple
      add(whole + '.' + frac)
      if (frac.length === 3) add(whole + frac)
      continue
    }
    const lastSep = Math.max(raw.lastIndexOf('.'), raw.lastIndexOf(','))
    const whole = raw.slice(0, lastSep).replace(/[.,]/g, '')
    const frac = raw.slice(lastSep + 1)
    add(whole + '.' + frac)
    add(whole + frac)
  }
  return out
}

/**
 * @param {Object} input
 * @param {string} input.userText - What the user typed in this turn.
 * @param {string} input.amount - The proposed amount, a decimal string.
 * @param {string} [input.recipientName] - The contact name the proposal resolved to.
 * @param {string} input.recipientAddress
 * @returns {{ amount: boolean, recipient: boolean }}
 */
export function grounding ({ userText, amount, recipientName, recipientAddress }) {
  const text = fold(userText ?? '')
  const wanted = canonicalDecimal(amount)
  const amountOk = wanted !== null && numbersIn(text).has(wanted)

  let recipientOk = text.includes(recipientAddress.toLowerCase())
  if (!recipientOk && recipientName) {
    const name = fold(recipientName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    recipientOk = new RegExp('(^|[^a-z0-9])' + name + '($|[^a-z0-9])').test(text)
  }
  return { amount: amountOk, recipient: recipientOk }
}
