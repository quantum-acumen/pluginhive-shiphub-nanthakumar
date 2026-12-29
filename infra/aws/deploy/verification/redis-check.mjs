import { createClient } from 'redis'

let redis
const deadline = setTimeout(() => {
  console.error('Redis check timed out. Verify the endpoint and ECS network access.')
  process.exit(1)
}, 15_000).unref()

try {
  redis = createClient({
    url: process.env.REDIS_URL,
    disableOfflineQueue: true,
    socket: { connectTimeout: 5_000, reconnectStrategy: false },
  })
  redis.on('error', () => {}) // Report failures once without exposing the URL or raw provider errors.
  await redis.connect()
  const response = await redis.withCommandOptions({ abortSignal: AbortSignal.timeout(5_000) }).ping()
  if (response !== 'PONG') throw new Error('Unexpected Redis response')
  console.log('Redis authentication and PING passed from ECS.')
} catch (error) {
  if (/WRONGPASS|invalid username-password|invalid password|authentication failed|invalid or missing auth|NOAUTH/i.test(error.message)) {
    console.error('Redis rejected the credentials. Replace /shiphub-lab/runtime/api/redis-url with the current Redis TCP connection URL.')
  } else {
    console.error('Redis PING failed. Check the endpoint, TLS, read/write permissions, and access from the ECS network.')
  }
  process.exitCode = 1
} finally {
  clearTimeout(deadline)
  if (redis?.isOpen) redis.destroy()
}
