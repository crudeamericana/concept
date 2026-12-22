import { describe, expect, it } from 'vitest';
import type { InitVideoResponse, UserAccountInfo } from '@yarn/shared';
import { createApp } from '../app.js';
import { createStripeSignatureHeader, verifyStripeWebhookSignature } from '../stripe.js';
import type { UserRow, VideoRow, WorkerEnv } from '../types.js';

function createBillingTestEnv() {
  const users = new Map<string, UserRow>();
  const magicLinks = new Map<
    string,
    { token_hash: string; email: string; expires_at: number; used_at: number | null; created_at: number }
  >();
  const sessions = new Map<string, { token_hash: string; user_id: string; expires_at: number }>();
  const videos = new Map<string, VideoRow>();
  const paidObjects = new Map<string, Uint8Array>();

  const makeBucket = (store: Map<string, Uint8Array>): R2Bucket =>
    ({
      async put(key: string, body: ArrayBuffer | Uint8Array) {
        const bytes = body instanceof Uint8Array ? body : new Uint8Array(body);
        store.set(key, bytes);
        return { key, size: bytes.byteLength };
      },
      async head(key: string) {
        const found = store.get(key);
        return found ? { key, size: found.byteLength } : null;
      },
      async delete(key: string) {
        store.delete(key);
      },
    }) as unknown as R2Bucket;

  const db = {
    prepare(sql: string) {
      let args: unknown[] = [];
      const stmt = {
        bind(...values: unknown[]) {
          args = values;
          return stmt;
        },
        async first<T = unknown>(): Promise<T | null> {
          if (sql.includes('FROM magic_links WHERE token_hash = ?')) {
            return (magicLinks.get(String(args[0])) as T | undefined) ?? null;
          }
          if (sql.includes('FROM sessions WHERE token_hash = ?')) {
            return (sessions.get(String(args[0])) as T | undefined) ?? null;
          }
          if (sql.includes('FROM users WHERE email = ?')) {
            const email = String(args[0]);
            return ([...users.values()].find((u) => u.email === email) as T | undefined) ?? null;
          }
          if (sql.includes('FROM users WHERE id = ?')) {
            return (users.get(String(args[0])) as T | undefined) ?? null;
          }
          if (sql.includes('FROM videos WHERE id = ?')) {
            return (videos.get(String(args[0])) as T | undefined) ?? null;
          }
          return null;
        },
        async all<T = unknown>(): Promise<{ results: T[] }> {
          return { results: [] };
        },
        async run() {
          if (sql.startsWith('INSERT INTO magic_links')) {
            magicLinks.set(String(args[0]), {
              token_hash: String(args[0]),
              email: String(args[1]),
              expires_at: Number(args[2]),
              used_at: null,
              created_at: Number(args[3]),
            });
          } else if (sql.startsWith('UPDATE magic_links SET used_at')) {
            const ml = magicLinks.get(String(args[1]));
            if (!ml || ml.used_at !== null || ml.expires_at <= Number(args[2])) {
              return { success: true, meta: { changes: 0 } };
            }
            ml.used_at = Number(args[0]);
          } else if (sql.startsWith('INSERT INTO users') || sql.startsWith('INSERT OR IGNORE INTO users')) {
            const email = String(args[1]);
            const exists = [...users.values()].some((u) => u.email === email);
            if (!exists) {
              const row: UserRow = {
                id: String(args[0]),
                email,
                plan: 'free',
                stripe_customer_id: null,
                stripe_subscription_id: null,
                storage_used_bytes: 0,
                plan_expires_at: null,
                created_at: Number(args[2]),
              };
              users.set(row.id, row);
            }
          } else if (sql.startsWith('INSERT INTO sessions')) {
            sessions.set(String(args[0]), {
              token_hash: String(args[0]),
              user_id: String(args[1]),
              expires_at: Number(args[2]),
            });
          } else if (sql.startsWith('DELETE FROM sessions')) {
            sessions.delete(String(args[0]));
          } else if (sql.includes("SET plan = 'paid', stripe_customer_id")) {
            const u = users.get(String(args[2]));
            if (u) {
              u.plan = 'paid';
              u.stripe_customer_id = (args[0] as string | null) ?? null;
              u.stripe_subscription_id = (args[1] as string | null) ?? null;
              u.plan_expires_at = null;
            }
          } else if (sql.includes("SET plan = 'grace'")) {
            const graceEnd = Number(args[0]);
            const arg1 = args[1] as string | null;
            const arg2 = args[2] as string | null;
            for (const u of users.values()) {
              const matched =
                (arg1 && (u.stripe_subscription_id === arg1 || u.stripe_customer_id === arg1)) ||
                (arg2 && (u.stripe_subscription_id === arg2 || (!u.stripe_subscription_id && u.stripe_customer_id === arg2)));
              if (matched) {
                u.plan = 'grace';
                u.plan_expires_at = u.plan_expires_at ?? graceEnd;
              }
            }
          } else if (sql.includes('storage_used_bytes = storage_used_bytes + ?')) {
            const u = users.get(String(args[1]));
            if (u) u.storage_used_bytes += Number(args[0]);
          } else if (sql.includes('storage_used_bytes = MAX(0, storage_used_bytes - ?)')) {
            const u = users.get(String(args[1]));
            if (u) u.storage_used_bytes = Math.max(0, u.storage_used_bytes - Number(args[0]));
          } else if (sql.startsWith('INSERT INTO videos')) {
            const row: VideoRow = {
              id: String(args[0]),
              owner_user_id: (args[1] as string | null) ?? null,
              owner_device_hash: String(args[2]),
              title: String(args[3]),
              duration_ms: Number(args[4]),
              width: Number(args[5]),
              height: Number(args[6]),
              size_bytes: Number(args[7]),
              storage_tier: sql.includes("'byo'") ? 'byo' : (args[8] as 'free' | 'paid'),
              media_url: String(sql.includes("'byo'") ? args[8] : args[9]),
              thumbnail_url: (sql.includes("'byo'") ? args[9] : args[10]) as string | null,
              r2_object_key: sql.includes("'byo'") ? null : (args[11] as string | null),
              transcript_url: (sql.includes("'byo'") ? args[10] : args[12]) as string | null,
              status: sql.includes("'byo'") ? 'active' : 'uploading',
              expires_at: sql.includes("'byo'") ? null : ((args[13] as number | null) ?? null),
              created_at: Number(sql.includes("'byo'") ? args[11] : args[14]),
            };
            videos.set(row.id, row);
          } else if (sql.includes("storage_tier = 'byo'")) {
            const v = videos.get(String(args[8]));
            if (v && v.storage_tier === String(args[9])) {
              v.title = String(args[0]);
              v.duration_ms = Number(args[1]);
              v.width = Number(args[2]);
              v.height = Number(args[3]);
              v.size_bytes = Number(args[4]);
              v.storage_tier = 'byo';
              v.media_url = String(args[5]);
              v.thumbnail_url = (args[6] as string | null) ?? null;
              v.r2_object_key = null;
              v.transcript_url = (args[7] as string | null) ?? null;
              v.status = 'active';
              v.expires_at = null;
            } else {
              return { success: true, meta: { changes: 0 } };
            }
          } else if (sql.includes("SET status = 'active'")) {
            const v = videos.get(String(args[3]));
            if (!v || v.status !== 'uploading') return { success: true, meta: { changes: 0 } };
            v.status = 'active';
            v.size_bytes = Number(args[0]);
            v.thumbnail_url = (args[1] as string | null) ?? null;
            v.transcript_url = (args[2] as string | null) ?? null;
          }
          return { success: true, meta: { changes: 1 } };
        },
      };
      return stmt;
    },
  } as unknown as D1Database;

  const env: WorkerEnv = {
    DB: db,
    FREE_BUCKET: makeBucket(new Map()),
    PAID_BUCKET: makeBucket(paidObjects),
    ALLOW_DEV_MAGIC_LINK: 'true',
    STRIPE_WEBHOOK_SECRET: 'whsec_test_secret_123',
    PUBLIC_WEB_BASE_URL: 'https://v.yarn.test',
    PAID_MEDIA_BASE_URL: 'https://paid-media.yarn.test',
    UPLOAD_SIGNING_SECRET: 'test-upload-secret',
  };

  return { env, paidObjects, videos, users };
}

