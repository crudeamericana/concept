import { describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { sha256Hex } from '../auth.js';
import type { GuideCommentRow, GuideRow, UserRow, WorkerEnv } from '../types.js';

interface StoredObj {
  bytes: Uint8Array;
  contentType: string;
}

function createMockGuideEnv(opts?: { listPageSize?: number }) {
  const guides = new Map<string, GuideRow>();
  const comments: GuideCommentRow[] = [];
  const freeObjects = new Map<string, StoredObj>();
  const paidObjects = new Map<string, StoredObj>();
  const users = new Map<string, UserRow>();
  const sessions = new Map<string, { user_id: string; expires_at: number }>();
  const listPageSize = opts?.listPageSize ?? 1000;

  const makeBucket = (store: Map<string, StoredObj>): R2Bucket =>
    ({
      async put(key: string, value: ArrayBuffer | Uint8Array, putOpts?: { httpMetadata?: { contentType?: string } }) {
        const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
        store.set(key, { bytes, contentType: putOpts?.httpMetadata?.contentType ?? 'application/octet-stream' });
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
      async list(listOpts?: { prefix?: string; cursor?: string }) {
        const prefix = listOpts?.prefix ?? '';
        const matched = [...store.keys()]
          .filter((k) => k.startsWith(prefix))
          .sort()
          .filter((k) => !listOpts?.cursor || k > listOpts.cursor);
        const page = matched.slice(0, listPageSize);
        const truncated = matched.length > listPageSize;
        return {
          objects: page.map((key) => ({ key, size: store.get(key)?.bytes.byteLength ?? 0 })),
          truncated,
          cursor: truncated ? page[page.length - 1] : undefined,
        };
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
                if (!g || (sql.includes("AND status = 'uploading'") && g.status !== 'uploading')) {
                  return { success: true, meta: { changes: 0 } };
                }
                g.status = 'active';
                g.thumbnail_url = (args[0] as string | null) ?? null;
                return { success: true, meta: { changes: 1 } };
              }
              if (sql.includes("UPDATE guides SET status = 'deleted'")) {
                const g = guides.get(String(args[0]));
                if (!g || (sql.includes("AND status != 'deleted'") && g.status === 'deleted')) {
                  return { success: true, meta: { changes: 0 } };
                }
                g.status = 'deleted';
                return { success: true, meta: { changes: 1 } };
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
              if (sql.includes('FROM sessions WHERE token_hash = ?')) {
                return (sessions.get(String(args[0])) ?? null) as T | null;
              }
              if (sql.includes('FROM users WHERE id = ?')) {
                return (users.get(String(args[0])) ?? null) as T | null;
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
    PAID_BUCKET: makeBucket(paidObjects),
    PUBLIC_WEB_BASE_URL: 'https://yarn.test',
  } as WorkerEnv;

  return { env, guides, freeObjects, paidObjects, users, sessions };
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

  it('requires authenticated paid user for storageTier=paid (401 anon, 402 free, 201 paid)', async () => {
    const app = createApp();
    const { env, guides, users, sessions } = createMockGuideEnv();
    const secret = 'device-secret-paid-check';

    // Anonymous paid init -> 401
    const anonRes = await app.request(
      'https://api.yarn.test/api/v1/guides/init',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-yarn-device-secret': secret },
        body: JSON.stringify({ title: 'Paid Guide', stepCount: 1, storageTier: 'paid' }),
      },
      env
    );
    expect(anonRes.status).toBe(401);

    // Free user paid init -> 402
    const freeToken = 'free-session-token';
    sessions.set(await sha256Hex(freeToken), { user_id: 'u-free', expires_at: Date.now() + 60_000 });
    users.set('u-free', {
      id: 'u-free',
      email: 'free@example.com',
      plan: 'free',
      stripe_customer_id: null,
      stripe_subscription_id: null,
      storage_used_bytes: 0,
      plan_expires_at: null,
      created_at: Date.now(),
    });
    const freeRes = await app.request(
      'https://api.yarn.test/api/v1/guides/init',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-yarn-device-secret': secret,
          authorization: `Bearer ${freeToken}`,
        },
        body: JSON.stringify({ title: 'Paid Guide', stepCount: 1, storageTier: 'paid' }),
      },
      env
    );
    expect(freeRes.status).toBe(402);

    // Paid user paid init -> 201 with owner_user_id persisted
    const paidToken = 'paid-session-token';
    sessions.set(await sha256Hex(paidToken), { user_id: 'u-paid', expires_at: Date.now() + 60_000 });
    users.set('u-paid', {
      id: 'u-paid',
      email: 'paid@example.com',
      plan: 'paid',
      stripe_customer_id: null,
      stripe_subscription_id: null,
      storage_used_bytes: 0,
      plan_expires_at: null,
      created_at: Date.now(),
    });
    const paidRes = await app.request(
      'https://api.yarn.test/api/v1/guides/init',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-yarn-device-secret': secret,
          authorization: `Bearer ${paidToken}`,
        },
        body: JSON.stringify({ title: 'Paid Guide', stepCount: 1, storageTier: 'paid' }),
      },
      env
    );
    expect(paidRes.status).toBe(201);
    const { id, expiresAt } = (await paidRes.json()) as { id: string; expiresAt: number | null };
    expect(expiresAt).toBeNull();
    expect(guides.get(id)?.owner_user_id).toBe('u-paid');
  });

  it('enforces status state machine, handles null/traversal complete body, sets X-Robots-Tag, and paginates DELETE', async () => {
    const app = createApp();
    const { env, guides, freeObjects } = createMockGuideEnv({ listPageSize: 1 });
    const secret = 'device-secret-state-machine';

    const initRes = await app.request(
      'https://api.yarn.test/api/v1/guides/init',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-yarn-device-secret': secret },
        body: JSON.stringify({ title: 'Hardened Guide', stepCount: 2 }),
      },
      env
    );
    expect(initRes.status).toBe(201);
    const { id } = (await initRes.json()) as { id: string };

    // While uploading: GET asset and POST comment -> 404
    const upAsset = await app.request(`https://api.yarn.test/api/v1/guides/${id}/assets/manifest.json`, {}, env);
    expect(upAsset.status).toBe(404);
    const upComment = await app.request(
      `https://api.yarn.test/api/v1/guides/${id}/comments`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ authorName: 'Alex', body: 'Early comment' }),
      },
      env
    );
    expect(upComment.status).toBe(404);

    // Upload multiple assets so DELETE exercises pagination (pageSize=1)
    await app.request(
      `https://api.yarn.test/api/v1/guides/${id}/assets/step-1.png`,
      { method: 'PUT', headers: { 'x-yarn-device-secret': secret }, body: new Uint8Array([1, 2, 3]) },
      env
    );
    await app.request(
      `https://api.yarn.test/api/v1/guides/${id}/assets/step-2.png`,
      { method: 'PUT', headers: { 'x-yarn-device-secret': secret }, body: new Uint8Array([4, 5, 6]) },
      env
    );
    await app.request(
      `https://api.yarn.test/api/v1/guides/${id}/assets/manifest.json`,
      {
        method: 'PUT',
        headers: { 'x-yarn-device-secret': secret },
        body: JSON.stringify({ steps: [] }),
      },
      env
    );

    // Complete with literal JSON null body -> 200 (no crash)
    const completeNullRes = await app.request(
      `https://api.yarn.test/api/v1/guides/${id}/complete`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-yarn-device-secret': secret },
        body: 'null',
      },
      env
    );
    expect(completeNullRes.status).toBe(200);
    const completeNullData = (await completeNullRes.json()) as { thumbnailUrl: string | null };
    expect(completeNullData.thumbnailUrl).toBeNull();

    // X-Robots-Tag present on GET guide & GET asset
    const getGuide = await app.request(`https://api.yarn.test/api/v1/guides/${id}`, {}, env);
    expect(getGuide.status).toBe(200);
    expect(getGuide.headers.get('x-robots-tag')).toBe('noindex, nofollow');

    const getAsset = await app.request(`https://api.yarn.test/api/v1/guides/${id}/assets/manifest.json`, {}, env);
    expect(getAsset.status).toBe(200);
    expect(getAsset.headers.get('x-robots-tag')).toBe('noindex, nofollow');

    // PUT /assets/:name & POST /complete after active -> 409
    const putAfterActive = await app.request(
      `https://api.yarn.test/api/v1/guides/${id}/assets/step-3.png`,
      { method: 'PUT', headers: { 'x-yarn-device-secret': secret }, body: new Uint8Array([7]) },
      env
    );
    expect(putAfterActive.status).toBe(409);

    const completeAfterActive = await app.request(
      `https://api.yarn.test/api/v1/guides/${id}/complete`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-yarn-device-secret': secret },
        body: JSON.stringify({ thumbnailName: '..evil.html' }),
      },
      env
    );
    expect(completeAfterActive.status).toBe(409);

    // Expired with expires_at: null -> 410 on assets/comments and 409 on PUT/complete
    const g = guides.get(id)!;
    g.status = 'expired';
    g.expires_at = null;
    expect(
      (await app.request(`https://api.yarn.test/api/v1/guides/${id}/assets/manifest.json`, {}, env)).status
    ).toBe(410);
    expect(
      (
        await app.request(
          `https://api.yarn.test/api/v1/guides/${id}/comments`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ authorName: 'Alex', body: 'Expired' }),
          },
          env
        )
      ).status
    ).toBe(410);
    expect(
      (
        await app.request(
          `https://api.yarn.test/api/v1/guides/${id}/assets/step-1.png`,
          { method: 'PUT', headers: { 'x-yarn-device-secret': secret }, body: new Uint8Array([9]) },
          env
        )
      ).status
    ).toBe(409);
    expect(
      (
        await app.request(
          `https://api.yarn.test/api/v1/guides/${id}/complete`,
          { method: 'POST', headers: { 'x-yarn-device-secret': secret } },
          env
        )
      ).status
    ).toBe(409);

    // Paginated DELETE removes all 3 objects even with listPageSize=1
    const delRes = await app.request(
      `https://api.yarn.test/api/v1/guides/${id}`,
      { method: 'DELETE', headers: { 'x-yarn-device-secret': secret } },
      env
    );
    expect(delRes.status).toBe(200);
    expect(freeObjects.size).toBe(0);
  });

  it('ignores traversal and disallowed-extension thumbnailName in POST /complete', async () => {
    const app = createApp();
    const { env, guides } = createMockGuideEnv();
    const secret = 'device-secret-thumb-check';

    const initRes = await app.request(
      'https://api.yarn.test/api/v1/guides/init',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-yarn-device-secret': secret },
        body: JSON.stringify({ title: 'Thumb Check', stepCount: 1 }),
      },
      env
    );
    const { id } = (await initRes.json()) as { id: string };
    await app.request(
      `https://api.yarn.test/api/v1/guides/${id}/assets/manifest.json`,
      {
        method: 'PUT',
        headers: { 'x-yarn-device-secret': secret },
        body: JSON.stringify({ steps: [] }),
      },
      env
    );

    const completeRes = await app.request(
      `https://api.yarn.test/api/v1/guides/${id}/complete`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-yarn-device-secret': secret },
        body: JSON.stringify({ thumbnailName: '..evil.html' }),
      },
      env
    );
    expect(completeRes.status).toBe(200);
    const data = (await completeRes.json()) as { thumbnailUrl: string | null };
    expect(data.thumbnailUrl).toBeNull();
    expect(guides.get(id)?.thumbnail_url).toBeNull();
  });

  it('skips unuploaded thumbnailName on POST /complete via bucket.head()', async () => {
    const app = createApp();
    const { env, guides } = createMockGuideEnv();
    const secret = 'device-secret-missing-thumb';

    const initRes = await app.request(
      'https://api.yarn.test/api/v1/guides/init',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-yarn-device-secret': secret },
        body: JSON.stringify({ title: 'Missing Thumb', stepCount: 1 }),
      },
      env
    );
    const { id } = (await initRes.json()) as { id: string };
    await app.request(
      `https://api.yarn.test/api/v1/guides/${id}/assets/manifest.json`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'x-yarn-device-secret': secret },
        body: JSON.stringify({ steps: [] }),
      },
      env
    );

    const completeRes = await app.request(
      `https://api.yarn.test/api/v1/guides/${id}/complete`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-yarn-device-secret': secret },
        body: JSON.stringify({ thumbnailName: 'step-9999.png' }),
      },
      env
    );
    expect(completeRes.status).toBe(200);
    const data = (await completeRes.json()) as { thumbnailUrl: string | null };
    expect(data.thumbnailUrl).toBeNull();
    expect(guides.get(id)?.thumbnail_url).toBeNull();
  });

  it('authorizes DELETE on account-owned guides by Bearer owner_user_id (mirroring isVideoOwner)', async () => {
    const app = createApp();
    const { env, paidObjects, users, sessions } = createMockGuideEnv();
    const secret = 'device-secret-paid-delete';
    const ownerToken = 'owner-paid-token';
    const otherToken = 'other-user-token';

    sessions.set(await sha256Hex(ownerToken), { user_id: 'u-owner', expires_at: Date.now() + 60_000 });
    users.set('u-owner', {
      id: 'u-owner',
      email: 'owner@example.com',
      plan: 'paid',
      stripe_customer_id: null,
      stripe_subscription_id: null,
      storage_used_bytes: 0,
      plan_expires_at: null,
      created_at: Date.now(),
    });
    sessions.set(await sha256Hex(otherToken), { user_id: 'u-other', expires_at: Date.now() + 60_000 });
    users.set('u-other', {
      id: 'u-other',
      email: 'other@example.com',
      plan: 'free',
      stripe_customer_id: null,
      stripe_subscription_id: null,
      storage_used_bytes: 0,
      plan_expires_at: null,
      created_at: Date.now(),
    });

    const initRes = await app.request(
      'https://api.yarn.test/api/v1/guides/init',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-yarn-device-secret': secret,
          authorization: `Bearer ${ownerToken}`,
        },
        body: JSON.stringify({ title: 'Paid Delete Check', stepCount: 1, storageTier: 'paid' }),
      },
      env
    );
    expect(initRes.status).toBe(201);
    const { id } = (await initRes.json()) as { id: string };

    await app.request(
      `https://api.yarn.test/api/v1/guides/${id}/assets/manifest.json`,
      {
        method: 'PUT',
        headers: { 'x-yarn-device-secret': secret },
        body: JSON.stringify({ steps: [] }),
      },
      env
    );

    // No auth headers -> 401
    expect(
      (await app.request(`https://api.yarn.test/api/v1/guides/${id}`, { method: 'DELETE' }, env)).status
    ).toBe(401);

    // Wrong Bearer user even with matching device secret -> 403
    expect(
      (
        await app.request(
          `https://api.yarn.test/api/v1/guides/${id}`,
          {
            method: 'DELETE',
            headers: {
              'x-yarn-device-secret': secret,
              authorization: `Bearer ${otherToken}`,
            },
          },
          env
        )
      ).status
    ).toBe(403);

    // Owner Bearer token WITHOUT device header -> 200 and purges PAID_BUCKET objects
    const delRes = await app.request(
      `https://api.yarn.test/api/v1/guides/${id}`,
      {
        method: 'DELETE',
        headers: { authorization: `Bearer ${ownerToken}` },
      },
      env
    );
    expect(delRes.status).toBe(200);
    expect(paidObjects.size).toBe(0);
  });

  it('enforces per-guide asset count cap on PUT while allowing overwrites of existing keys', async () => {
    const app = createApp();
    const { env } = createMockGuideEnv();
    const secret = 'device-secret-cap-check';

    const initRes = await app.request(
      'https://api.yarn.test/api/v1/guides/init',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-yarn-device-secret': secret },
        body: JSON.stringify({ title: 'Cap Check', stepCount: 1 }),
      },
      env
    );
    expect(initRes.status).toBe(201);
    const { id } = (await initRes.json()) as { id: string };

    // For stepCount=1: maxAssets = Math.min(510, Math.max(1, 25) * 2 + 10) = 60
    for (let i = 1; i <= 60; i += 1) {
      const res = await app.request(
        `https://api.yarn.test/api/v1/guides/${id}/assets/step-${i}.png`,
        {
          method: 'PUT',
          headers: { 'x-yarn-device-secret': secret },
          body: new Uint8Array([i & 0xff]),
        },
        env
      );
      expect(res.status).toBe(200);
    }

    // Overwriting an existing key still succeeds at the cap
    const overwriteRes = await app.request(
      `https://api.yarn.test/api/v1/guides/${id}/assets/step-1.png`,
      {
        method: 'PUT',
        headers: { 'x-yarn-device-secret': secret },
        body: new Uint8Array([42]),
      },
      env
    );
    expect(overwriteRes.status).toBe(200);

    // 61st distinct key is rejected with 413
    const excessRes = await app.request(
      `https://api.yarn.test/api/v1/guides/${id}/assets/step-61.png`,
      {
        method: 'PUT',
        headers: { 'x-yarn-device-secret': secret },
        body: new Uint8Array([99]),
      },
      env
    );
    expect(excessRes.status).toBe(413);
  });

  it('enforces ownership parity across PUT, /complete, and DELETE on account-owned paid and signed-in free guides', async () => {
    const app = createApp();
    const { env, users, sessions } = createMockGuideEnv();
    const ownerSecret = 'device-secret-owner-parity';
    const unrelatedSecret = 'device-secret-unrelated-99';
    const ownerToken = 'owner-parity-token';
    const expiredToken = 'expired-parity-token';
    const otherToken = 'other-parity-token';

    sessions.set(await sha256Hex(ownerToken), { user_id: 'u-owner', expires_at: Date.now() + 60_000 });
    sessions.set(await sha256Hex(expiredToken), { user_id: 'u-owner', expires_at: Date.now() - 1_000 });
    users.set('u-owner', {
      id: 'u-owner',
      email: 'owner@example.com',
      plan: 'paid',
      stripe_customer_id: null,
      stripe_subscription_id: null,
      storage_used_bytes: 0,
      plan_expires_at: null,
      created_at: Date.now(),
    });
    sessions.set(await sha256Hex(otherToken), { user_id: 'u-other', expires_at: Date.now() + 60_000 });
    users.set('u-other', {
      id: 'u-other',
      email: 'other@example.com',
      plan: 'free',
      stripe_customer_id: null,
      stripe_subscription_id: null,
      storage_used_bytes: 0,
      plan_expires_at: null,
      created_at: Date.now(),
    });

    // Test both 'paid' and signed-in 'free' account-owned guides
    for (const tier of ['paid', 'free'] as const) {
      const initRes = await app.request(
        'https://api.yarn.test/api/v1/guides/init',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-yarn-device-secret': ownerSecret,
            authorization: `Bearer ${ownerToken}`,
          },
          body: JSON.stringify({ title: `Parity ${tier}`, stepCount: 1, storageTier: tier }),
        },
        env
      );
      expect(initRes.status).toBe(201);
      const { id } = (await initRes.json()) as { id: string };

      // PUT: missing Bearer + matching device secret -> 401 sign-in prompt
      const putNoBearer = await app.request(
        `https://api.yarn.test/api/v1/guides/${id}/assets/manifest.json`,
        {
          method: 'PUT',
          headers: { 'x-yarn-device-secret': ownerSecret },
          body: JSON.stringify({ steps: [] }),
        },
        env
      );
      expect(putNoBearer.status).toBe(401);
      expect(((await putNoBearer.json()) as { error: string }).error).toMatch(/sign in/i);

      // PUT: expired Bearer + matching device secret -> 401 sign-in prompt
      const putExpired = await app.request(
        `https://api.yarn.test/api/v1/guides/${id}/assets/manifest.json`,
        {
          method: 'PUT',
          headers: {
            'x-yarn-device-secret': ownerSecret,
            authorization: `Bearer ${expiredToken}`,
          },
          body: JSON.stringify({ steps: [] }),
        },
        env
      );
      expect(putExpired.status).toBe(401);
      expect(((await putExpired.json()) as { error: string }).error).toMatch(/sign in/i);

      // PUT: wrong Bearer + matching device secret -> 403
      const putWrongUser = await app.request(
        `https://api.yarn.test/api/v1/guides/${id}/assets/manifest.json`,
        {
          method: 'PUT',
          headers: {
            'x-yarn-device-secret': ownerSecret,
            authorization: `Bearer ${otherToken}`,
          },
          body: JSON.stringify({ steps: [] }),
        },
        env
      );
      expect(putWrongUser.status).toBe(403);

      // PUT: unrelated device secret (no Bearer) -> 403
      const putUnrelated = await app.request(
        `https://api.yarn.test/api/v1/guides/${id}/assets/manifest.json`,
        {
          method: 'PUT',
          headers: { 'x-yarn-device-secret': unrelatedSecret },
          body: JSON.stringify({ steps: [] }),
        },
        env
      );
      expect(putUnrelated.status).toBe(403);

      // PUT: owner Bearer (without device secret) -> 200
      const putOwner = await app.request(
        `https://api.yarn.test/api/v1/guides/${id}/assets/manifest.json`,
        {
          method: 'PUT',
          headers: { authorization: `Bearer ${ownerToken}` },
          body: JSON.stringify({ steps: [] }),
        },
        env
      );
      expect(putOwner.status).toBe(200);

      // POST /complete: missing/expired Bearer + matching device secret -> 401
      const completeNoBearer = await app.request(
        `https://api.yarn.test/api/v1/guides/${id}/complete`,
        {
          method: 'POST',
          headers: { 'x-yarn-device-secret': ownerSecret },
        },
        env
      );
      expect(completeNoBearer.status).toBe(401);
      expect(((await completeNoBearer.json()) as { error: string }).error).toMatch(/sign in/i);

      const completeExpired = await app.request(
        `https://api.yarn.test/api/v1/guides/${id}/complete`,
        {
          method: 'POST',
          headers: {
            'x-yarn-device-secret': ownerSecret,
            authorization: `Bearer ${expiredToken}`,
          },
        },
        env
      );
      expect(completeExpired.status).toBe(401);
      expect(((await completeExpired.json()) as { error: string }).error).toMatch(/sign in/i);

      // POST /complete: wrong Bearer + matching device secret -> 403
      const completeWrongUser = await app.request(
        `https://api.yarn.test/api/v1/guides/${id}/complete`,
        {
          method: 'POST',
          headers: {
            'x-yarn-device-secret': ownerSecret,
            authorization: `Bearer ${otherToken}`,
          },
        },
        env
      );
      expect(completeWrongUser.status).toBe(403);

      // POST /complete: unrelated device secret (no Bearer) -> 403
      const completeUnrelated = await app.request(
        `https://api.yarn.test/api/v1/guides/${id}/complete`,
        {
          method: 'POST',
          headers: { 'x-yarn-device-secret': unrelatedSecret },
        },
        env
      );
      expect(completeUnrelated.status).toBe(403);

      // POST /complete: owner Bearer (without device secret) -> 200
      const completeOwner = await app.request(
        `https://api.yarn.test/api/v1/guides/${id}/complete`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${ownerToken}` },
        },
        env
      );
      expect(completeOwner.status).toBe(200);

      // DELETE: missing Bearer + matching device secret -> 401 sign-in prompt
      const delNoBearer = await app.request(
        `https://api.yarn.test/api/v1/guides/${id}`,
        {
          method: 'DELETE',
          headers: { 'x-yarn-device-secret': ownerSecret },
        },
        env
      );
      expect(delNoBearer.status).toBe(401);
      expect(((await delNoBearer.json()) as { error: string }).error).toMatch(/sign in/i);

      // DELETE: expired Bearer + matching device secret -> 401 sign-in prompt
      const delExpired = await app.request(
        `https://api.yarn.test/api/v1/guides/${id}`,
        {
          method: 'DELETE',
          headers: {
            'x-yarn-device-secret': ownerSecret,
            authorization: `Bearer ${expiredToken}`,
          },
        },
        env
      );
      expect(delExpired.status).toBe(401);
      expect(((await delExpired.json()) as { error: string }).error).toMatch(/sign in/i);

      // DELETE: unrelated device secret (no Bearer) -> 403
      const delUnrelated = await app.request(
        `https://api.yarn.test/api/v1/guides/${id}`,
        {
          method: 'DELETE',
          headers: { 'x-yarn-device-secret': unrelatedSecret },
        },
        env
      );
      expect(delUnrelated.status).toBe(403);

      // DELETE: wrong Bearer user + matching device secret -> 403
      const delWrongUser = await app.request(
        `https://api.yarn.test/api/v1/guides/${id}`,
        {
          method: 'DELETE',
          headers: {
            'x-yarn-device-secret': ownerSecret,
            authorization: `Bearer ${otherToken}`,
          },
        },
        env
      );
      expect(delWrongUser.status).toBe(403);

      // DELETE: owner Bearer -> 200
      const delOwner = await app.request(
        `https://api.yarn.test/api/v1/guides/${id}`,
        {
          method: 'DELETE',
          headers: { authorization: `Bearer ${ownerToken}` },
        },
        env
      );
      expect(delOwner.status).toBe(200);
    }
  });

  it('rejects manifest.json as thumbnailName and falls back PUBLIC_WEB_BASE_URL="///" to apiOrigin', async () => {
    const app = createApp();
    const { env, guides } = createMockGuideEnv();
    env.PUBLIC_WEB_BASE_URL = '///';
    const secret = 'device-secret-thumb-json';

    const initRes = await app.request(
      'https://api.yarn.test/api/v1/guides/init',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-yarn-device-secret': secret },
        body: JSON.stringify({ title: 'URL and Thumb Check', stepCount: 1 }),
      },
      env
    );
    expect(initRes.status).toBe(201);
    const initData = (await initRes.json()) as { id: string; shareUrl: string };
    expect(initData.shareUrl).toBe(`https://api.yarn.test/g/${initData.id}`);

    const manifestUp = await app.request(
      `https://api.yarn.test/api/v1/guides/${initData.id}/assets/manifest.json`,
      {
        method: 'PUT',
        headers: { 'x-yarn-device-secret': secret },
        body: JSON.stringify({ steps: [] }),
      },
      env
    );
    expect(manifestUp.status).toBe(200);

    const completeRes = await app.request(
      `https://api.yarn.test/api/v1/guides/${initData.id}/complete`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-yarn-device-secret': secret },
        body: JSON.stringify({ thumbnailName: 'manifest.json' }),
      },
      env
    );
    expect(completeRes.status).toBe(200);
    const completeData = (await completeRes.json()) as {
      shareUrl: string;
      thumbnailUrl: string | null;
    };
    expect(completeData.shareUrl).toBe(`https://api.yarn.test/g/${initData.id}`);
    expect(completeData.thumbnailUrl).toBeNull();
    expect(guides.get(initData.id)?.thumbnail_url).toBeNull();
  });

  it('unifies 401 error messages, validates manifest.json, supports HEAD on assets, and omits comments/thumbnailUrl on non-active guides', async () => {
    const app = createApp();
    const { env, guides } = createMockGuideEnv();
    const secret = 'device-secret-polish-guides';

    // Unified 401 message across PUT, complete, DELETE
    const put401 = await app.request(
      'https://api.yarn.test/api/v1/guides/abc12345/assets/manifest.json',
      { method: 'PUT', body: '{}' },
      env
    );
    expect(put401.status).toBe(401);
    expect((await put401.json()) as { error: string }).toEqual({
      error: 'Missing X-Yarn-Device-Secret or Authorization header.',
    });

    const complete401 = await app.request(
      'https://api.yarn.test/api/v1/guides/abc12345/complete',
      { method: 'POST' },
      env
    );
    expect(complete401.status).toBe(401);
    expect((await complete401.json()) as { error: string }).toEqual({
      error: 'Missing X-Yarn-Device-Secret or Authorization header.',
    });

    const delete401 = await app.request(
      'https://api.yarn.test/api/v1/guides/abc12345',
      { method: 'DELETE' },
      env
    );
    expect(delete401.status).toBe(401);
    expect((await delete401.json()) as { error: string }).toEqual({
      error: 'Missing X-Yarn-Device-Secret or Authorization header.',
    });

    // Init guide and verify corrupt/non-object manifest.json is rejected with 400
    const initRes = await app.request(
      'https://api.yarn.test/api/v1/guides/init',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-yarn-device-secret': secret },
        body: JSON.stringify({ title: 'Manifest Validation', stepCount: 1 }),
      },
      env
    );
    expect(initRes.status).toBe(201);
    const { id } = (await initRes.json()) as { id: string };

    const badJsonManifest = await app.request(
      `https://api.yarn.test/api/v1/guides/${id}/assets/manifest.json`,
      { method: 'PUT', headers: { 'x-yarn-device-secret': secret }, body: '{not-json' },
      env
    );
    expect(badJsonManifest.status).toBe(400);

    const arrayManifest = await app.request(
      `https://api.yarn.test/api/v1/guides/${id}/assets/manifest.json`,
      { method: 'PUT', headers: { 'x-yarn-device-secret': secret }, body: '[]' },
      env
    );
    expect(arrayManifest.status).toBe(400);

    const badUtf8Manifest = await app.request(
      `https://api.yarn.test/api/v1/guides/${id}/assets/manifest.json`,
      {
        method: 'PUT',
        headers: { 'x-yarn-device-secret': secret },
        body: new Uint8Array([0xff, 0xfe]),
      },
      env
    );
    expect(badUtf8Manifest.status).toBe(400);

    // Upload valid image + manifest and complete
    expect(
      (
        await app.request(
          `https://api.yarn.test/api/v1/guides/${id}/assets/step-0001.png`,
          {
            method: 'PUT',
            headers: { 'x-yarn-device-secret': secret },
            body: new Uint8Array([137, 80, 78, 71]),
          },
          env
        )
      ).status
    ).toBe(200);

    expect(
      (
        await app.request(
          `https://api.yarn.test/api/v1/guides/${id}/assets/manifest.json`,
          {
            method: 'PUT',
            headers: { 'x-yarn-device-secret': secret },
            body: JSON.stringify({ version: 1, id, steps: [] }),
          },
          env
        )
      ).status
    ).toBe(200);

    expect(
      (
        await app.request(
          `https://api.yarn.test/api/v1/guides/${id}/complete`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-yarn-device-secret': secret },
            body: JSON.stringify({ thumbnailName: 'step-0001.png' }),
          },
          env
        )
      ).status
    ).toBe(200);

    // HEAD on existing asset returns 200 with metadata headers and empty body
    const headOk = await app.request(
      `https://api.yarn.test/api/v1/guides/${id}/assets/step-0001.png`,
      { method: 'HEAD' },
      env
    );
    expect(headOk.status).toBe(200);
    expect(headOk.headers.get('content-type')).toBe('image/png');
    expect(headOk.headers.get('content-length')).toBe('4');
    expect(headOk.headers.get('x-content-type-options')).toBe('nosniff');
    expect(headOk.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(await headOk.text()).toBe('');

    // HEAD on missing asset returns 404
    const headMissing = await app.request(
      `https://api.yarn.test/api/v1/guides/${id}/assets/missing.png`,
      { method: 'HEAD' },
      env
    );
    expect(headMissing.status).toBe(404);

    // Add comment, then expire guide -> GET omits thumbnailUrl/comments and HEAD returns 410
    expect(
      (
        await app.request(
          `https://api.yarn.test/api/v1/guides/${id}/comments`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ authorName: 'Sam', body: 'Nice guide!' }),
          },
          env
        )
      ).status
    ).toBe(201);

    guides.get(id)!.status = 'expired';
    const expiredGet = await app.request(`https://api.yarn.test/api/v1/guides/${id}`, {}, env);
    expect(expiredGet.status).toBe(200);
    const expiredMeta = (await expiredGet.json()) as {
      status: string;
      thumbnailUrl: string | null;
      manifestUrl: string | null;
      comments: unknown[];
    };
    expect(expiredMeta.status).toBe('expired');
    expect(expiredMeta.thumbnailUrl).toBeNull();
    expect(expiredMeta.manifestUrl).toBeNull();
    expect(expiredMeta.comments).toEqual([]);

    const headExpired = await app.request(
      `https://api.yarn.test/api/v1/guides/${id}/assets/step-0001.png`,
      { method: 'HEAD' },
      env
    );
    expect(headExpired.status).toBe(410);

    // Double complete -> 409, double delete -> 404
    guides.get(id)!.status = 'active';
    const doubleComplete = await app.request(
      `https://api.yarn.test/api/v1/guides/${id}/complete`,
      { method: 'POST', headers: { 'x-yarn-device-secret': secret } },
      env
    );
    expect(doubleComplete.status).toBe(409);

    const del1 = await app.request(
      `https://api.yarn.test/api/v1/guides/${id}`,
      { method: 'DELETE', headers: { 'x-yarn-device-secret': secret } },
      env
    );
    expect(del1.status).toBe(200);

    const del2 = await app.request(
      `https://api.yarn.test/api/v1/guides/${id}`,
      { method: 'DELETE', headers: { 'x-yarn-device-secret': secret } },
      env
    );
    expect(del2.status).toBe(404);
  });
});
