import { jest } from '@jest/globals'
import { connectWithRetry } from '../../db/retry.js'

test('fails fast with configuration guidance on PostgreSQL auth errors', async () => {
  const error = Object.assign(new Error('authentication failed'), {
    code: '28P01',
  })
  const connect = jest.fn().mockRejectedValue(error)

  await expect(connectWithRetry(connect, 'PostgreSQL')).rejects.toThrow(
    /Check DATABASE_URL and POSTGRES_PASSWORD/,
  )
  expect(connect).toHaveBeenCalledTimes(1)
})
