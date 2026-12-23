import { describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import type { GuideCommentRow, GuideRow, WorkerEnv } from '../types.js';

interface StoredObj {
  bytes: Uint8Array;
  contentType: string;
}

function createMockGuideEnv() {
  const guides = new Map<string, GuideRow>();
  const comments: GuideCommentRow[] = [];
  const freeObjects = new Map<string, StoredObj>();

  const makeBucket = (store: Map<string, StoredObj>): R2Bucket =>
    ({
      async put(key: string, value: ArrayBuffer | Uint8Array, opts?: { httpMetadata?: { contentType?: string } }) {
        const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
        store.set(key, { bytes, contentType: opts?.httpMetadata?.contentType ?? 'application/octet-stream' });
        return { key, size: bytes.byteLength };
      },
      async head(key: string) {
        const found = store.get(key);
        if (!found) return null;
        return { key, size: found.bytes.byteLength, httpMetadata: { contentType: found.contentType } };
      },
      async get(key: string) {
        const found = store.get(key);
        if (!found) return null;
        return {
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(found.bytes);
              controller.close();
            },
          }),
          httpMetadata: { contentType: found.contentType },
        };
      },
      async list(opts?: { prefix?: string }) {
        const prefix = opts?.prefix ?? '';
        const objects = [...store.keys()]
          .filter((k) => k.startsWith(prefix))
          .map((key) => ({ key }));
        return { objects, truncated: false };
      },
      async delete(key: string) {
        store.delete(key);
      },
    }) as unknown as R2Bucket;

  const db = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async run() {
              if (sql.includes('INSERT INTO guides')) {
                const row: GuideRow = {
                  id: String(args[0]),
                  owner_user_id: (args[1] as string | null) ?? null,
                  owner_device_hash: String(args[2]),
                  title: String(args[3]),
                  summary: String(args[4]),
                  step_count: Number(args[5]),
                  storage_tier: args[6] as GuideRow['storage_tier'],
                  manifest_url: String(args[7]),
                  thumbnail_url: (args[8] as string | null) ?? null,
                  r2_prefix: (args[9] as string | null) ?? null,
                  linked_video_id: (args[10] as string | null) ?? null,
                  status: args[11] as GuideRow['status'],
                  expires_at: (args[12] as number | null) ?? null,
                  created_at: Number(args[13]),
                };
                guides.set(row.id, row);
                return { success: true };
              }
              if (sql.includes("UPDATE guides SET status = 'active'")) {
                const g = guides.get(String(args[1]));
                if (g) {
                  g.status = 'active';
                  g.thumbnail_url = (args[0] as string | null) ?? null;
                }
                return { success: true };
              }
              if (sql.includes("UPDATE guides SET status = 'deleted'")) {
                const g = guides.get(String(args[0]));
                if (g) g.status = 'deleted';
                return { success: true };
              }
              if (sql.includes('INSERT INTO guide_comments')) {
                comments.push({
                  id: String(args[0]),
                  guide_id: String(args[1]),
                  step_id: (args[2] as string | null) ?? null,
                  author_name: String(args[3]),
                  body: String(args[4]),
                  created_at: Number(args[5]),
                });
                return { success: true };
              }
              return { success: true };
            },
            async first<T>() {
              if (sql.includes('FROM guides WHERE id = ?')) {
                return (guides.get(String(args[0])) ?? null) as T | null;
              }
              return null;
            },
            async all<T>() {
              if (sql.includes('FROM guide_comments')) {
                const gId = String(args[0]);
                return { results: comments.filter((c) => c.guide_id === gId) as unknown as T[] };
              }
              return { results: [] as T[] };
            },
          };
        },
      };
    },
  } as unknown as D1Database;

  const env = {
    DB: db,
    FREE_BUCKET: makeBucket(freeObjects),
    PAID_BUCKET: makeBucket(new Map()),
    PUBLIC_WEB_BASE_URL: 'https://yarn.test',
  } as WorkerEnv;

  return { env, guides, freeObjects };
}

