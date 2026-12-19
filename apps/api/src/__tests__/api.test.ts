import { describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import type { CommentRow, ReactionRow, VideoRow, WorkerEnv } from '../types.js';

function createMockEnv(): WorkerEnv {
  const videos = new Map<string, VideoRow>();
  const comments: CommentRow[] = [];
  const reactions: ReactionRow[] = [];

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
                owner_user_id: null,
                owner_device_hash: String(args[1]),
                title: String(args[2]),
                duration_ms: Number(args[3]),
                width: Number(args[4]),
                height: Number(args[5]),
                size_bytes: Number(args[6]),
                storage_tier: 'byo',
                media_url: String(args[7]),
                thumbnail_url: (args[8] as string | null) ?? null,
                r2_object_key: null,
                transcript_url: (args[9] as string | null) ?? null,
                status: 'active',
                expires_at: null,
                created_at: Number(args[10]),
              };
              videos.set(row.id, row);
            } else {
              const row: VideoRow = {
                id: String(args[0]),
                owner_user_id: null,
                owner_device_hash: String(args[1]),
                title: String(args[2]),
                duration_ms: Number(args[3]),
                width: Number(args[4]),
                height: Number(args[5]),
                size_bytes: Number(args[6]),
                storage_tier: args[7] as 'free' | 'paid',
                media_url: String(args[8]),
                thumbnail_url: (args[9] as string | null) ?? null,
                r2_object_key: (args[10] as string | null) ?? null,
                transcript_url: (args[11] as string | null) ?? null,
                status: 'uploading',
                expires_at: (args[12] as number | null) ?? null,
                created_at: Number(args[13]),
              };
              videos.set(row.id, row);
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
          } else if (sql.startsWith('INSERT INTO reactions')) {
            reactions.push({
              id: String(args[0]),
              video_id: String(args[1]),
              emoji: String(args[2]),
              timestamp_ms: Number(args[3]),
              viewer_fingerprint: String(args[4]),
              created_at: Number(args[5]),
            });
          }
          return { success: true };
        },
      };
      return stmt;
    },
  } as unknown as D1Database;

  return {
    DB: mockDb,
    FREE_BUCKET: {} as R2Bucket,
    PAID_BUCKET: {} as R2Bucket,
    FREE_EXPIRY_DAYS: '45',
    PUBLIC_WEB_BASE_URL: 'https://v.freeloom.test',
    FREE_MEDIA_BASE_URL: 'https://free-media.freeloom.test',
    PAID_MEDIA_BASE_URL: 'https://paid-media.freeloom.test',
  };
}

const VALID_DEVICE_HASH = 'a'.repeat(64);

describe('freeloom-api routes', () => {
  it('returns health status', async () => {
    const app = createApp();
    const res = await app.request('/health', {}, createMockEnv());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, service: 'freeloom-api' });
  });

  it('initializes a free video upload and enforces 1080p cap', async () => {
    const app = createApp();
    const env = createMockEnv();

    const okRes = await app.request(
      '/api/v1/videos/init',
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
          sizeBytes: 15_000_000,
          storageTier: 'free',
          hasTranscript: true,
        }),
      },
      env
    );
    expect(okRes.status).toBe(201);
    const created = (await okRes.json()) as { id: string; shareUrl: string; status: string };
    expect(created.status).toBe('uploading');
    expect(created.shareUrl).toBe(`https://v.freeloom.test/${created.id}`);

    // Reject 2K on free tier
    const badRes = await app.request(
      '/api/v1/videos/init',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-device-hash': VALID_DEVICE_HASH,
        },
        body: JSON.stringify({
          title: 'Too high res',
          durationMs: 42000,
          width: 2560,
          height: 1440,
          sizeBytes: 15_000_000,
          storageTier: 'free',
        }),
      },
      env
    );
    expect(badRes.status).toBe(400);
  });

  it('registers a permanent BYO video, rejects private IPs, and supports viewer comments + reactions', async () => {
    const app = createApp();
    const env = createMockEnv();

    // Reject SSRF / private IP URL
    const ssrfRes = await app.request(
      '/api/v1/videos/register-byo',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-device-hash': VALID_DEVICE_HASH,
        },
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
      '/api/v1/videos/register-byo',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-device-hash': VALID_DEVICE_HASH,
        },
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
    const reg = (await regRes.json()) as { id: string; expiresAt: null };
    expect(reg.expiresAt).toBeNull();

    // Add comment & reaction
    const commentRes = await app.request(
      `/api/v1/videos/${reg.id}/comments`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          authorName: 'Alex',
          body: 'Super clear explanation!',
          timestampMs: 14500,
        }),
      },
      env
    );
    expect(commentRes.status).toBe(201);

    const rxRes = await app.request(
      `/api/v1/videos/${reg.id}/reactions`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ emoji: '🔥', timestampMs: 14500 }),
      },
      env
    );
    expect(rxRes.status).toBe(201);

    // Fetch public viewer payload
    const getRes = await app.request(`/api/v1/videos/${reg.id}`, {}, env);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
    const payload = (await getRes.json()) as {
      status: string;
      comments: { authorName: string }[];
      reactions: { emoji: string }[];
    };
    expect(payload.status).toBe('active');
    expect(payload.comments).toHaveLength(1);
    expect(payload.comments[0]?.authorName).toBe('Alex');
    expect(payload.reactions[0]?.emoji).toBe('🔥');
  });
});
