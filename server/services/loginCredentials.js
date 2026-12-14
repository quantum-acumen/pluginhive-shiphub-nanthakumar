import { webcrypto } from 'node:crypto'
import { HttpError } from '../errors.js'
import { invalidCredentials } from '../utils/commons.js'

const { subtle } = webcrypto
const loginLifetimeMs = 2 * 60 * 1000
const clockSkewMs = 30 * 1000
const maxRememberedLogins = 10_000
const modulusLength = 3072
const ciphertextLength = modulusLength / 6
const invalidCiphertextCharacter = /[^A-Za-z0-9+/]/

function isCiphertext(value) {
  return typeof value === 'string' && value.length === ciphertextLength &&
    !invalidCiphertextCharacter.test(value)
}

export function createLoginCredentials() {
  const usedCiphertexts = new Map()
  let keys

  async function getKeys() {
    keys ??= subtle.generateKey(
      {
        name: 'RSA-OAEP',
        modulusLength,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      false,
      ['encrypt', 'decrypt'],
    ).then(async ({ publicKey, privateKey }) => ({
      publicKey: Buffer.from(await subtle.exportKey('spki', publicKey)).toString('base64'),
      privateKey,
    })).catch((error) => {
      keys = undefined
      throw error
    })
    return keys
  }

  async function decryptPassword(encrypted, label) {
    const { privateKey } = await getKeys()
    let passwordBytes
    try {
      passwordBytes = await subtle.decrypt(
        { name: 'RSA-OAEP', label: Buffer.from(JSON.stringify(label)) },
        privateKey,
        Buffer.from(encrypted, 'base64'),
      )
    } catch {
      return null
    }
    if (passwordBytes.byteLength > 256 || passwordBytes.byteLength % 2 !== 0) return null
    return Buffer.from(passwordBytes).toString('utf16le')
  }

  return {
    async publicKey() {
      return (await getKeys()).publicKey
    },

    async decrypt(input) {
      if (
        !input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).length !== 3 ||
        typeof input.email !== 'string' || input.email.length > 254 ||
        !Number.isSafeInteger(input.sentAt) ||
        !isCiphertext(input.encryptedPassword)
      ) {
        throw invalidCredentials()
      }

      const { email, sentAt, encryptedPassword } = input
      const receivedAt = Date.now()
      if (sentAt <= receivedAt - loginLifetimeMs || sentAt > receivedAt + clockSkewMs) {
        throw invalidCredentials()
      }

      const password = await decryptPassword(encryptedPassword, [sentAt, email])
      const now = Date.now()
      if (password === null || password.length < 8 || sentAt <= now - loginLifetimeMs) {
        throw invalidCredentials()
      }
      for (const [ciphertext, expiresAt] of usedCiphertexts) {
        if (expiresAt > now) break
        usedCiphertexts.delete(ciphertext)
      }
      // Check and record the ciphertext together before handing off to password verification.
      if (usedCiphertexts.has(encryptedPassword)) throw invalidCredentials()
      if (usedCiphertexts.size >= maxRememberedLogins) {
        throw new HttpError(503, 'LOGIN_UNAVAILABLE', 'Sign-in is busy. Please try again later.')
      }
      usedCiphertexts.set(encryptedPassword, now + loginLifetimeMs + clockSkewMs)
      return { email, password }
    },

    async decryptPasswordChange(input, token) {
      const invalid = () => new HttpError(
        400, 'INVALID_PASSWORD_CHANGE', 'Reload the page and re-enter both passwords.',
      )
      if (
        !input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).length !== 2 ||
        !isCiphertext(input.encryptedPassword) || !isCiphertext(input.encryptedConfirmation)
      ) {
        throw invalid()
      }
      const [password, confirmation] = await Promise.all([
        decryptPassword(input.encryptedPassword, [token, 'new-password']),
        decryptPassword(input.encryptedConfirmation, [token, 'confirm-password']),
      ])
      if (password === null || confirmation === null) throw invalid()
      return { password, confirmation }
    },
  }
}