describe('Guide Mode sharing API', () => {
  it('runs full init -> upload -> complete -> fetch -> comment -> delete lifecycle', async () => {
    const app = createApp();
    const { env, freeObjects } = createMockGuideEnv();
    const secret = 'device-secret-123456';

    // 1. Missing secret rejected
    const unauth = await app.request(
      'https://api.yarn.test/api/v1/guides/init',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Test', stepCount: 1 }),
      },
      env
    );
    expect(unauth.status).toBe(401);

    // 2. Init guide
    const initRes = await app.request(
      'https://api.yarn.test/api/v1/guides/init',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-yarn-device-secret': secret,
        },
        body: JSON.stringify({ title: 'Ship Release', summary: 'Quick SOP', stepCount: 1 }),
      },
      env
    );
    expect(initRes.status).toBe(201);
    const initData = (await initRes.json()) as { id: string; shareUrl: string; expiresAt: number };
    expect(initData.shareUrl).toBe(`https://yarn.test/g/${initData.id}`);
    expect(initData.expiresAt).toBeGreaterThan(Date.now());

    // 3. Cannot complete before manifest.json uploaded
    const prematureComplete = await app.request(
      `https://api.yarn.test/api/v1/guides/${initData.id}/complete`,
      { method: 'POST', headers: { 'x-yarn-device-secret': secret } },
      env
    );
    expect(prematureComplete.status).toBe(400);

    // 4. Reject invalid filenames & unsupported MIME types
    const badMime = await app.request(
      `https://api.yarn.test/api/v1/guides/${initData.id}/assets/evil.html`,
      { method: 'PUT', headers: { 'x-yarn-device-secret': secret }, body: '<script>' },
      env
    );
    expect(badMime.status).toBe(415);

    const badName = await app.request(
      `https://api.yarn.test/api/v1/guides/${initData.id}/assets/..bad.png`,
      { method: 'PUT', headers: { 'x-yarn-device-secret': secret }, body: new Uint8Array([1, 2]) },
      env
    );
    expect(badName.status).toBe(400);

    // 5. Wrong device secret blocked
    const wrongOwner = await app.request(
      `https://api.yarn.test/api/v1/guides/${initData.id}/assets/step-0001.png`,
      { method: 'PUT', headers: { 'x-yarn-device-secret': 'other-secret-9999' }, body: new Uint8Array([1]) },
      env
    );
    expect(wrongOwner.status).toBe(403);

    // 6. Upload step image + manifest.json
    const imgUp = await app.request(
      `https://api.yarn.test/api/v1/guides/${initData.id}/assets/step-0001.png`,
      { method: 'PUT', headers: { 'x-yarn-device-secret': secret }, body: new Uint8Array([137, 80, 78, 71]) },
      env
    );
    expect(imgUp.status).toBe(200);

    const manifestUp = await app.request(
      `https://api.yarn.test/api/v1/guides/${initData.id}/assets/manifest.json`,
      {
        method: 'PUT',
        headers: { 'x-yarn-device-secret': secret },
        body: JSON.stringify({
          version: 1,
          id: initData.id,
          title: 'Ship Release',
          summary: 'Quick SOP',
          createdAt: Date.now(),
          updatedAt: Date.now(),
          source: 'guide-recording',
          redactionReviewCompleted: true,
          steps: [],
        }),
      },
      env
    );
    expect(manifestUp.status).toBe(200);

    // 7. Complete share
    const completeRes = await app.request(
      `https://api.yarn.test/api/v1/guides/${initData.id}/complete`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-yarn-device-secret': secret },
        body: JSON.stringify({ thumbnailName: 'step-0001.png' }),
      },
      env
    );
    expect(completeRes.status).toBe(200);

    // 8. Fetch public guide & asset
    const getRes = await app.request(`https://api.yarn.test/api/v1/guides/${initData.id}`, {}, env);
    expect(getRes.status).toBe(200);
    const meta = (await getRes.json()) as { status: string; thumbnailUrl: string; manifestUrl: string };
    expect(meta.status).toBe('active');
    expect(meta.thumbnailUrl).toContain('step-0001.png');

    const assetRes = await app.request(
      `https://api.yarn.test/api/v1/guides/${initData.id}/assets/step-0001.png`,
      {},
      env
    );
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get('x-content-type-options')).toBe('nosniff');

    // 9. Post step-anchored comment
    const commentRes = await app.request(
      `https://api.yarn.test/api/v1/guides/${initData.id}/comments`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ authorName: 'Alex', body: 'Clear walkthrough!', stepId: 'step-1' }),
      },
      env
    );
    expect(commentRes.status).toBe(201);

    // 10. Delete removes R2 objects and hides guide
    const delRes = await app.request(
      `https://api.yarn.test/api/v1/guides/${initData.id}`,
      { method: 'DELETE', headers: { 'x-yarn-device-secret': secret } },
      env
    );
    expect(delRes.status).toBe(200);
    expect(freeObjects.size).toBe(0);

    const afterDel = await app.request(`https://api.yarn.test/api/v1/guides/${initData.id}`, {}, env);
    expect(afterDel.status).toBe(404);
  });

  it('enforces expiry on free-tier guides (410 on assets and comments)', async () => {
    const app = createApp();
    const { env, guides } = createMockGuideEnv();
    const secret = 'device-secret-expired';

    const initRes = await app.request(
      'https://api.yarn.test/api/v1/guides/init',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-yarn-device-secret': secret },
        body: JSON.stringify({ title: 'Old Guide', stepCount: 0 }),
      },
      env
    );
    const { id } = (await initRes.json()) as { id: string };
    const row = guides.get(id)!;
    row.status = 'active';
    row.expires_at = Date.now() - 1000;

    const getRes = await app.request(`https://api.yarn.test/api/v1/guides/${id}`, {}, env);
    const meta = (await getRes.json()) as { status: string; manifestUrl: string | null };
    expect(meta.status).toBe('expired');
    expect(meta.manifestUrl).toBeNull();

    const assetRes = await app.request(`https://api.yarn.test/api/v1/guides/${id}/assets/manifest.json`, {}, env);
    expect(assetRes.status).toBe(410);

    const commentRes = await app.request(
      `https://api.yarn.test/api/v1/guides/${id}/comments`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ authorName: 'Alex', body: 'Too late' }),
      },
      env
    );
    expect(commentRes.status).toBe(410);
  });
});
