const protocols = {
  DATABASE_URL: ['postgres:', 'postgresql:'],
  TRACKING_DATABASE_URL: ['postgres:', 'postgresql:'],
  MONGODB_URI: ['mongodb:', 'mongodb+srv:'],
}

export function databaseAddress(env, name) {
  const value = env[name]?.trim()
  if (!value) throw new Error(`${name} is required.`)
  if (env.NODE_ENV?.trim() !== 'production') return value

  const invalid = () => new Error(`${name} must use a non-loopback database address in production.`)
  try {
    const uri = /^(\w[\w+]*:)\/\/([^/?#]+)(.*)$/.exec(value)
    if (!uri || !protocols[name].includes(uri[1])) throw invalid()
    const hosts = uri[2].slice(uri[2].lastIndexOf('@') + 1).split(',')
    for (const host of hosts) {
      // Use the HTTP URL parser to normalize IPv4 shorthand and IPv6 addresses.
      const parsed = new URL('http://' + decodeURIComponent(host))
      const hostname = parsed.hostname.replace(/\.$/, '')
      if (parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.username || parsed.password ||
          hostname === 'localhost' || hostname.endsWith('.localhost') ||
          /^(127\.|0\.|\[::\]|\[::1\]|\[::ffff:(?:7f|0))/i.test(hostname) ||
          decodeURIComponent(host).includes('/')) throw invalid()
    }
    // Disallow connection-string options that can override the validated host.
    const parameters = new URLSearchParams(uri[3].split('?')[1] ?? '')
    if ([...parameters.keys()].some((key) => ['host', 'hostaddr', 'service', 'socket'].includes(key.toLowerCase()))) throw invalid()
    return value
  } catch {
    throw invalid()
  }
}

export function runStartupMigrations(env) {
  const value = env.RUN_STARTUP_MIGRATIONS?.trim()
  if (value && value !== 'true' && value !== 'false') {
    throw new Error('RUN_STARTUP_MIGRATIONS must be true or false.')
  }
  return value !== 'false'
}
