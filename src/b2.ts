import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, ListObjectVersionsCommand, DeleteObjectsCommand } from '@aws-sdk/client-s3';
import type { Readable } from 'node:stream';

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};

const bucket = required('B2_BUCKET');
const s3 = new S3Client({
  region: process.env.B2_REGION || 'us-east-005',
  endpoint: process.env.B2_ENDPOINT || 'https://s3.us-east-005.backblazeb2.com',
  forcePathStyle: true,
  credentials: {
    accessKeyId: required('B2_KEY_ID'),
    secretAccessKey: required('B2_APPLICATION_KEY')
  }
});

export async function uploadObject(
  key: string,
  body: Readable,
  contentLength: number,
  contentType: string
): Promise<void> {
  await s3.send(new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    Body: body,
    ContentLength: contentLength,
    ContentType: contentType
  }));
}

export async function getObject(key: string) {
  return s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
}

export async function deleteObject(key: string): Promise<void> {
  await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
}

/**
 * Permanently removes every version and delete marker for one exact object key.
 * Required for versioned Backblaze B2 buckets configured to keep all versions.
 */
export async function permanentlyDeleteObject(key: string): Promise<void> {
  let keyMarker: string | undefined;
  let versionIdMarker: string | undefined;
  let foundVersion = false;

  do {
    const page = await s3.send(new ListObjectVersionsCommand({
      Bucket: bucket,
      Prefix: key,
      KeyMarker: keyMarker,
      VersionIdMarker: versionIdMarker
    }));

    const identifiers = [
      ...(page.Versions || []),
      ...(page.DeleteMarkers || [])
    ]
      .filter(item => item.Key === key && typeof item.VersionId === 'string')
      .map(item => ({ Key: key, VersionId: item.VersionId! }));

    if (identifiers.length > 0) {
      foundVersion = true;
      for (let offset = 0; offset < identifiers.length; offset += 1000) {
        const batch = identifiers.slice(offset, offset + 1000);
        const result = await s3.send(new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: batch, Quiet: true }
        }));
        if (result.Errors?.length) {
          throw new Error(`Backblaze could not delete all versions of ${key}: ${result.Errors.map(error => error.Message || error.Code || 'unknown error').join('; ')}`);
        }
      }
    }

    if (page.IsTruncated) {
      if (!page.NextKeyMarker) throw new Error(`Backblaze version listing was truncated without a continuation marker for ${key}`);
      keyMarker = page.NextKeyMarker;
      versionIdMarker = page.NextVersionIdMarker;
    } else {
      break;
    }
  } while (true);

  if (!foundVersion) {
    await deleteObject(key);
  }
}
