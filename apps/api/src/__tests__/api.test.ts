import { describe, expect, it } from 'vitest';
import type { InitVideoResponse } from '@freeloom/shared';
import { createApp } from '../app.js';
import { createR2PresignedPutUrl } from '../r2Presign.js';
import type { CommentRow, ReactionRow, VideoRow, WorkerEnv } from '../types.js';

interface StoredR2Object {
  bytes: Uint8Array;
  contentType: string;
}

function createMockEnv(overrides?: Partial<WorkerEnv>): {
  env: WorkerEnv;
  freeObjects: Map<string, StoredR2Object>;
  reports: { id: string; video_id: string; reason: string }[];
} {
  const videos = new Map<string, VideoRow>();
  const comments: CommentRow[] = [];
  const reactions: ReactionRow[] = [];
  const reports: { id: string; video_id: string; reason: string }[] = [];
  const freeObjects = new Map<string, StoredR2Object>();

  const makeMockBucket = (store: Map<string, StoredR2Object>): R2Bucket =>
    ({
      async put(key: string, value: ArrayBuffer | Uint8Array, opts?: { httpMetadata?: { contentType?: string } }) {
        const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
        store.set(key, {
          bytes,
          contentType: opts?.httpMetadata?.contentType ?? 'application/octet-stream',
        });
        return { key, size: bytes.byteLength };
      },
      async head(key: string) {
        const found = store.get(key);
        if (!found) return null;
        return { key, size: found.bytes.byteLength };
      },
      async get(key: string) {
        const found = store.get(key);
        if (!found) return null;
        return {
          key,
          size: found.bytes.byteLength,
          body: found.bytes,
          httpMetadata: { contentType: found.contentType },
        };
      },
      async delete(key: string) {
        store.delete(key);
      },
    }) as unknown as R2Bucket;

  const mockDb = {
    prepare(sql: string) {
      let args: unknown[] = [];
      const stmt = {
        bind(...values: unknown[]) {
          args = values;
          return stmt;
        },
        async first<T = unknown>(): Promise<T | null> {
          if (sql.includes('FROM videos WHERE id = ?')) {
            return (videos.get(String(args[0])) as T | undefined) ?? null;
          }
          return null;
        },
        async all<T = unknown>(): Promise<{ results: T[] }> {
          if (sql.includes('FROM comments WHERE video_id = ?')) {
            const vid = String(args[0]);
            return { results: comments.filter((c) => c.video_id === vid) as T[] };
          }
          if (sql.includes('FROM reactions WHERE video_id = ?')) {
            const vid = String(args[0]);
            return { results: reactions.filter((r) => r.video_id === vid) as T[] };
          }
          return { results: [] };
        },
        async run() {
          if (sql.startsWith('INSERT INTO videos')) {
            if (sql.includes("'byo'")) {
              const row: VideoRow = {
                id: String(args[0]),
                owner_user_id: (args[1] as string | null) ?? null,
                owner_device_hash: String(args[2]),
                title: String(args[3]),
                duration_ms: Number(args[4]),
                width: Number(args[5]),
                height: Number(args[6]),
                size_bytes: Number(args[7]),
                storage_tier: 'byo',
                media_url: String(args[8]),
                thumbnail_url: (args[9] as string | null) ?? null,
                r2_object_key: null,
                transcript_url: (args[10] as string | null) ?? null,
                status: 'active',
                expires_at: null,
                created_at: Number(args[11]),
              };
              videos.set(row.id, row);
            } else {
              const row: VideoRow = {
                id: String(args[0]),
                owner_user_id: (args[1] as string | null) ?? null,
                owner_device_hash: String(args[2]),
                title: String(args[3]),
                duration_ms: Number(args[4]),
                width: Number(args[5]),
                height: Number(args[6]),
                size_bytes: Number(args[7]),
                storage_tier: args[8] as 'free' | 'paid',
                media_url: String(args[9]),
                thumbnail_url: (args[10] as string | null) ?? null,
                r2_object_key: (args[11] as string | null) ?? null,
                transcript_url: (args[12] as string | null) ?? null,
                status: 'uploading',
                expires_at: (args[13] as number | null) ?? null,
                created_at: Number(args[14]),
              };
              videos.set(row.id, row);
            }
          } else if (sql.includes("SET status = 'active'")) {
            const id = String(args[3]);
            const existing = videos.get(id);
            if (existing) {
              existing.status = 'active';
              existing.size_bytes = Number(args[0]);
              existing.thumbnail_url = (args[1] as string | null) ?? null;
              existing.transcript_url = (args[2] as string | null) ?? null;
            }
          } else if (sql.includes("SET status = 'deleted'")) {
            const id = String(args[0]);
            const existing = videos.get(id);
            if (existing) existing.status = 'deleted';
          } else if (sql.includes("status = 'uploading'")) {
            // Link-preserving restore UPDATE
            const id = String(args[11]);
            const existing = videos.get(id);
            if (existing) {
              existing.title = String(args[0]);
              existing.duration_ms = Number(args[1]);
              existing.width = Number(args[2]);
              existing.height = Number(args[3]);
              existing.size_bytes = Number(args[4]);
              existing.storage_tier = args[5] as 'free' | 'paid';
              existing.media_url = String(args[6]);
              existing.thumbnail_url = (args[7] as string | null) ?? null;
              existing.r2_object_key = (args[8] as string | null) ?? null;
              existing.transcript_url = (args[9] as string | null) ?? null;
              existing.status = 'uploading';
              existing.expires_at = (args[10] as number | null) ?? null;
            }
          } else if (sql.startsWith('INSERT INTO comments')) {
            comments.push({
              id: String(args[0]),
              video_id: String(args[1]),
              parent_id: (args[2] as string | null) ?? null,
              author_name: String(args[3]),
              timestamp_ms: (args[4] as number | null) ?? null,
              body: String(args[5]),
              created_at: Number(args[6]),
            });
          } else if (sql.startsWith('DELETE FROM comments')) {
            const cid = String(args[0]);
            const vid = String(args[1]);
            const idx = comments.findIndex((c) => c.id === cid && c.video_id === vid);
            if (idx !== -1) comments.splice(idx, 1);
          } else if (sql.startsWith('INSERT INTO reactions')) {
            reactions.push({
              id: String(args[0]),
              video_id: String(args[1]),
              emoji: String(args[2]),
              timestamp_ms: Number(args[3]),
              viewer_fingerprint: String(args[4]),
              created_at: Number(args[5]),
            });
          } else if (sql.startsWith('INSERT INTO reports')) {
            reports.push({
              id: String(args[0]),
              video_id: String(args[1]),
              reason: String(args[2]),
            });
          }
          return { success: true };
        },
      };
      return stmt;
    },
  } as unknown as D1Database;

  return {
    env: {
      DB: mockDb,
      FREE_BUCKET: makeMockBucket(freeObjects),
      PAID_BUCKET: makeMockBucket(new Map()),
      FREE_EXPIRY_DAYS: '45',
      PUBLIC_WEB_BASE_URL: 'https://v.freeloom.test',
      FREE_MEDIA_BASE_URL: 'https://free-media.freeloom.test',
      PAID_MEDIA_BASE_URL: 'https://paid-media.freeloom.test',
      UPLOAD_SIGNING_SECRET: 'test-upload-secret',
      ...overrides,
    },
    freeObjects,
    reports,
  };
}

