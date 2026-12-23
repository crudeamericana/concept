import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import type { GuideDocument } from '@yarn/shared';
import { DeviceAuthStore } from '../deviceAuth.js';
import { GuideHelperClient } from '../guideHelper.js';
import { GuideManager } from '../guideManager.js';
import { GuideShareManager } from '../guideShareManager.js';
import { LibraryDatabase } from '../libraryDb.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'yarn-guide-share-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('GuideShareManager fail-closed sharing', () => {
  it('bakes redactions, strips private OCR & hidden steps from manifest, persists share, and unpublishes', async () => {
    const dir = await makeTempDir();
    const guidesRoot = path.join(dir, 'guides');
    const db = new LibraryDatabase(path.join(dir, 'library.sqlite'));
    const helper = new GuideHelperClient({ forceMock: true });
    const manager = new GuideManager({ guidesRoot, libraryDb: db, helper });
    const deviceAuth = new DeviceAuthStore(dir, {
      isEncryptionAvailable: () => false,
      encryptString: (v: string) => Buffer.from(v, 'utf8'),
      decryptString: (b: Buffer) => b.toString('utf8'),
    });

    const sampleFrame = path.join(dir, 'raw.png');
    await execFileAsync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=#F7F6F2:s=320x180:d=1',
      '-frames:v', '1', sampleFrame,
    ]);

    const uploaded = new Map<string, Uint8Array | string>();
    const calls: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push(`${method} ${url}`);

      if (method === 'POST' && url.endsWith('/api/v1/guides/init')) {
        return new Response(
          JSON.stringify({
            id: 'sh_guide01',
            shareUrl: 'https://yarn.test/g/sh_guide01',
            manifestUrl: 'https://api.yarn.test/api/v1/guides/sh_guide01/assets/manifest.json',
            uploadBaseUrl: 'https://api.yarn.test/api/v1/guides/sh_guide01/assets',
            expiresAt: Date.now() + 86_400_000,
          }),
          { status: 201 }
        );
      }
      if (method === 'PUT' && url.includes('/assets/')) {
        const name = url.split('/').pop()!;
        const body = init?.body;
        if (typeof body === 'string') {
          uploaded.set(name, body);
        } else if (body instanceof Uint8Array) {
          uploaded.set(name, body);
        }
        return new Response(
          JSON.stringify({ ok: true, name, url, sizeBytes: 100 }),
          { status: 200 }
        );
      }
      if (method === 'POST' && url.endsWith('/complete')) {
        return new Response(JSON.stringify({ ok: true, status: 'active' }), { status: 200 });
      }
      if (method === 'DELETE' && url.includes('/api/v1/guides/sh_guide01')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response('unexpected', { status: 500 });
    };

    try {
      const started = await manager.startCapture({
        mode: 'window',
        autoRedact: true,
        title: 'Shareable Guide',
      });
      helper.emitSyntheticEvent({
        type: 'step.captured',
        sessionId: started.sessionId!,
        seq: 1,
        timestampMs: 500,
        kind: 'click',
        appName: 'Browser',
        elementRole: 'button',
        elementLabel: 'Send',
        frame: { x: 0.5, y: 0.5, w: 0.2, h: 0.1 },
        clickPoint: { x: 0.6, y: 0.55 },
        confidence: 0.95,
        beforeFramePath: sampleFrame,
        frameWidth: 320,
        frameHeight: 180,
        frameDiff: 0.4,
        ocrBlocks: [{ text: 'alice@example.com', box: { x: 0.1, y: 0.1, w: 0.4, h: 0.1 } }],
      });
      helper.emitSyntheticEvent({
        type: 'step.captured',
        sessionId: started.sessionId!,
        seq: 2,
        timestampMs: 1200,
        kind: 'click',
        appName: 'Browser',
        elementRole: 'group',
        frame: { x: 0.05, y: 0.05, w: 0.1, h: 0.1 },
        clickPoint: { x: 0.1, y: 0.1 },
        confidence: 0.2,
      });

      const doc = await manager.stopCapture();
      expect(doc).not.toBeNull();

      const shareManager = new GuideShareManager(db, manager, deviceAuth, undefined, mockFetch);
      const result = await shareManager.shareGuide(doc!.id, 'free');

      expect(result.shareId).toBe('sh_guide01');
      expect(result.shareUrl).toBe('https://yarn.test/g/sh_guide01');
      expect(result.redactionsApplied).toBe(1);
      expect(result.guide.share?.status).toBe('active');

      // Uploaded step image must differ from original unredacted frame
      const rawBytes = await readFile(sampleFrame);
      const uploadedImg = uploaded.get('step-0001.png') as Uint8Array;
      expect(uploadedImg).toBeDefined();
      expect(Buffer.compare(rawBytes, Buffer.from(uploadedImg))).not.toBe(0);

      // Uploaded manifest must strip raw OCR nearbyText, localPath, and hidden low-conf step
      const manifestRaw = uploaded.get('manifest.json') as string;
      expect(manifestRaw).toBeDefined();
      expect(manifestRaw).not.toContain('alice@example.com');
      const manifest = JSON.parse(manifestRaw) as GuideDocument;
      expect(manifest.steps).toHaveLength(1);
      expect(manifest.steps[0]?.screenshot?.localPath).toBe('remote');
      expect(manifest.steps[0]?.screenshot?.remoteUrl).toContain('step-0001.png');
      expect(manifest.steps[0]?.screenshot?.redactions).toHaveLength(0);
      expect(manifest.steps[0]?.evidence.nearbyText).toHaveLength(0);

      // Unpublish removes share from SQLite and calls DELETE
      const afterUnpub = await shareManager.unpublishGuide(doc!.id);
      expect(afterUnpub?.share).toBeNull();
      expect(calls.some((c) => c.startsWith('DELETE '))).toBe(true);
    } finally {
      helper.dispose();
      db.close();
    }
  });
});
