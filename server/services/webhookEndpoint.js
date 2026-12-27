import { Resolver } from 'node:dns/promises'
import { request } from 'node:https'
import { BlockList, isIPv4, isIP } from 'node:net'
import { HttpError } from '../errors.js'

// Reject private, link-local, shared, documentation, benchmark, and reserved ranges.
const blocked = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(network, prefix, 'ipv4')

const denied = () => new HttpError(400, 'INVALID_WEBHOOK_URL', 'Provide a public HTTPS hostname on port 443.')

export async function resolveWebhookUrl(input, resolve4 = (hostname) => new Resolver({ timeout: 1500, tries: 2 }).resolve4(hostname)) {
  let url
  try { url = new URL(input) } catch { throw denied() }
  if (typeof input !== 'string' || input.length > 1000 || url.protocol !== 'https:' || url.port ||
      url.username || url.password || url.hash || isIP(url.hostname) || !url.hostname.includes('.') ||
      /(?:^|\.)(localhost|local|internal|localhost\.localdomain|home\.arpa|test|invalid)$/i.test(url.hostname.replace(/\.$/, ''))) {
    throw denied()
  }
  const addresses = await resolve4(url.hostname)
  if (!addresses.length || addresses.some((address) => !isIPv4(address) || blocked.check(address, 'ipv4'))) throw denied()
  return { url, address: addresses[0] }
}

export async function deliverWebhook(target, body, headers) {
  const { url, address } = await resolveWebhookUrl(target)
  // Pin the validated address for TLS while retaining hostname verification. Redirects are handled as failures.
  return new Promise((resolve, reject) => {
    const outgoing = request(url, {
      method: 'POST', agent: false, family: 4, signal: AbortSignal.timeout(5000),
      lookup: (_host, options, callback) => options.all ? callback(null, [{ address, family: 4 }]) : callback(null, address, 4),
      headers: { ...headers, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, (response) => {
      resolve(response.statusCode)
      response.destroy()
    })
    outgoing.on('error', reject)
    outgoing.end(body)
  })
}