const VALID_DEVICE_HASH = 'a'.repeat(64);
const OTHER_DEVICE_HASH = 'b'.repeat(64);

describe('R2 SigV4 presigner', () => {
  it('generates a valid AWS4-HMAC-SHA256 presigned PUT URL for Cloudflare R2', async () => {
    const url = await createR2PresignedPutUrl({
      accountId: 'acc123',
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'supersecret',
      bucketName: 'freeloom-free',
      objectKey: 'v/abc123/tok.mp4',
      contentType: 'video/mp4',
      expiresInSeconds: 900,
      now: new Date('2026-12-19T08:00:00Z'),
    });

    const parsed = new URL(url);
    expect(parsed.origin).toBe('https://acc123.r2.cloudflarestorage.com');
    expect(parsed.pathname).toBe('/freeloom-free/v/abc123/tok.mp4');
    expect(parsed.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    expect(parsed.searchParams.get('X-Amz-Credential')).toBe(
      'AKIAEXAMPLE/20261219/auto/s3/aws4_request'
    );
    expect(parsed.searchParams.get('X-Amz-Expires')).toBe('900');
    expect(parsed.searchParams.get('X-Amz-Signature')).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe('freeloom-api Phase 2 routes', () => {
  it('completes full init -> upload -> complete -> viewer GET -> delete lifecycle', async () => {
    const app = createApp();
    const { env, freeObjects } = createMockEnv();

    // 1. Init free upload
    const initRes = await app.request(
      'http://api.test/api/v1/videos/init',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-device-hash': VALID_DEVICE_HASH,
        },
        body: JSON.stringify({
          title: 'Bug repro',
          durationMs: 42000,
          width: 1920,
          height: 1080,
          sizeBytes: 15_000,
          storageTier: 'free',
          hasTranscript: false,
        }),
      },
      env
    );
    expect(initRes.status).toBe(201);
    const init = (await initRes.json()) as InitVideoResponse;
    expect(init.status).toBe('uploading');
    expect(init.uploadTargets.video.url).toContain(`/api/v1/uploads/${init.id}/video`);

    // 2. Upload thumbnail and video via signed Worker upload endpoint
    const thumbPut = await app.request(
      init.uploadTargets.thumbnail.url,
      {
        method: 'PUT',
        headers: init.uploadTargets.thumbnail.headers,
        body: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      },
      env
    );
    expect(thumbPut.status).toBe(200);

    const videoBytes = new Uint8Array(2048).fill(7);
    const videoPut = await app.request(
      init.uploadTargets.video.url,
      {
        method: 'PUT',
        headers: init.uploadTargets.video.headers,
        body: videoBytes,
      },
      env
    );
    expect(videoPut.status).toBe(200);
    expect(freeObjects.has(init.objectKey)).toBe(true);

    // 3. Complete verifies R2 HEAD & flips status to active
    const completeRes = await app.request(
      `http://api.test/api/v1/videos/${init.id}/complete`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-device-hash': VALID_DEVICE_HASH,
        },
        body: JSON.stringify({ hasThumbnail: true, hasTranscript: false }),
      },
      env
    );
    expect(completeRes.status).toBe(200);
    const completed = (await completeRes.json()) as { status: string; sizeBytes: number };
    expect(completed.status).toBe('active');
    expect(completed.sizeBytes).toBe(2048);

    // 4. Delete rejects wrong device hash, succeeds for owner and purges R2 objects
    const forbiddenDel = await app.request(
      `http://api.test/api/v1/videos/${init.id}`,
      { method: 'DELETE', headers: { 'x-device-hash': OTHER_DEVICE_HASH } },
      env
    );
    expect(forbiddenDel.status).toBe(403);

    const okDel = await app.request(
      `http://api.test/api/v1/videos/${init.id}`,
      { method: 'DELETE', headers: { 'x-device-hash': VALID_DEVICE_HASH } },
      env
    );
    expect(okDel.status).toBe(200);
    expect(freeObjects.has(init.objectKey)).toBe(false);

    // Subsequent GET returns 404
    const afterDelGet = await app.request(`http://api.test/api/v1/videos/${init.id}`, {}, env);
    expect(afterDelGet.status).toBe(404);
  });

  it('rejects oversized R2 object on /complete and immediately deletes it from R2', async () => {
    const app = createApp();
    const { env, freeObjects } = createMockEnv();

    const initRes = await app.request(
      'http://api.test/api/v1/videos/init',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-device-hash': VALID_DEVICE_HASH },
        body: JSON.stringify({
          title: 'Sneaky oversize',
          durationMs: 10000,
          width: 1920,
          height: 1080,
          sizeBytes: 1000,
          storageTier: 'free',
        }),
      },
      env
    );
    const init = (await initRes.json()) as InitVideoResponse;

    // Simulate an attacker uploading >500 MB directly via presigned URL
    freeObjects.set(init.objectKey, {
      bytes: { byteLength: 501 * 1024 * 1024 } as unknown as Uint8Array,
      contentType: 'video/mp4',
    });

    const completeRes = await app.request(
      `http://api.test/api/v1/videos/${init.id}/complete`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-device-hash': VALID_DEVICE_HASH },
        body: JSON.stringify({ hasThumbnail: false }),
      },
      env
    );
    expect(completeRes.status).toBe(413);
    expect(freeObjects.has(init.objectKey)).toBe(false);
  });

  it('supports BYO SSRF checks, comments, creator moderation, reactions, and abuse reports', async () => {
    const app = createApp();
    const { env, reports } = createMockEnv();

    // Reject SSRF / private IP URL
    const ssrfRes = await app.request(
      'http://api.test/api/v1/videos/register-byo',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-device-hash': VALID_DEVICE_HASH },
        body: JSON.stringify({
          title: 'SSRF attempt',
          durationMs: 10000,
          width: 1920,
          height: 1080,
          sizeBytes: 5_000_000,
          mediaUrl: 'https://169.254.169.254/secret.mp4',
        }),
      },
      env
    );
    expect(ssrfRes.status).toBe(400);

    // Register valid 4K BYO video
    const regRes = await app.request(
      'http://api.test/api/v1/videos/register-byo',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-device-hash': VALID_DEVICE_HASH },
        body: JSON.stringify({
          title: '4K Walkthrough',
          durationMs: 120000,
          width: 3840,
          height: 2160,
          sizeBytes: 250_000_000,
          mediaUrl: 'https://media.mybucket.example/walkthrough.mp4',
          thumbnailUrl: 'https://media.mybucket.example/walkthrough.jpg',
        }),
      },
      env
    );
    expect(regRes.status).toBe(201);
    const reg = (await regRes.json()) as { id: string };

    // Comment + Reaction + Report
    const commentRes = await app.request(
      `http://api.test/api/v1/videos/${reg.id}/comments`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ authorName: 'Alex', body: 'Super clear!', timestampMs: 14500 }),
      },
      env
    );
    expect(commentRes.status).toBe(201);
    const comment = (await commentRes.json()) as { id: string };

    const rxRes = await app.request(
      `http://api.test/api/v1/videos/${reg.id}/reactions`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ emoji: '🔥', timestampMs: 14500 }),
      },
      env
    );
    expect(rxRes.status).toBe(201);

    const reportRes = await app.request(
      `http://api.test/api/v1/videos/${reg.id}/report`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason: 'spam', details: 'Test report' }),
      },
      env
    );
    expect(reportRes.status).toBe(201);
    expect(reports).toHaveLength(1);

    // Creator deletes comment
    const delCommentRes = await app.request(
      `http://api.test/api/v1/videos/${reg.id}/comments/${comment.id}`,
      { method: 'DELETE', headers: { 'x-device-hash': VALID_DEVICE_HASH } },
      env
    );
    expect(delCommentRes.status).toBe(200);

    const getRes = await app.request(`http://api.test/api/v1/videos/${reg.id}`, {}, env);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
    const payload = (await getRes.json()) as { comments: unknown[]; reactions: { emoji: string }[] };
    expect(payload.comments).toHaveLength(0);
    expect(payload.reactions[0]?.emoji).toBe('🔥');
  });
});
