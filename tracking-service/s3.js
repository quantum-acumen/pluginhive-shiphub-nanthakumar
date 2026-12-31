import { GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'

export function createDocumentStore({ bucket, region, endpoint, forcePathStyle = false, client, signedUrlSeconds = 300 }) {
  if (!bucket) throw new Error('TRACKING_DOCUMENTS_BUCKET is required.')
  if (!Number.isInteger(signedUrlSeconds) || signedUrlSeconds < 1 || signedUrlSeconds > 604_800) {
    throw new Error('TRACKING_SIGNED_URL_SECONDS must be an integer from 1 to 604800.')
  }
  const s3 = client ?? new S3Client({
    region,
    ...(endpoint ? { endpoint, forcePathStyle } : {}),
  })
  async function put(objectKey, value, signal, createOnly) {
    try {
      await s3.send(new PutObjectCommand({
        Bucket: bucket,
        Key: objectKey,
        Body: Buffer.from(JSON.stringify(value)),
        ContentType: 'application/json; charset=utf-8',
        CacheControl: 'private, no-store',
        ServerSideEncryption: endpoint ? undefined : 'AES256',
        ...(createOnly ? { IfNoneMatch: '*' } : {}),
      }), { abortSignal: signal })
    } catch (error) {
      if (!createOnly || error.$metadata?.httpStatusCode !== 412) throw error
    }
  }

  async function exists(objectKey, signal = AbortSignal.timeout(3000)) {
    try {
      await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: objectKey }), { abortSignal: signal })
      return true
    } catch (error) {
      if (error.$metadata?.httpStatusCode === 404) return false
      if (error.$metadata?.httpStatusCode === 403 && objectKey.startsWith('orders/')) {
        // A private bucket can report a missing key as forbidden. Preserve a real read denial.
        const listed = await s3.send(new ListObjectsV2Command({
          Bucket: bucket, Prefix: objectKey, MaxKeys: 1,
        }), { abortSignal: signal })
        if (listed.Contents?.[0]?.Key !== objectKey) return false
      }
      throw error
    }
  }

  let lastProbe
  let probeExpiresAt = 0
  return {
    async put(objectKey, value, signal = AbortSignal.timeout(15_000)) {
      await put(objectKey, value, signal, !endpoint)
    },
    exists,
    check() {
      if (probeExpiresAt <= Date.now()) {
        probeExpiresAt = Date.now() + 30_000
        lastProbe = (async () => {
          const key = '_health/tracking.json'
          await put(key, { service: 'tracking' }, AbortSignal.timeout(3000), true)
          const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: AbortSignal.timeout(3000) })
          const content = JSON.parse(await object.Body.transformToString())
          if (content.service !== 'tracking') throw new Error('Tracking storage probe content is invalid.')
        })()
      }
      return lastProbe
    },
    // Label Print Step 04.1 -> Grant temporary read access to the stored object.
    async signedUrl(objectKey) {
      return getSignedUrl(s3, new GetObjectCommand({
        Bucket: bucket, Key: objectKey, ResponseCacheControl: 'private, no-store',
      }), { expiresIn: signedUrlSeconds })
    },
    destroy() { s3.destroy() },
  }
}
