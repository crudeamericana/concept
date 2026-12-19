import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { InitVideoResponse, ShareProgressEvent } from '@freeloom/shared';
import { DeviceAuthStore } from '../deviceAuth.js';
import { probeFfmpeg } from '../ffmpeg.js';
import { LibraryDatabase } from '../libraryDb.js';
import { ShareManager, generateQrSvg } from '../shareManager.js';

const execFileAsync = promisify(execFile);

describe('DeviceAuthStore & offline QR generation', () => {
  it('persists a stable 256-bit device hash and API settings', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'freeloom-auth-'));
    try {
      const store1 = new DeviceAuthStore(tmpDir);
      const hash1 = await store1.getDeviceHash();
      expect(hash1).toMatch(/^[a-f0-9]{64}$/);

      // Second instance reloads the exact same secret
      const store2 = new DeviceAuthStore(tmpDir);
      expect(await store2.getDeviceHash()).toBe(hash1);

      const updated = await store2.updateSettings({ apiBaseUrl: 'https://api.freeloom.example/' });
      expect(updated.apiBaseUrl).toBe('https://api.freeloom.example');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('generates a valid SVG QR code locally without network calls', async () => {
    const svg = await generateQrSvg('https://v.freeloom.example/abc1234567');
    expect(svg).toContain('<svg');
    expect(svg).toContain('</svg>');
  });
});

describe('ShareManager end-to-end desktop share & unpublish flow', () => {
  it('exports faststart MP4, uploads thumbnail + video, completes, generates QR, and unpublishes', async () => {
    const caps = await probeFfmpeg();
    if (!caps.available || !caps.binaryPath || !caps.preferredH264Encoder) {
      return;
    }

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'freeloom-share-'));
    const db = new LibraryDatabase(path.join(tmpRoot, 'library.sqlite'));
    const auth = new DeviceAuthStore(tmpRoot);
    await auth.updateSettings({ apiBaseUrl: 'https://api.freeloom.test' });

    try {
      const recDir = path.join(tmpRoot, 'recordings', 'rec-share-1');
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
        id: 'rec-share-1',
        title: 'Quick Demo',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        durationMs: 1000,
        width: 640,
        height: 360,
        fps: 30,
        sizeBytes: 10_000,
        localDir: recDir,
        mediaPath,
        thumbnailPath: thumbPath,
      });

      const uploadedKinds: string[] = [];
      let deletedShareId: string | null = null;

      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? 'GET';

        if (method === 'POST' && url === 'https://api.freeloom.test/api/v1/videos/init') {
          const res: InitVideoResponse = {
            id: 'shr1234567',
            shareUrl: 'https://v.freeloom.test/shr1234567',
            status: 'uploading',
            expiresAt: Date.now() + 45 * 86400 * 1000,
            objectKey: 'v/shr1234567/tok.mp4',
            mediaUrl: 'https://free-media.freeloom.test/v/shr1234567/tok.mp4',
            thumbnailUrl: 'https://free-media.freeloom.test/v/shr1234567/tok.jpg',
            transcriptUrl: null,
            uploadTargets: {
              video: {
                url: 'https://r2.test/video.mp4',
                method: 'PUT',
                headers: { 'Content-Type': 'video/mp4' },
              },
              thumbnail: {
                url: 'https://r2.test/thumb.jpg',
                method: 'PUT',
                headers: { 'Content-Type': 'image/jpeg' },
              },
              transcript: null,
            },
          };
          return new Response(JSON.stringify(res), { status: 201 });
        }

        if (method === 'PUT' && url === 'https://r2.test/thumb.jpg') {
          uploadedKinds.push('thumbnail');
          return new Response(null, { status: 200 });
        }

        if (method === 'PUT' && url === 'https://r2.test/video.mp4') {
          uploadedKinds.push('video');
          return new Response(null, { status: 200 });
        }

        if (method === 'POST' && url === 'https://api.freeloom.test/api/v1/videos/shr1234567/complete') {
          return new Response(JSON.stringify({ id: 'shr1234567', status: 'active' }), { status: 200 });
        }

        if (method === 'DELETE' && url === 'https://api.freeloom.test/api/v1/videos/shr1234567') {
          deletedShareId = 'shr1234567';
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }

        return new Response('Not found', { status: 404 });
      }) as typeof fetch;

      const manager = new ShareManager(db, auth, undefined, mockFetch);
      const stages: ShareProgressEvent['stage'][] = [];

      const result = await manager.shareRecording('rec-share-1', 'free', (evt) => {
        stages.push(evt.stage);
      });

      expect(result.shareUrl).toBe('https://v.freeloom.test/shr1234567');
      expect(result.qrSvg).toContain('<svg');
      expect(result.recording.share?.status).toBe('active');
      expect(uploadedKinds).toEqual(['thumbnail', 'video']);
      expect(stages).toContain('exporting');
      expect(stages).toContain('done');

      // Unpublish removes remote share while keeping local recording intact
      const afterUnpub = await manager.unpublishRecording('rec-share-1');
      expect(deletedShareId).toBe('shr1234567');
      expect(afterUnpub?.share).toBeNull();
      expect(db.getRecordingById('rec-share-1')).not.toBeNull();
    } finally {
      db.close();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
