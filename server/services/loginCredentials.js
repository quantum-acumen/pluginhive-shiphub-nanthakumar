import { createHash, createPrivateKey, createPublicKey, webcrypto } from 'node:crypto'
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

function sharedKeys(pem) {
  try {
    const key = createPrivateKey(pem)
    if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails.modulusLength !== modulusLength) throw new Error()
    return {
      publicKey: createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64'),
      pkcs8: key.export({ format: 'der', type: 'pkcs8' }),
    }
  } catch {
    throw new Error('LOGIN_PRIVATE_KEY must contain a 3072-bit RSA private key in PEM format.')
  }
}

export function createLoginCredentials({ privateKeyPem, redis } = {}) {
  const usedCiphertexts = new Map()
  const shared = privateKeyPem ? sharedKeys(privateKeyPem) : null
  let keys

  async function getKeys() {
    if (shared) {
      keys ??= subtle.importKey('pkcs8', shared.pkcs8, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['decrypt'])
        .then((privateKey) => ({ publicKey: shared.publicKey, privateKey }))
      return keys
    }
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

  async function recordLogin(ciphertext, now) {
    const retention = loginLifetimeMs + clockSkewMs
    const unavailable = () => new HttpError(503, 'LOGIN_UNAVAILABLE', 'Sign-in is busy. Please try again later.')
    if (redis) {
      const digest = createHash('sha256').update(ciphertext).digest('hex')
      if (!redis.isReady) throw unavailable()
      let claimed
      try {
        claimed = await redis.withCommandOptions({ abortSignal: AbortSignal.timeout(500) })
          .set(`shiphub:auth:login:replay:${digest}`, '1', { NX: true, PX: retention })
      } catch {
        throw unavailable()
      }
      if (claimed !== 'OK') throw invalidCredentials()
      return
    }

    for (const [previous, expiresAt] of usedCiphertexts) {
      if (expiresAt > now) break
      usedCiphertexts.delete(previous)
    }
    if (usedCiphertexts.has(ciphertext)) throw invalidCredentials()
    if (usedCiphertexts.size >= maxRememberedLogins) throw unavailable()
    usedCiphertexts.set(ciphertext, now + retention)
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
      await recordLogin(encryptedPassword, now)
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
