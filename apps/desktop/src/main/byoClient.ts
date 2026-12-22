import { createHash, createHmac, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import {
  ByoConfigInputSchema,
  type ByoConfigInput,
  type ByoConnectionTestResult,
} from '@yarn/shared';

type FetchLike = typeof fetch;

function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

function encodeRfc3986(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function joinObjectKey(prefix: string, relativeKey: string): string {
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/');
  const cleanRel = relativeKey.replace(/^\/+/, '').replace(/\/{2,}/g, '/');
  return cleanPrefix ? `${cleanPrefix}/${cleanRel}` : cleanRel;
}

/**
 * Zero-dependency S3/R2/B2 SigV4 direct uploader using built-in node:crypto.
 * Credentials stay strictly in the desktop main process and never touch our backend.
 */
export class ByoS3Client {
  private readonly config: ByoConfigInput;

  constructor(
    config: ByoConfigInput,
    private readonly fetchImpl: FetchLike = fetch
  ) {
    this.config = ByoConfigInputSchema.parse(config);
  }

  buildObjectKey(relativeKey: string): string {
    return joinObjectKey(this.config.keyPrefix, relativeKey);
  }

  buildPublicUrl(objectKey: string): string {
    const base = this.config.publicBaseUrl.replace(/\/+$/, '');
    const encodedPath = objectKey.split('/').map(encodeRfc3986).join('/');
    return `${base}/${encodedPath}`;
  }

  private signRequest(params: {
    method: 'PUT' | 'DELETE';
    objectKey: string;
    payloadHash: string;
    contentType?: string;
    contentLength?: number;
    now?: Date;
  }): { url: string; headers: Record<string, string> } {
    const now = params.now ?? new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, ''); // YYYYMMDDTHHMMSSZ
    const dateStamp = amzDate.slice(0, 8);
    const region = this.config.region || 'auto';
    const service = 's3';

    const endpoint = new URL(this.config.endpointUrl);
    const basePath = endpoint.pathname.replace(/\/+$/, '');
    const canonicalUri = `${basePath}/${encodeRfc3986(this.config.bucketName)}/${params.objectKey
      .split('/')
      .map(encodeRfc3986)
      .join('/')}`;

    const headerMap: Record<string, string> = {
      host: endpoint.host,
      'x-amz-content-sha256': params.payloadHash,
      'x-amz-date': amzDate,
    };
    if (params.contentType) {
      headerMap['content-type'] = params.contentType;
    }

    const sortedKeys = Object.keys(headerMap).sort();
    const canonicalHeaders = sortedKeys.map((k) => `${k}:${headerMap[k]!.trim()}\n`).join('');
    const signedHeaders = sortedKeys.join(';');

    const canonicalRequest = [
      params.method,
      canonicalUri,
      '',
      canonicalHeaders,
      signedHeaders,
      params.payloadHash,
    ].join('\n');

    const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join('\n');

    const kDate = hmacSha256(`AWS4${this.config.secretAccessKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, region);
    const kService = hmacSha256(kRegion, service);
    const kSigning = hmacSha256(kService, 'aws4_request');
    const signature = hmacSha256(kSigning, stringToSign).toString('hex');

    const headers: Record<string, string> = {
      'x-amz-date': amzDate,
      'x-amz-content-sha256': params.payloadHash,
      Authorization: `AWS4-HMAC-SHA256 Credential=${this.config.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
    if (params.contentType) {
      headers['Content-Type'] = params.contentType;
    }
    if (params.contentLength !== undefined) {
      headers['Content-Length'] = String(params.contentLength);
    }

    return {
      url: `${endpoint.origin}${canonicalUri}`,
      headers,
    };
  }

  async putObject(
    relativeKey: string,
    body: Uint8Array,
    contentType: string
  ): Promise<{ objectKey: string; publicUrl: string }> {
    const objectKey = this.buildObjectKey(relativeKey);
    const payloadHash = sha256Hex(body);
    const signed = this.signRequest({
      method: 'PUT',
      objectKey,
      payloadHash,
      contentType,
      contentLength: body.byteLength,
    });

    const res = await this.fetchImpl(signed.url, {
      method: 'PUT',
      headers: signed.headers,
      body: Buffer.from(body),
      redirect: 'error',
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => res.statusText);
      throw new Error(`BYO bucket PUT failed (${res.status}): ${detail.slice(0, 240)}`);
    }
    await res.body?.cancel().catch(() => undefined);

    return {
      objectKey,
      publicUrl: this.buildPublicUrl(objectKey),
    };
  }

  /**
   * Streams a large file directly from disk to the user's S3/R2/B2 bucket using
   * SigV4 UNSIGNED-PAYLOAD so multi-hundred-MB recordings never exhaust Electron RAM.
   */
  async putFile(
    relativeKey: string,
    filePath: string,
    contentType: string
  ): Promise<{ objectKey: string; publicUrl: string; sizeBytes: number }> {
    const info = await stat(filePath);
    if (this.fetchImpl !== fetch) {
      // Custom fetchImpl (unit tests) may expect Buffer body
      const bytes = await readFile(filePath);
      const uploaded = await this.putObject(relativeKey, bytes, contentType);
      return { ...uploaded, sizeBytes: info.size };
    }

    const objectKey = this.buildObjectKey(relativeKey);
    const signed = this.signRequest({
      method: 'PUT',
      objectKey,
      payloadHash: 'UNSIGNED-PAYLOAD',
      contentType,
      contentLength: info.size,
    });

    const stream = Readable.toWeb(createReadStream(filePath)) as unknown as BodyInit;
    const init: RequestInit & { duplex: 'half' } = {
      method: 'PUT',
      headers: signed.headers,
      body: stream,
      redirect: 'error',
      duplex: 'half',
    };
    const res = await this.fetchImpl(signed.url, init);

    if (!res.ok) {
      const detail = await res.text().catch(() => res.statusText);
      throw new Error(`BYO bucket PUT failed (${res.status}): ${detail.slice(0, 240)}`);
    }
    await res.body?.cancel().catch(() => undefined);

    return {
      objectKey,
      publicUrl: this.buildPublicUrl(objectKey),
      sizeBytes: info.size,
    };
  }

  async deleteObject(objectKey: string): Promise<boolean> {
    const signed = this.signRequest({
      method: 'DELETE',
      objectKey,
      payloadHash: sha256Hex(''),
    });

    const res = await this.fetchImpl(signed.url, {
      method: 'DELETE',
      headers: signed.headers,
      redirect: 'error',
    });
    await res.body?.cancel().catch(() => undefined);

    return res.ok || res.status === 404;
  }

  /**
   * End-to-end pre-flight check: writes a tiny probe object, validates public HTTPS HEAD,
   * strict HTTP 206 byte-range playback support, and GET CORS headers, then deletes the probe.
   */
  async testConnection(): Promise<ByoConnectionTestResult> {
    const probeBytes = Buffer.from('yarn-byo-probe-0123456789abcdef', 'utf8');
    const probeRelKey = `.yarn-probe-${randomBytes(6).toString('hex')}.txt`;

    let objectKey = '';
    let probeUrl = '';
    let canWrite = false;
    let publicHeadOk = false;
    let range206Ok = false;
    let corsOk = false;
    let cleanedUp = false;
    let caughtError: string | null = null;

    try {
      const putRes = await this.putObject(probeRelKey, probeBytes, 'text/plain');
      objectKey = putRes.objectKey;
      probeUrl = putRes.publicUrl;
      canWrite = true;

      // Check public HTTPS HEAD
      const headRes = await this.fetchImpl(probeUrl, {
        method: 'HEAD',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      publicHeadOk = headRes.ok;
      await headRes.body?.cancel().catch(() => undefined);

      // Check strict byte-range 206 + CORS headers
      const rangeRes = await this.fetchImpl(probeUrl, {
        method: 'GET',
        headers: {
          Range: 'bytes=0-7',
          Origin: 'https://yarn-web-eu6.pages.dev',
        },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      range206Ok = rangeRes.status === 206;
      const acao = rangeRes.headers.get('access-control-allow-origin');
      corsOk = acao === '*' || acao === 'https://yarn-web-eu6.pages.dev';
      await rangeRes.body?.cancel().catch(() => undefined);
    } catch (err) {
      caughtError = err instanceof Error ? err.message : String(err);
    } finally {
      if (objectKey) {
        cleanedUp = await this.deleteObject(objectKey).catch(() => false);
      }
    }

    if (caughtError !== null) {
      return {
        ok: false,
        canWrite,
        publicHeadOk,
        range206Ok,
        corsOk,
        cleanedUp,
        probeUrl: probeUrl || undefined,
        message: caughtError,
      };
    }

    const ok = canWrite && publicHeadOk && range206Ok && corsOk;
    let message = 'BYO bucket verified! Write, public playback, byte-range scrubbing, and CORS all passed.';
    if (!publicHeadOk) {
      message = 'Write succeeded, but Public Base URL is not publicly readable (HEAD failed). Check bucket public access / custom domain.';
    } else if (!corsOk) {
      message = 'Write & public playback succeeded, but CORS headers are missing. Paste the recommended CORS JSON into your bucket settings for captions/transcripts.';
    } else if (!range206Ok) {
      message = 'Write succeeded, but Range GET did not return HTTP 206 Partial Content. Ensure your public endpoint supports HTTP byte-range requests.';
    }

    return {
      ok,
      canWrite,
      publicHeadOk,
      range206Ok,
      corsOk,
      cleanedUp,
      probeUrl,
      message,
    };
  }
}
