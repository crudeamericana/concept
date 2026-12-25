import { describe, expect, it } from 'vitest';
import type { InitVideoResponse } from '@yarn/shared';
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
  bucketStats: { headCalls: number; getCalls: number };
} {
  const videos = new Map<string, VideoRow>();
  const comments: CommentRow[] = [];
  const reactions: ReactionRow[] = [];
  const reports: { id: string; video_id: string; reason: string }[] = [];
  const freeObjects = new Map<string, StoredR2Object>();
  const bucketStats = { headCalls: 0, getCalls: 0 };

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
        bucketStats.headCalls += 1;
        const found = store.get(key);
        if (!found) return null;
        return {
          key,
          size: found.bytes.byteLength,
          httpMetadata: { contentType: found.contentType },
        };
      },
      async get(key: string, options?: { range?: { offset: number; length: number } }) {
        bucketStats.getCalls += 1;
        const found = store.get(key);
        if (!found) return null;
        const slice = options?.range
          ? found.bytes.subarray(options.range.offset, options.range.offset + options.range.length)
          : found.bytes;
        return {
          key,
          size: found.bytes.byteLength,
          body: slice,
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
            const id = String(args[args.length - 1]);
            const existing = videos.get(id);
            if (existing) {
              existing.owner_user_id = (args[0] as string | null) ?? null;
              existing.title = String(args[1]);
              existing.duration_ms = Number(args[2]);
              existing.width = Number(args[3]);
              existing.height = Number(args[4]);
              existing.size_bytes = Number(args[5]);
              existing.storage_tier = args[6] as 'free' | 'paid';
              existing.media_url = String(args[7]);
              existing.thumbnail_url = (args[8] as string | null) ?? null;
              existing.r2_object_key = (args[9] as string | null) ?? null;
              existing.transcript_url = (args[10] as string | null) ?? null;
              existing.status = 'uploading';
              existing.expires_at = (args[11] as number | null) ?? null;
              existing.created_at = Number(args[12]);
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
            const vid = String(args[args.length - 1]);
            let removed = 0;
            for (let i = comments.length - 1; i >= 0; i--) {
              const c = comments[i]!;
              if (c.video_id === vid && (c.id === cid || c.parent_id === cid)) {
                comments.splice(i, 1);
                removed++;
              }
            }
            return { success: true, meta: { changes: removed } };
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
          return { success: true, meta: { changes: 1 } };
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
      PUBLIC_WEB_BASE_URL: 'https://v.yarn.test',
      FREE_MEDIA_BASE_URL: 'https://free-media.yarn.test',
      PAID_MEDIA_BASE_URL: 'https://paid-media.yarn.test',
      UPLOAD_SIGNING_SECRET: 'test-upload-secret',
      ...overrides,
    },
    freeObjects,
    reports,
    bucketStats,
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
      bucketName: 'yarn-free',
      objectKey: 'v/abc123/tok.mp4',
      contentType: 'video/mp4',
      expiresInSeconds: 900,
      now: new Date('2026-12-19T08:00:00Z'),
    });

    const parsed = new URL(url);
    expect(parsed.origin).toBe('https://acc123.r2.cloudflarestorage.com');
    expect(parsed.pathname).toBe('/yarn-free/v/abc123/tok.mp4');
    expect(parsed.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    expect(parsed.searchParams.get('X-Amz-Credential')).toBe(
      'AKIAEXAMPLE/20261219/auto/s3/aws4_request'
    );
    expect(parsed.searchParams.get('X-Amz-Expires')).toBe('900');
    expect(parsed.searchParams.get('X-Amz-Signature')).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe('yarn-api Phase 2 routes', () => {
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

  it('enforces upload token objectKey binding, uploading state, size limits, and HTTP 206/416/HEAD media Range requests', async () => {
    const app = createApp();
    const { env } = createMockEnv();

    // Init two videos to test cross-key token reuse
    const initA = (await (
      await app.request(
        'http://api.test/api/v1/videos/init',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-device-hash': VALID_DEVICE_HASH },
          body: JSON.stringify({
            title: 'Video A',
            durationMs: 10_000,
            width: 1280,
            height: 720,
            sizeBytes: 1024,
            storageTier: 'free',
          }),
        },
        env
      )
    ).json()) as InitVideoResponse;

    const initB = (await (
      await app.request(
        'http://api.test/api/v1/videos/init',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-device-hash': VALID_DEVICE_HASH },
          body: JSON.stringify({
            title: 'Video B',
            durationMs: 10_000,
            width: 1280,
            height: 720,
            sizeBytes: 1024,
            storageTier: 'free',
          }),
        },
        env
      )
    ).json()) as InitVideoResponse;

    // Cross-video token reuse must fail with 401
    const stolenPut = await app.request(
      initB.uploadTargets.video.url,
      {
        method: 'PUT',
        headers: initA.uploadTargets.video.headers,
        body: new Uint8Array(64).fill(1),
      },
      env
    );
    expect(stolenPut.status).toBe(401);

    // Oversized thumbnail (>5 MB) must fail with 413
    const hugeThumb = await app.request(
      initA.uploadTargets.thumbnail.url,
      {
        method: 'PUT',
        headers: initA.uploadTargets.thumbnail.headers,
        body: new Uint8Array(6 * 1024 * 1024),
      },
      env
    );
    expect(hugeThumb.status).toBe(413);

    // Upload valid payload for Video A and complete it
    const mediaBytes = new Uint8Array(100);
    for (let i = 0; i < 100; i++) mediaBytes[i] = i;
    const validPut = await app.request(
      initA.uploadTargets.video.url,
      {
        method: 'PUT',
        headers: initA.uploadTargets.video.headers,
        body: mediaBytes,
      },
      env
    );
    expect(validPut.status).toBe(200);

    const completeA = await app.request(
      `http://api.test/api/v1/videos/${initA.id}/complete`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-device-hash': VALID_DEVICE_HASH },
        body: JSON.stringify({ hasThumbnail: false, hasTranscript: false }),
      },
      env
    );
    expect(completeA.status).toBe(200);

    // Overwriting an already-active video with the old upload token must fail with 409
    const latePut = await app.request(
      initA.uploadTargets.video.url,
      {
        method: 'PUT',
        headers: initA.uploadTargets.video.headers,
        body: new Uint8Array(32).fill(9),
      },
      env
    );
    expect(latePut.status).toBe(409);

    // Media proxy HEAD, 206 Partial Content, and 416 Range Not Satisfiable
    const mediaUrl = `http://api.test/api/v1/media/free/${initA.objectKey}`;
    const headRes = await app.request(mediaUrl, { method: 'HEAD' }, env);
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('Accept-Ranges')).toBe('bytes');
    expect(headRes.headers.get('Content-Length')).toBe('100');

    const rangeRes = await app.request(mediaUrl, { headers: { Range: 'bytes=10-19' } }, env);
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('Content-Range')).toBe('bytes 10-19/100');
    expect(rangeRes.headers.get('Content-Length')).toBe('10');
    const slice = new Uint8Array(await rangeRes.arrayBuffer());
    expect(Array.from(slice)).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);

    const badRangeRes = await app.request(mediaUrl, { headers: { Range: 'bytes=500-600' } }, env);
    expect(badRangeRes.status).toBe(416);
    expect(badRangeRes.headers.get('Content-Range')).toBe('bytes */100');
  });

  it('returns 400 for 0-byte uploads, skips R2 head() on non-Range GET, sets nosniff, and trims PUBLIC_WEB_BASE_URL', async () => {
    const app = createApp();
    const { env, bucketStats } = createMockEnv({
      PUBLIC_WEB_BASE_URL: '  https://v.yarn.test///  ',
    });

    const healthRes = await app.request('http://api.test/api/v1/videos/missing123', {}, env);
    expect(healthRes.status).toBe(404);
    expect(healthRes.headers.get('x-content-type-options')).toBe('nosniff');

    const initRes = await app.request(
      'http://api.test/api/v1/videos/init',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-device-hash': VALID_DEVICE_HASH },
        body: JSON.stringify({
          title: 'Polish Check',
          durationMs: 5000,
          width: 1280,
          height: 720,
          sizeBytes: 16,
          storageTier: 'free',
        }),
      },
      env
    );
    expect(initRes.status).toBe(201);
    const init = (await initRes.json()) as InitVideoResponse;
    expect(init.shareUrl).toBe(`https://v.yarn.test/${init.id}`);

    // 0-byte stream without Content-Length returns 400 (not 413)
    const emptyStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
    const emptyReq = new Request(init.uploadTargets.video.url, {
      method: 'PUT',
      headers: init.uploadTargets.video.headers,
      body: emptyStream,
      duplex: 'half',
    } as RequestInit);
    const emptyRes = await app.request(emptyReq, undefined, env);
    expect(emptyRes.status).toBe(400);

    // Upload valid bytes and verify non-Range GET uses get() directly without head()
    const payload = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const putRes = await app.request(
      init.uploadTargets.video.url,
      { method: 'PUT', headers: init.uploadTargets.video.headers, body: payload },
      env
    );
    expect(putRes.status).toBe(200);

    bucketStats.headCalls = 0;
    bucketStats.getCalls = 0;
    const mediaRes = await app.request(`http://api.test/api/v1/media/free/${init.objectKey}`, {}, env);
    expect(mediaRes.status).toBe(200);
    expect(mediaRes.headers.get('Content-Length')).toBe('6');
    expect(mediaRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(Array.from(new Uint8Array(await mediaRes.arrayBuffer()))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(bucketStats.headCalls).toBe(0);
    expect(bucketStats.getCalls).toBe(1);
  });
});

