import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'

export function createDocumentStore({ bucket, region, endpoint, forcePathStyle = false, client, signedUrlSeconds = 300 }) {
  if (!bucket) throw new Error('TRACKING_DOCUMENTS_BUCKET is required.')
  const s3 = client ?? new S3Client({
    region,
    ...(endpoint ? { endpoint, forcePathStyle } : {}),
  })
  return {
    // Tracking Step 05B.1 -> Persist the label or manifest as JSON under its shipment-specific object key.
    async put(objectKey, value) {
      await s3.send(new PutObjectCommand({
        Bucket: bucket,
        Key: objectKey,
        Body: Buffer.from(JSON.stringify(value)),
        ContentType: 'application/json; charset=utf-8',
        ServerSideEncryption: endpoint ? undefined : 'AES256',
      }))
    },
    // Label Print Step 04.1 -> Grant temporary read access to the stored object.
    async signedUrl(objectKey) {
      return getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: objectKey }), { expiresIn: signedUrlSeconds })
    },
    destroy() { s3.destroy() },
  }
}
