const encoder = new TextEncoder();

function toHex(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function hmacSha256(key: Uint8Array | ArrayBuffer, data: string): Promise<ArrayBuffer> {
  const rawKey = key instanceof ArrayBuffer ? key : new Uint8Array(key).buffer;
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    rawKey,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(data));
}

async function sha256Hex(data: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(data));
  return toHex(digest);
}

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

export interface R2PresignInput {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucketName: string;
  objectKey: string;
  contentType: string;
  contentLength?: number;
  expiresInSeconds?: number;
  now?: Date;
}

/**
 * Pure Web Crypto AWS Signature V4 presigned PUT URL generator for Cloudflare R2.
 * Runs natively in Cloudflare Workers with zero Node.js polyfills.
 */
export async function createR2PresignedPutUrl(input: R2PresignInput): Promise<string> {
  const now = input.now ?? new Date();
  const expires = Math.min(3600, Math.max(60, Math.round(input.expiresInSeconds ?? 1800)));

  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, ''); // YYYYMMDDTHHMMSSZ
  const dateStamp = iso.slice(0, 8);
  const region = 'auto';
  const service = 's3';
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;

  const host = `${input.accountId}.r2.cloudflarestorage.com`;
  const canonicalUri = `/${encodeRfc3986(input.bucketName)}/${input.objectKey
    .split('/')
    .map(encodeRfc3986)
    .join('/')}`;

  const headerPairs: [string, string][] = [
    ['content-type', input.contentType],
    ['host', host],
  ];
  if (input.contentLength !== undefined && Number.isInteger(input.contentLength) && input.contentLength > 0) {
    headerPairs.push(['content-length', String(input.contentLength)]);
  }
  headerPairs.sort((a, b) => a[0].localeCompare(b[0]));

  const signedHeaders = headerPairs.map(([k]) => k).join(';');
  const canonicalHeaders = `${headerPairs.map(([k, v]) => `${k}:${v}`).join('\n')}\n`;

  const queryParams: [string, string][] = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${input.accessKeyId}/${credentialScope}`],
    ['X-Amz-Date', iso],
    ['X-Amz-Expires', String(expires)],
    ['X-Amz-SignedHeaders', signedHeaders],
  ];

  const canonicalQuery = queryParams
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .sort()
    .join('&');

  const canonicalRequest = [
    'PUT',
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    iso,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = await hmacSha256(encoder.encode(`AWS4${input.secretAccessKey}`), dateStamp);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, service);
  const kSigning = await hmacSha256(kService, 'aws4_request');
  const signature = toHex(await hmacSha256(kSigning, stringToSign));

  return `https://${host}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

/**
 * Signs a short-lived upload token bound to videoId, kind, and exact R2 objectKey
 * so tokens cannot be replayed across re-uploads or after completion.
 */
export async function signWorkerUploadToken(
  secret: string,
  videoId: string,
  kind: 'video' | 'thumbnail' | 'transcript',
  expiresAtMs: number,
  objectKey: string
): Promise<string> {
  const payload = `${videoId}:${kind}:${objectKey}:${expiresAtMs}`;
  const sig = toHex(await hmacSha256(encoder.encode(secret), payload));
  return `${expiresAtMs}.${sig}`;
}

export async function verifyWorkerUploadToken(
  secret: string,
  videoId: string,
  kind: 'video' | 'thumbnail' | 'transcript',
  token: string | undefined,
  objectKey: string,
  nowMs: number = Date.now()
): Promise<boolean> {
  if (!secret || !token || !objectKey) return false;
  const dot = token.indexOf('.');
  if (dot <= 0) return false;

  const expiresAtMs = Number(token.slice(0, dot));
  const providedSig = token.slice(dot + 1);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs < nowMs) return false;

  const expected = await signWorkerUploadToken(secret, videoId, kind, expiresAtMs, objectKey);
  const expectedSig = expected.slice(expected.indexOf('.') + 1);
  if (providedSig.length !== expectedSig.length) return false;

  // Constant-time comparison
  let diff = 0;
  for (let i = 0; i < expectedSig.length; i++) {
    diff |= expectedSig.charCodeAt(i) ^ providedSig.charCodeAt(i);
  }
  return diff === 0;
}
