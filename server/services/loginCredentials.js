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
        typeof input.encryptedPassword !== 'string' ||
        input.encryptedPassword.length !== ciphertextLength ||
        invalidCiphertextCharacter.test(input.encryptedPassword)
      ) {
        throw invalidCredentials()
      }

      const { email, sentAt, encryptedPassword } = input
      const receivedAt = Date.now()
      if (sentAt <= receivedAt - loginLifetimeMs || sentAt > receivedAt + clockSkewMs) {
        throw invalidCredentials()
      }

      const { privateKey } = await getKeys()
      let passwordBytes
      try {
        passwordBytes = await subtle.decrypt(
          { name: 'RSA-OAEP', label: Buffer.from(JSON.stringify([sentAt, email])) },
          privateKey,
          Buffer.from(encryptedPassword, 'base64'),
        )
      } catch {
        throw invalidCredentials()
      }
      const now = Date.now()
      if (
        passwordBytes.byteLength < 16 || passwordBytes.byteLength > 256 ||
        passwordBytes.byteLength % 2 !== 0 || sentAt <= now - loginLifetimeMs
      ) {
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
      return { email, password: Buffer.from(passwordBytes).toString('utf16le') }
    },
  }
}
