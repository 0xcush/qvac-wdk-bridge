// Copyright 2026 The qvac-wdk-bridge authors
// SPDX-License-Identifier: Apache-2.0

// Keeps key material out of anything that reaches the model: history, tool results, logs.
// The bridge never reads a seed or a private key itself; this guards against the user
// pasting one into the chat, or a host app passing wallet objects into a prompt.

const HEX_64 = /\b(?:0x)?[0-9a-fA-F]{64}\b/g
const EXTENDED_KEY = /\b[xyztuv]prv[1-9A-HJ-NP-Za-km-z]{80,}\b/g
const WORD_RUN = /\b[a-z]{3,8}(?:[ \t\r\n]+[a-z]{3,8}){11,23}\b/g

/**
 * @typedef {Object} RedactOptions
 * @property {Iterable<string>} [wordlist] - The BIP-39 word list. With it, a run of words
 *   is redacted only when every word is on the list. Without it, any run of 12 to 24
 *   lowercase words of 3 to 8 letters is redacted, which can catch ordinary text.
 */

/**
 * @param {unknown} text
 * @param {RedactOptions} [options]
 * @returns {{ text: string, found: string[] }} The text with secrets replaced, and the
 *   kinds of secret that were found ("hex64", "extended-key", "mnemonic").
 */
export function redact (text, options = {}) {
  const found = new Set()
  if (typeof text !== 'string') return { text: '', found: [] }
  const words = options.wordlist ? new Set(options.wordlist) : null

  let out = text.replace(EXTENDED_KEY, () => {
    found.add('extended-key')
    return '[redacted:key]'
  })
  out = out.replace(HEX_64, () => {
    found.add('hex64')
    return '[redacted:hex64]'
  })
  out = out.replace(WORD_RUN, (run) => {
    if (words && !run.split(/[ \t\r\n]+/).every((w) => words.has(w))) return run
    found.add('mnemonic')
    return '[redacted:mnemonic]'
  })
  return { text: out, found: [...found] }
}

/**
 * Returns a copy of a QVAC history with every text part redacted.
 *
 * @template {{ role: string, content: unknown }} M
 * @param {M[]} history
 * @param {RedactOptions} [options]
 * @returns {{ history: M[], found: string[] }}
 */
export function redactHistory (history, options) {
  const found = new Set()
  const scrub = (value) => {
    const r = redact(value, options)
    r.found.forEach((f) => found.add(f))
    return r.text
  }
  const out = history.map((message) => {
    if (typeof message.content === 'string') return { ...message, content: scrub(message.content) }
    if (Array.isArray(message.content)) {
      return {
        ...message,
        content: message.content.map((part) =>
          part && part.type === 'text' && typeof part.text === 'string' ? { ...part, text: scrub(part.text) } : part)
      }
    }
    return message
  })
  return { history: out, found: [...found] }
}
