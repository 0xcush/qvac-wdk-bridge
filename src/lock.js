// Copyright 2026 The qvac-wdk-bridge authors
// SPDX-License-Identifier: Apache-2.0

/**
 * A first-in, first-out async mutex. `run(fn)` starts `fn` only after every earlier
 * `run` has settled, so the awaits inside one critical section never interleave with
 * another. A rejection in one section does not block the next.
 *
 * @returns {{ readonly pending: number, run: <T>(fn: () => T | Promise<T>) => Promise<T> }}
 *   `pending` counts the running section plus the queued ones. It changes in the same
 *   synchronous tick as `run`, so "check pending, then run" cannot be raced.
 */
export function createLock () {
  let tail = Promise.resolve()
  let pending = 0
  const settle = () => { pending-- }
  return {
    get pending () {
      return pending
    },
    run (fn) {
      pending++
      const result = tail.then(fn)
      tail = result.then(settle, settle)
      return result
    }
  }
}
