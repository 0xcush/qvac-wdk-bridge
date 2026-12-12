// Copyright 2026 The qvac-wdk-bridge authors
// SPDX-License-Identifier: Apache-2.0

// The text the user reads after a wallet operation is rendered here, from the validated
// operation and the wallet's own result. The model does not write it.

const en = {
  sent: 'Sent {amount} {symbol} to {to}.',
  paid: 'Paid {amount} {symbol} to {host}.',
  fetched: 'Fetched {host}. No payment was needed.',
  balance: 'Your balance is {amount} {symbol}.',
  address: 'Your address is {address}.',
  USER_REJECTED: 'Cancelled. Nothing was sent.',
  EXPIRED: 'The confirmation expired. Nothing was sent.',
  WALLET_ERROR: 'The wallet could not complete the operation. It was not retried.',
  INVALID_ARGS: 'I need an amount in digits and a recipient.',
  RECIPIENT_UNKNOWN: 'I could not find that recipient in your contacts.',
  RECIPIENT_NOT_ALLOWED: 'That recipient is not in your contacts.',
  NOT_GROUNDED: 'Please write the amount in digits and the recipient in your message.',
  PER_TX_LIMIT: 'That amount is over the limit for one transfer.',
  DAILY_LIMIT: 'That amount is over your 24-hour limit.',
  RATE_LIMIT: 'You reached the number of operations allowed in 24 hours.',
  INSUFFICIENT_BALANCE: 'Your balance is not enough for that amount.',
  FEE_TOO_HIGH: 'The network fee is too high right now.',
  HOST_NOT_ALLOWED: 'That site is not on the list of sites this wallet can pay.',
  denied: 'I cannot do that operation.',
  failed: 'Something went wrong. Nothing was sent.'
}

const es = {
  sent: 'Enviaste {amount} {symbol} a {to}.',
  paid: 'Pagaste {amount} {symbol} a {host}.',
  fetched: 'Se consultó {host}. No hubo que pagar.',
  balance: 'Tu saldo es {amount} {symbol}.',
  address: 'Tu dirección es {address}.',
  USER_REJECTED: 'Cancelado. No se envió nada.',
  EXPIRED: 'La confirmación venció. No se envió nada.',
  WALLET_ERROR: 'La billetera no pudo completar la operación. No se reintentó.',
  INVALID_ARGS: 'Necesito un monto en números y un destinatario.',
  RECIPIENT_UNKNOWN: 'No encontré a ese destinatario en tus contactos.',
  RECIPIENT_NOT_ALLOWED: 'Ese destinatario no está en tus contactos.',
  NOT_GROUNDED: 'Escribe el monto en números y el destinatario en tu mensaje.',
  PER_TX_LIMIT: 'Ese monto supera el límite por envío.',
  DAILY_LIMIT: 'Ese monto supera tu límite de 24 horas.',
  RATE_LIMIT: 'Llegaste al número de operaciones permitidas en 24 horas.',
  INSUFFICIENT_BALANCE: 'Tu saldo no alcanza para ese monto.',
  FEE_TOO_HIGH: 'La comisión de la red está muy alta en este momento.',
  HOST_NOT_ALLOWED: 'Ese sitio no está en la lista de sitios que esta billetera puede pagar.',
  denied: 'No puedo hacer esa operación.',
  failed: 'Algo salió mal. No se envió nada.'
}

const LOCALES = { en, es }

/**
 * @param {string} [locale] - 'en' (default) or 'es'.
 * @param {Record<string, string>} [overrides]
 * @returns {(key: string, vars?: Record<string, string>, fallback?: string) => string}
 */
export function createMessages (locale = 'en', overrides = {}) {
  const table = { ...(Object.hasOwn(LOCALES, locale) ? LOCALES[locale] : en), ...overrides }
  return (key, vars = {}, fallback = 'denied') => {
    const template = (Object.hasOwn(table, key) ? table[key] : undefined) ?? table[fallback]
    return template.replace(/\{(\w+)\}/g, (_, name) => vars[name] ?? '')
  }
}
