const nonRetryableCodes = new Set(['28P01', '28000', '3D000', 18])

const pause = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds))

export async function connectWithRetry(connect, label) {
  let lastError
  for (let attempt = 1; attempt <= 12; attempt += 1) {
    try {
      await connect()
      console.info(`${label} database connected.`)
      return
    } catch (error) {
      if (nonRetryableCodes.has(error.code)) {
        const hint =
          label === 'PostgreSQL'
            ? 'Check DATABASE_URL and POSTGRES_PASSWORD. An existing database volume keeps the role password used when it was initialized.'
            : 'Check MONGODB_URI and the database authentication settings.'
        throw new Error(`${label} rejected its configured credentials or database. ${hint}`, {
          cause: error,
        })
      }

      lastError = error
      console.error(
        `${label} database connection attempt ${attempt}/12 failed: ${error.message}`,
      )
      if (attempt < 12) await pause(1500)
    }
  }
  throw lastError
}
