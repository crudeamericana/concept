import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { ByoConfigInput } from '@yarn/shared';
import { ByoS3Client } from '../byoClient.js';
import { DeviceAuthStore } from '../deviceAuth.js';
import { probeFfmpeg } from '../ffmpeg.js';
import { LibraryDatabase } from '../libraryDb.js';
import { ShareManager } from '../shareManager.js';

const execFileAsync = promisify(execFile);

const SAMPLE_BYO_CONFIG: ByoConfigInput = {
  provider: 'r2',
  endpointUrl: 'https://acc123.r2.cloudflarestorage.com',
  bucketName: 'my-videos',
  region: 'auto',
  accessKeyId: 'AKIA1234567890TEST',
  secretAccessKey: 'super-secret-r2-key-value-12345',
  publicBaseUrl: 'https://videos.mybrand.example',
  keyPrefix: 'yarn',
};

describe('BYO S3/R2 client & keychain credential redaction', () => {
  it('stores BYO credentials encrypted locally and never leaks secretAccessKey in public config', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'yarn-byo-auth-'));
    try {
      const store = new DeviceAuthStore(tmpDir);
      expect((await store.getByoPublicConfig()).configured).toBe(false);

      const pub = await store.saveByoCredentials(SAMPLE_BYO_CONFIG);
      expect(pub.configured).toBe(true);
      expect(pub.accessKeyIdPreview).toBe('AKIA••••TEST');
      expect(pub.hasSecretKey).toBe(true);
      expect(JSON.stringify(pub)).not.toContain('super-secret-r2-key');

      const reloaded = await store.getByoCredentials();
      expect(reloaded?.secretAccessKey).toBe(SAMPLE_BYO_CONFIG.secretAccessKey);

      await store.clearByoCredentials();
      expect((await store.getByoPublicConfig()).configured).toBe(false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('validates write, public HEAD, byte-range 206, CORS, and cleanup via testConnection()', async () => {
    const bucket = new Map<string, Uint8Array>();

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';

      if (method === 'PUT' && url.startsWith('https://acc123.r2.cloudflarestorage.com/my-videos/')) {
        const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
        expect(auth).toContain('AWS4-HMAC-SHA256');
        const key = url.replace('https://acc123.r2.cloudflarestorage.com/my-videos/', '');
        bucket.set(key, new Uint8Array(init?.body as Buffer));
        return new Response(null, { status: 200 });
      }
      if (method === 'HEAD' && url.startsWith('https://videos.mybrand.example/')) {
        const key = url.replace('https://videos.mybrand.example/', '');
        return new Response(null, { status: bucket.has(key) ? 200 : 404 });
      }
      if (method === 'GET' && url.startsWith('https://videos.mybrand.example/')) {
        const key = url.replace('https://videos.mybrand.example/', '');
        const bytes = bucket.get(key);
        if (!bytes) return new Response(null, { status: 404 });
        return new Response(bytes.subarray(0, 8), {
          status: 206,
          headers: {
            'Access-Control-Allow-Origin': '*',
            'Accept-Ranges': 'bytes',
          },
        });
      }
      if (method === 'DELETE' && url.startsWith('https://acc123.r2.cloudflarestorage.com/my-videos/')) {
        const key = url.replace('https://acc123.r2.cloudflarestorage.com/my-videos/', '');
        bucket.delete(key);
        return new Response(null, { status: 204 });
      }
      return new Response('Unhandled', { status: 500 });
    }) as typeof fetch;

    const client = new ByoS3Client(SAMPLE_BYO_CONFIG, mockFetch);
    const res = await client.testConnection();
    expect(res.ok).toBe(true);
    expect(res.canWrite).toBe(true);
    expect(res.publicHeadOk).toBe(true);
    expect(res.range206Ok).toBe(true);
    expect(res.corsOk).toBe(true);
    expect(res.cleanedUp).toBe(true);
    expect(bucket.size).toBe(0);
  });

  it('fails range206Ok when public URL returns 200 instead of 206 and still cleans up probe object', async () => {
    const bucket = new Map<string, Uint8Array>();

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';

      if (method === 'PUT') {
        const key = url.replace('https://acc123.r2.cloudflarestorage.com/my-videos/', '');
        bucket.set(key, new Uint8Array(init?.body as Buffer));
        return new Response(null, { status: 200 });
      }
      if (method === 'HEAD') return new Response(null, { status: 200 });
      if (method === 'GET') {
        // Broken CDN ignoring Range header and returning full 200
        return new Response('full-body', {
          status: 200,
          headers: { 'Access-Control-Allow-Origin': '*' },
        });
      }
      if (method === 'DELETE') {
        const key = url.replace('https://acc123.r2.cloudflarestorage.com/my-videos/', '');
        bucket.delete(key);
        return new Response(null, { status: 204 });
      }
      return new Response('Unhandled', { status: 500 });
    }) as typeof fetch;

    const client = new ByoS3Client(SAMPLE_BYO_CONFIG, mockFetch);
    const res = await client.testConnection();
    expect(res.ok).toBe(false);
    expect(res.canWrite).toBe(true);
    expect(res.publicHeadOk).toBe(true);
    expect(res.range206Ok).toBe(false);
    expect(res.cleanedUp).toBe(true);
    expect(bucket.size).toBe(0);
  });

  it('uploads directly to BYO bucket and registers permanent link (preserving existingVideoId)', async () => {
    const caps = await probeFfmpeg();
    if (!caps.available || !caps.binaryPath || !caps.preferredH264Encoder) {
      return;
    }

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'yarn-byo-share-'));
    const db = new LibraryDatabase(path.join(tmpRoot, 'library.sqlite'));
    const auth = new DeviceAuthStore(tmpRoot);
    await auth.updateSettings({ apiBaseUrl: 'https://api.yarn.test' });
    await auth.saveByoCredentials(SAMPLE_BYO_CONFIG);

    try {
      const recDir = path.join(tmpRoot, 'recordings', 'rec-byo-1');
      const mediaPath = path.join(recDir, 'master.mp4');
      const thumbPath = path.join(recDir, 'thumbnail.jpg');
      await execFileAsync('mkdir', ['-p', recDir]);
      await execFileAsync(caps.binaryPath, [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc=duration=1:size=640x360:rate=30',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
        '-c:v', caps.preferredH264Encoder, '-c:a', 'aac',
        '-movflags', '+faststart',
        mediaPath,
      ]);
      await writeFile(thumbPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

      db.insertRecording({
        id: 'rec-byo-1',
        title: 'Permanent BYO Video',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        durationMs: 1000,
        width: 640,
        height: 360,
        fps: 30,
        sizeBytes: 12_000,
        localDir: recDir,
        mediaPath,
        thumbnailPath: thumbPath,
      });

      // Pretend this recording previously had an active free share that we are migrating to BYO
      db.upsertShare('rec-byo-1', {
        shareId: 'existing123',
        storageTier: 'free',
        status: 'active',
        shareUrl: 'https://v.yarn.test/existing123',
        mediaUrl: 'https://free-media.yarn.test/v/existing123/old.mp4',
        expiresAt: Date.now() + 10 * 86400 * 1000,
        uploadedAt: Date.now() - 86400 * 1000,
      });

      let putCount = 0;
      let registeredPayload: Record<string, unknown> | null = null;

      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? 'GET';

        if (method === 'PUT' && url.startsWith('https://acc123.r2.cloudflarestorage.com/my-videos/')) {
          putCount += 1;
          return new Response(null, { status: 200 });
        }

        if (method === 'POST' && url === 'https://api.yarn.test/api/v1/videos/register-byo') {
          registeredPayload = JSON.parse(String(init?.body)) as Record<string, unknown>;
          // Confirm BYO secrets were NEVER transmitted to our backend
          expect(String(init?.body)).not.toContain('super-secret-r2-key');
          return new Response(
            JSON.stringify({
              id: 'existing123',
              shareUrl: 'https://v.yarn.test/existing123',
              status: 'active',
              storageTier: 'byo',
              expiresAt: null,
            }),
            { status: 200 }
          );
        }

        return new Response('Not Found', { status: 404 });
      }) as typeof fetch;

      const manager = new ShareManager(db, auth, undefined, mockFetch);
      const res = await manager.shareRecording('rec-byo-1', 'byo');

      expect(putCount).toBe(2); // thumbnail + video directly to user's R2 bucket
      expect(registeredPayload?.existingVideoId).toBe('existing123');
      expect(String(registeredPayload?.mediaUrl)).toMatch(/^https:\/\/videos\.mybrand\.example\/yarn\//);
      expect(res.recording.share?.storageTier).toBe('byo');
      expect(res.recording.share?.expiresAt).toBeNull();
      expect(res.qrSvg).toContain('<svg');
    } finally {
      db.close();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