const DEVICE_HASH = 'c'.repeat(64);

describe('Stripe webhook signature verification', () => {
  it('accepts valid signatures and rejects tampered payloads or stale timestamps', async () => {
    const body = JSON.stringify({ type: 'checkout.session.completed' });
    const nowSec = 1_750_000_000;
    const header = await createStripeSignatureHeader(body, 'whsec_abc', nowSec);

    expect(await verifyStripeWebhookSignature(body, header, 'whsec_abc', nowSec + 10)).toBe(true);
    expect(await verifyStripeWebhookSignature(`${body} `, header, 'whsec_abc', nowSec + 10)).toBe(false);
    expect(await verifyStripeWebhookSignature(body, header, 'whsec_abc', nowSec + 400)).toBe(false);
  });
});

describe('Phase 5: Magic-link auth, Paid 2K hosting, 30-day grace, and Paid -> BYO migration', () => {
  it('runs end-to-end sign-in -> Stripe upgrade -> Paid 2K upload -> cancellation grace -> link-preserving BYO migration', async () => {
    const app = createApp();
    const { env, paidObjects } = createBillingTestEnv();

    // 1. Magic-link sign-in
    const reqRes = await app.request(
      'http://api.test/api/v1/auth/magic-link',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'creator@example.com' }),
      },
      env
    );
    expect(reqRes.status).toBe(200);
    const { devToken } = (await reqRes.json()) as { devToken: string };
    expect(devToken).toBeTruthy();

    const verRes = await app.request(
      'http://api.test/api/v1/auth/verify',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: devToken }),
      },
      env
    );
    expect(verRes.status).toBe(200);
    const { sessionToken, user } = (await verRes.json()) as {
      sessionToken: string;
      user: UserAccountInfo;
    };
    expect(user.plan).toBe('free');

    // Paid upload rejected before subscription (402)
    const unpaidInit = await app.request(
      'http://api.test/api/v1/videos/init',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-device-hash': DEVICE_HASH,
          authorization: `Bearer ${sessionToken}`,
        },
        body: JSON.stringify({
          title: '2K Demo',
          durationMs: 30_000,
          width: 2560,
          height: 1440,
          sizeBytes: 4096,
          storageTier: 'paid',
        }),
      },
      env
    );
    expect(unpaidInit.status).toBe(402);

    // 2. Stripe checkout.session.completed webhook unlocks Paid Hosting ($10/mo)
    const webhookBody = JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          client_reference_id: user.id,
          customer: 'cus_123',
          subscription: 'sub_123',
        },
      },
    });
    const sig = await createStripeSignatureHeader(webhookBody, env.STRIPE_WEBHOOK_SECRET!);
    const whRes = await app.request(
      'http://api.test/api/v1/webhooks/stripe',
      {
        method: 'POST',
        headers: { 'stripe-signature': sig, 'content-type': 'application/json' },
        body: webhookBody,
      },
      env
    );
    expect(whRes.status).toBe(200);

    // 3. Upload 2K (1440p) permanent video on Paid tier
    const paidInitRes = await app.request(
      'http://api.test/api/v1/videos/init',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-device-hash': DEVICE_HASH,
          authorization: `Bearer ${sessionToken}`,
        },
        body: JSON.stringify({
          title: '2K Architecture Tour',
          durationMs: 30_000,
          width: 2560,
          height: 1440,
          sizeBytes: 4096,
          storageTier: 'paid',
        }),
      },
      env
    );
    expect(paidInitRes.status).toBe(201);
    const paidInit = (await paidInitRes.json()) as InitVideoResponse;
    expect(paidInit.expiresAt).toBeNull();

    await app.request(
      paidInit.uploadTargets.video.url,
      {
        method: 'PUT',
        headers: paidInit.uploadTargets.video.headers,
        body: new Uint8Array(4096).fill(1),
      },
      env
    );
    expect(paidObjects.has(paidInit.objectKey)).toBe(true);

    const completeRes = await app.request(
      `http://api.test/api/v1/videos/${paidInit.id}/complete`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-device-hash': DEVICE_HASH,
          authorization: `Bearer ${sessionToken}`,
        },
        body: JSON.stringify({ hasThumbnail: false, hasTranscript: false }),
      },
      env
    );
    expect(completeRes.status).toBe(200);

    // Verify storage_used_bytes tracked on /auth/me
    const me1 = (await (
      await app.request('http://api.test/api/v1/auth/me', {
        headers: { authorization: `Bearer ${sessionToken}` },
      }, env)
    ).json()) as UserAccountInfo;
    expect(me1.plan).toBe('paid');
    expect(me1.storageUsedBytes).toBe(4096);

    // 4. Subscription canceled -> enters 30-day grace period
    const cancelBody = JSON.stringify({
      type: 'customer.subscription.deleted',
      data: { object: { id: 'sub_123', customer: 'cus_123' } },
    });
    const cancelSig = await createStripeSignatureHeader(cancelBody, env.STRIPE_WEBHOOK_SECRET!);
    await app.request(
      'http://api.test/api/v1/webhooks/stripe',
      {
        method: 'POST',
        headers: { 'stripe-signature': cancelSig, 'content-type': 'application/json' },
        body: cancelBody,
      },
      env
    );

    const meGrace = (await (
      await app.request('http://api.test/api/v1/auth/me', {
        headers: { authorization: `Bearer ${sessionToken}` },
      }, env)
    ).json()) as UserAccountInfo;
    expect(meGrace.plan).toBe('grace');
    expect(meGrace.planExpiresAt).not.toBeNull();

    // 5. Link-preserving migration Paid -> BYO purges old paid R2 object & reclaims quota
    const migrateRes = await app.request(
      'http://api.test/api/v1/videos/register-byo',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-device-hash': DEVICE_HASH,
          authorization: `Bearer ${sessionToken}`,
        },
        body: JSON.stringify({
          title: '2K Architecture Tour',
          durationMs: 30_000,
          width: 2560,
          height: 1440,
          sizeBytes: 4096,
          mediaUrl: 'https://videos.mybrand.com/yarn/tour.mp4',
          existingVideoId: paidInit.id,
        }),
      },
      env
    );
    expect(migrateRes.status).toBe(200);
    expect(paidObjects.has(paidInit.objectKey)).toBe(false);

    const meAfterMigrate = (await (
      await app.request('http://api.test/api/v1/auth/me', {
        headers: { authorization: `Bearer ${sessionToken}` },
      }, env)
    ).json()) as UserAccountInfo;
    expect(meAfterMigrate.storageUsedBytes).toBe(0);
  });

  it('refuses magic-link without leaking devToken when email delivery is unconfigured, and revokes sessions on logout', async () => {
    const app = createApp();
    const { env } = createBillingTestEnv();

    // Remove ALLOW_DEV_MAGIC_LINK and RESEND_API_KEY -> fail closed with 503 and no devToken
    const prodLikeEnv: WorkerEnv = {
      ...env,
      ALLOW_DEV_MAGIC_LINK: undefined,
      RESEND_API_KEY: undefined,
    };
    const closedRes = await app.request(
      'http://api.test/api/v1/auth/magic-link',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'nobody@example.com' }),
      },
      prodLikeEnv
    );
    expect(closedRes.status).toBe(503);
    const closedBody = (await closedRes.json()) as Record<string, unknown>;
    expect(closedBody.devToken).toBeUndefined();

    // Sign in under dev mode, then revoke via /api/v1/auth/logout
    const reqRes = await app.request(
      'http://api.test/api/v1/auth/magic-link',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'logout@example.com' }),
      },
      env
    );
    const { devToken } = (await reqRes.json()) as { devToken: string };
    const verRes = await app.request(
      'http://api.test/api/v1/auth/verify',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: devToken }),
      },
      env
    );
    const { sessionToken } = (await verRes.json()) as { sessionToken: string };

    const logoutRes = await app.request(
      'http://api.test/api/v1/auth/logout',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${sessionToken}` },
      },
      env
    );
    expect(logoutRes.status).toBe(200);

    // Revoked token must now return 401 on /api/v1/auth/me
    const meAfterLogout = await app.request(
      'http://api.test/api/v1/auth/me',
      { headers: { authorization: `Bearer ${sessionToken}` } },
      env
    );
    expect(meAfterLogout.status).toBe(401);
  });
});

