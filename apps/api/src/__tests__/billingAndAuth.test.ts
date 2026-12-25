import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InitVideoResponse, UserAccountInfo } from '@yarn/shared';
import { createApp } from '../app.js';
import {
  createStripeCheckoutSession,
  createStripePortalSession,
  createStripeSignatureHeader,
  verifyStripeWebhookSignature,
} from '../stripe.js';
import type { UserRow, VideoRow, WorkerEnv } from '../types.js';

function createBillingTestEnv() {
  const users = new Map<string, UserRow>();
  const stripeEvents = new Map<string, { id: string; type: string; processed_at: number }>();
  const magicLinks = new Map<
    string,
    { token_hash: string; email: string; expires_at: number; used_at: number | null; created_at: number }
  >();
  const sessions = new Map<string, { token_hash: string; user_id: string; expires_at: number }>();
  const videos = new Map<string, VideoRow>();
  const paidObjects = new Map<string, Uint8Array>();
  let failNextUserUpdate = false;
  let failNextEventDelete = false;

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
          if (sql.includes('FROM stripe_events WHERE id = ?')) {
            return (stripeEvents.get(String(args[0])) as T | undefined) ?? null;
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
          } else if (sql.startsWith('DELETE FROM magic_links WHERE token_hash = ?')) {
            const deleted = magicLinks.delete(String(args[0]));
            return { success: true, meta: { changes: deleted ? 1 : 0 } };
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
          } else if (sql.startsWith('INSERT OR IGNORE INTO stripe_events')) {
            const id = String(args[0]);
            if (stripeEvents.has(id)) {
              return { success: true, meta: { changes: 0 } };
            }
            stripeEvents.set(id, {
              id,
              type: String(args[1]),
              processed_at: Number(args[2]),
            });
            return { success: true, meta: { changes: 1 } };
          } else if (sql.startsWith('DELETE FROM stripe_events WHERE id = ?')) {
            if (failNextEventDelete) {
              failNextEventDelete = false;
              throw new Error('Simulated rollback delete failure');
            }
            const deleted = stripeEvents.delete(String(args[0]));
            return { success: true, meta: { changes: deleted ? 1 : 0 } };
          } else if (sql.startsWith('UPDATE users') && failNextUserUpdate) {
            failNextUserUpdate = false;
            throw new Error('Simulated transient D1 error');
          } else if (
            sql.includes("SET plan = 'paid'") &&
            sql.includes('WHERE id = ? AND (stripe_subscription_id IS NULL OR stripe_subscription_id = ?)')
          ) {
            // Out-of-order customer.subscription.updated metadata.user_id fallback
            const customerId = (args[0] as string | null) ?? null;
            const subId = (args[1] as string | null) ?? null;
            const userId = String(args[2]);
            const matchSubId = (args[3] as string | null) ?? null;
            const u = users.get(userId);
            if (u && (u.stripe_subscription_id === null || (matchSubId !== null && u.stripe_subscription_id === matchSubId))) {
              u.plan = 'paid';
              u.stripe_customer_id = customerId ?? u.stripe_customer_id;
              u.stripe_subscription_id = subId ?? u.stripe_subscription_id;
              u.plan_expires_at = null;
              return { success: true, meta: { changes: 1 } };
            }
            return { success: true, meta: { changes: 0 } };
          } else if (
            sql.includes("SET plan = 'paid'") &&
            sql.includes("AND (plan != 'paid' OR stripe_subscription_id IS NULL OR stripe_subscription_id = ?)") &&
            sql.includes("AND NOT (plan = 'grace' AND stripe_subscription_id IS ?)")
          ) {
            // checkout.session.completed with subId and out-of-order guards
            const customerId = (args[0] as string | null) ?? null;
            const subId = (args[1] as string | null) ?? null;
            const userId = String(args[2]);
            const activeMatchSubId = (args[3] as string | null) ?? null;
            const graceMatchSubId = (args[4] as string | null) ?? null;
            const u = users.get(userId);
            const allowPaid =
              u &&
              (u.plan !== 'paid' ||
                u.stripe_subscription_id === null ||
                (activeMatchSubId !== null && u.stripe_subscription_id === activeMatchSubId));
            const blockGrace =
              u && u.plan === 'grace' && Object.is(u.stripe_subscription_id, graceMatchSubId);
            if (u && allowPaid && !blockGrace) {
              u.plan = 'paid';
              u.stripe_customer_id = customerId ?? u.stripe_customer_id;
              u.stripe_subscription_id = subId ?? u.stripe_subscription_id;
              u.plan_expires_at = null;
              return { success: true, meta: { changes: 1 } };
            }
            return { success: true, meta: { changes: 0 } };
          } else if (
            sql.includes("SET plan = 'paid'") &&
            sql.includes("WHERE id = ? AND plan != 'grace'")
          ) {
            // checkout.session.completed without subId
            const customerId = (args[0] as string | null) ?? null;
            const u = users.get(String(args[1]));
            if (u && u.plan !== 'grace') {
              u.plan = 'paid';
              u.stripe_customer_id = customerId ?? u.stripe_customer_id;
              u.plan_expires_at = null;
              return { success: true, meta: { changes: 1 } };
            }
            return { success: true, meta: { changes: 0 } };
          } else if (
            sql.includes("SET plan = 'paid'") &&
            sql.includes('WHERE stripe_customer_id = ? AND (stripe_subscription_id = ? OR stripe_subscription_id IS NULL)')
          ) {
            const subId = (args[0] as string | null) ?? null;
            const customerId = (args[1] as string | null) ?? null;
            const matchSubId = (args[2] as string | null) ?? null;
            let changes = 0;
            for (const u of users.values()) {
              if (
                customerId !== null &&
                u.stripe_customer_id === customerId &&
                ((matchSubId !== null && u.stripe_subscription_id === matchSubId) || u.stripe_subscription_id === null)
              ) {
                u.plan = 'paid';
                u.stripe_subscription_id = subId ?? u.stripe_subscription_id;
                u.plan_expires_at = null;
                changes++;
              }
            }
            return { success: true, meta: { changes } };
          } else if (
            sql.includes("SET plan = 'paid'") &&
            sql.includes('WHERE stripe_customer_id = ? AND stripe_subscription_id IS NULL')
          ) {
            const customerId = (args[0] as string | null) ?? null;
            let changes = 0;
            for (const u of users.values()) {
              if (customerId !== null && u.stripe_customer_id === customerId && u.stripe_subscription_id === null) {
                u.plan = 'paid';
                u.plan_expires_at = null;
                changes++;
              }
            }
            return { success: true, meta: { changes } };
          } else if (sql.includes("SET plan = 'grace'")) {
            const graceEnd = Number(args[0]);
            const requirePaidOrGrace = sql.includes("AND plan IN ('paid', 'grace')");
            let changes = 0;
            if (sql.includes('WHERE (stripe_subscription_id = ? OR (stripe_subscription_id IS NULL AND stripe_customer_id = ?))')) {
              const subId = (args[1] as string | null) ?? null;
              const customerId = (args[2] as string | null) ?? null;
              for (const u of users.values()) {
                if (requirePaidOrGrace && u.plan !== 'paid' && u.plan !== 'grace') continue;
                const subMatch = subId !== null && u.stripe_subscription_id === subId;
                const fallbackMatch = u.stripe_subscription_id === null && customerId !== null && u.stripe_customer_id === customerId;
                if (subMatch || fallbackMatch) {
                  u.plan = 'grace';
                  u.plan_expires_at = u.plan_expires_at ?? graceEnd;
                  changes++;
                }
              }
            } else if (sql.includes('WHERE stripe_subscription_id = ?')) {
              const subId = (args[1] as string | null) ?? null;
              for (const u of users.values()) {
                if (requirePaidOrGrace && u.plan !== 'paid' && u.plan !== 'grace') continue;
                if (subId !== null && u.stripe_subscription_id === subId) {
                  u.plan = 'grace';
                  u.plan_expires_at = u.plan_expires_at ?? graceEnd;
                  changes++;
                }
              }
            } else if (sql.includes('WHERE stripe_customer_id = ?')) {
              const customerId = (args[1] as string | null) ?? null;
              for (const u of users.values()) {
                if (requirePaidOrGrace && u.plan !== 'paid' && u.plan !== 'grace') continue;
                if (customerId !== null && u.stripe_customer_id === customerId) {
                  u.plan = 'grace';
                  u.plan_expires_at = u.plan_expires_at ?? graceEnd;
                  changes++;
                }
              }
            }
            return { success: true, meta: { changes } };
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
    STRIPE_SECRET_KEY: 'sk_test_123',
    STRIPE_PRICE_ID_PAID_10: 'price_paid_10_test',
    PUBLIC_WEB_BASE_URL: 'https://v.yarn.test',
    PAID_MEDIA_BASE_URL: 'https://paid-media.yarn.test',
    UPLOAD_SIGNING_SECRET: 'test-upload-secret',
  };

  return {
    env,
    paidObjects,
    videos,
    users,
    magicLinks,
    stripeEvents,
    triggerNextUserUpdateFailure() {
      failNextUserUpdate = true;
    },
    triggerNextEventDeleteFailure() {
      failNextEventDelete = true;
    },
  };
}

async function signInTestUser(
  app: ReturnType<typeof createApp>,
  env: WorkerEnv,
  email: string
): Promise<{ sessionToken: string; user: UserAccountInfo }> {
  const reqRes = await app.request(
    'http://api.test/api/v1/auth/magic-link',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email }),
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
  return (await verRes.json()) as { sessionToken: string; user: UserAccountInfo };
}

async function sendSignedWebhook(
  app: ReturnType<typeof createApp>,
  env: WorkerEnv,
  payload: unknown,
  secretOverride?: string
) {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const sig = await createStripeSignatureHeader(body, secretOverride ?? env.STRIPE_WEBHOOK_SECRET!.trim());
  return app.request(
    'http://api.test/api/v1/webhooks/stripe',
    {
      method: 'POST',
      headers: { 'stripe-signature': sig, 'content-type': 'application/json' },
      body,
    },
    env
  );
}

const DEVICE_HASH = 'c'.repeat(64);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Stripe webhook signature verification', () => {
  it('accepts valid signatures, trims whitespace secret, and rejects tampered/empty/stale inputs', async () => {
    const body = JSON.stringify({ type: 'checkout.session.completed' });
    const nowSec = 1_750_000_000;
    const header = await createStripeSignatureHeader(body, 'whsec_abc', nowSec);

    expect(await verifyStripeWebhookSignature(body, header, 'whsec_abc', nowSec + 10)).toBe(true);
    expect(await verifyStripeWebhookSignature(body, header, '  whsec_abc\n', nowSec + 10)).toBe(true);
    expect(await verifyStripeWebhookSignature(body, header, '   \n  ', nowSec + 10)).toBe(false);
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

describe('Stripe billing checkout & portal routes', () => {
  it('enforces auth, 409 already-paid, 503 missing/whitespace secrets, and sends trimmed secrets + subscription_data metadata', async () => {
    const app = createApp();
    const { env, users } = createBillingTestEnv();

    // 401 unauthenticated
    const unauthRes = await app.request(
      'http://api.test/api/v1/billing/checkout',
      { method: 'POST' },
      env
    );
    expect(unauthRes.status).toBe(401);

    const { sessionToken, user } = await signInTestUser(app, env, 'buyer@example.com');

    // 503 whitespace-only secrets
    const wsEnv: WorkerEnv = {
      ...env,
      STRIPE_SECRET_KEY: '   \n',
      STRIPE_PRICE_ID_PAID_10: 'price_paid_10_test',
    };
    const wsRes = await app.request(
      'http://api.test/api/v1/billing/checkout',
      { method: 'POST', headers: { authorization: `Bearer ${sessionToken}` } },
      wsEnv
    );
    expect(wsRes.status).toBe(503);

    // 200 mocked fetch asserts trimmed Authorization header, trimmed price ID, and subscription_data[metadata][user_id]
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ url: 'https://checkout.stripe.com/c/pay/cs_test_1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );
    const paddedEnv: WorkerEnv = {
      ...env,
      STRIPE_SECRET_KEY: '  sk_test_padded\n',
      STRIPE_PRICE_ID_PAID_10: '  price_paid_10_padded \n',
    };
    const okRes = await app.request(
      'http://api.test/api/v1/billing/checkout',
      { method: 'POST', headers: { authorization: `Bearer ${sessionToken}` } },
      paddedEnv
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_1' });

    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe('https://api.stripe.com/v1/checkout/sessions');
    const headers = init?.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer sk_test_padded');
    const form = new URLSearchParams(String(init?.body));
    expect(form.get('line_items[0][price]')).toBe('price_paid_10_padded');
    expect(form.get('automatic_tax[enabled]')).toBe('true');
    expect(form.get('billing_address_collection')).toBe('required');
    expect(form.get('metadata[user_id]')).toBe(user.id);
    expect(form.get('subscription_data[metadata][user_id]')).toBe(user.id);
    expect(form.get('client_reference_id')).toBe(user.id);

    // 502 when Stripe API returns non-2xx
    fetchSpy.mockResolvedValueOnce(new Response('Stripe down', { status: 500 }));
    const errRes = await app.request(
      'http://api.test/api/v1/billing/checkout',
      { method: 'POST', headers: { authorization: `Bearer ${sessionToken}` } },
      env
    );
    expect(errRes.status).toBe(502);

    // 409 when user is already on paid plan
    const row = users.get(user.id)!;
    row.plan = 'paid';
    const conflictRes = await app.request(
      'http://api.test/api/v1/billing/checkout',
      { method: 'POST', headers: { authorization: `Bearer ${sessionToken}` } },
      env
    );
    expect(conflictRes.status).toBe(409);
  });

  it('validates auth, missing customer ID, unconfigured secret, and creates portal session', async () => {
    const app = createApp();
    const { env, users } = createBillingTestEnv();

    expect(
      (await app.request('http://api.test/api/v1/billing/portal', { method: 'POST' }, env)).status
    ).toBe(401);

    const { sessionToken, user } = await signInTestUser(app, env, 'portal@example.com');

    // 400 when user has no stripe_customer_id
    expect(
      (
        await app.request(
          'http://api.test/api/v1/billing/portal',
          { method: 'POST', headers: { authorization: `Bearer ${sessionToken}` } },
          env
        )
      ).status
    ).toBe(400);

    users.get(user.id)!.stripe_customer_id = 'cus_portal_1';

    // 503 when STRIPE_SECRET_KEY is whitespace-only
    expect(
      (
        await app.request(
          'http://api.test/api/v1/billing/portal',
          { method: 'POST', headers: { authorization: `Bearer ${sessionToken}` } },
          { ...env, STRIPE_SECRET_KEY: '  \n' }
        )
      ).status
    ).toBe(503);

    // 200 mocked Stripe portal response with trimmed secret
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ url: 'https://billing.stripe.com/p/session/test_1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );
    const okRes = await app.request(
      'http://api.test/api/v1/billing/portal',
      { method: 'POST', headers: { authorization: `Bearer ${sessionToken}` } },
      { ...env, STRIPE_SECRET_KEY: ' sk_portal_trimmed\n' }
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ portalUrl: 'https://billing.stripe.com/p/session/test_1' });
    const [portalUrl, portalInit] = fetchSpy.mock.calls[0]!;
    expect(portalUrl).toBe('https://api.stripe.com/v1/billing_portal/sessions');
    expect((portalInit?.headers as Record<string, string>).authorization).toBe('Bearer sk_portal_trimmed');
    expect(new URLSearchParams(String(portalInit?.body)).get('customer')).toBe('cus_portal_1');
  });
});

describe('Stripe webhook hardening, idempotency, and out-of-order handling', () => {
  it('rejects missing/whitespace secret (503), bad signature (400), malformed/invalid JSON (400), and oversized multibyte payload without Content-Length (413)', async () => {
    const app = createApp();
    const { env } = createBillingTestEnv();

    // 503 missing or whitespace webhook secret
    const noSecretRes = await app.request(
      'http://api.test/api/v1/webhooks/stripe',
      { method: 'POST', body: '{}' },
      { ...env, STRIPE_WEBHOOK_SECRET: '  \n' }
    );
    expect(noSecretRes.status).toBe(503);

    // 400 missing/invalid signature
    const badSigRes = await app.request(
      'http://api.test/api/v1/webhooks/stripe',
      {
        method: 'POST',
        headers: { 'stripe-signature': 't=1,v1=deadbeef', 'content-type': 'application/json' },
        body: '{}',
      },
      env
    );
    expect(badSigRes.status).toBe(400);

    // 400 malformed JSON with valid signature
    expect((await sendSignedWebhook(app, env, '{not-json')).status).toBe(400);

    // 400 valid JSON but missing string type
    expect((await sendSignedWebhook(app, env, { data: { object: {} } })).status).toBe(400);

    // 413 multibyte payload exceeding 1 MiB in UTF-8 bytes even with fewer UTF-16 chars and no Content-Length
    const emojiFiller = '🎉'.repeat(300_000); // 600k UTF-16 code units, 1.2 MB UTF-8 bytes
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ type: 'ping', data: emojiFiller })));
        controller.close();
      },
    });
    const oversizedReq = new Request('http://api.test/api/v1/webhooks/stripe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    const oversizedRes = await app.request(oversizedReq, undefined, env);
    expect(oversizedRes.status).toBe(413);
  });

  it('deduplicates replayed event.id without resurrecting canceled grace user and rolls back claim on transient D1 errors', async () => {
    const app = createApp();
    const { env, users, stripeEvents, triggerNextUserUpdateFailure } = createBillingTestEnv();
    const { user } = await signInTestUser(app, env, 'idempotent@example.com');

    const checkoutEvent = {
      id: 'evt_checkout_1',
      type: 'checkout.session.completed',
      data: {
        object: {
          mode: 'subscription',
          payment_status: 'paid',
          metadata: { user_id: user.id },
          customer: 'cus_idem',
          subscription: 'sub_idem',
        },
      },
    };

    // Simulate transient D1 failure during UPDATE users -> 500 and stripe_events row rolled back
    triggerNextUserUpdateFailure();
    await expect(sendSignedWebhook(app, env, checkoutEvent)).resolves.toMatchObject({ status: 500 });
    expect(stripeEvents.has('evt_checkout_1')).toBe(false);
    expect(users.get(user.id)!.plan).toBe('free');

    // Retry succeeds with trimmed webhook secret
    const paddedEnv: WorkerEnv = { ...env, STRIPE_WEBHOOK_SECRET: ` ${env.STRIPE_WEBHOOK_SECRET}\n` };
    const firstOk = await sendSignedWebhook(app, paddedEnv, checkoutEvent, env.STRIPE_WEBHOOK_SECRET);
    expect(firstOk.status).toBe(200);
    expect(await firstOk.json()).toEqual({ received: true });
    expect(users.get(user.id)!.plan).toBe('paid');
    expect(stripeEvents.has('evt_checkout_1')).toBe(true);

    // Subscription deleted -> user enters grace
    const delRes = await sendSignedWebhook(app, env, {
      id: 'evt_del_1',
      type: 'customer.subscription.deleted',
      data: { object: { id: 'sub_idem', customer: 'cus_idem' } },
    });
    expect(delRes.status).toBe(200);
    expect(users.get(user.id)!.plan).toBe('grace');

    // Replayed checkout.session.completed must return duplicate:true and NOT resurrect user to paid
    const replayRes = await sendSignedWebhook(app, env, checkoutEvent);
    expect(replayRes.status).toBe(200);
    expect(await replayRes.json()).toEqual({ received: true, duplicate: true });
    expect(users.get(user.id)!.plan).toBe('grace');
  });

  it('ignores non-subscription/unpaid checkout sessions and preserves existing IDs via COALESCE on partial or expanded payloads', async () => {
    const app = createApp();
    const { env, users } = createBillingTestEnv();
    const { user } = await signInTestUser(app, env, 'coalesce@example.com');

    // mode !== 'subscription' ignored
    expect(
      (
        await sendSignedWebhook(app, env, {
          id: 'evt_mode_payment',
          type: 'checkout.session.completed',
          data: {
            object: {
              mode: 'payment',
              payment_status: 'paid',
              metadata: { user_id: user.id },
              customer: 'cus_wrong',
              subscription: 'sub_wrong',
            },
          },
        })
      ).status
    ).toBe(200);
    expect(users.get(user.id)!.plan).toBe('free');

    // payment_status === 'unpaid' ignored
    expect(
      (
        await sendSignedWebhook(app, env, {
          id: 'evt_unpaid',
          type: 'checkout.session.completed',
          data: {
            object: {
              mode: 'subscription',
              payment_status: 'unpaid',
              metadata: { user_id: user.id },
              customer: 'cus_wrong',
              subscription: 'sub_wrong',
            },
          },
        })
      ).status
    ).toBe(200);
    expect(users.get(user.id)!.plan).toBe('free');

    // Seed existing IDs, then deliver partial checkout.session.completed with omitted customer/subscription -> preserves via COALESCE
    users.get(user.id)!.stripe_customer_id = 'cus_keep';
    users.get(user.id)!.stripe_subscription_id = 'sub_keep';
    expect(
      (
        await sendSignedWebhook(app, env, {
          id: 'evt_partial_omitted',
          type: 'checkout.session.completed',
          data: {
            object: {
              mode: 'subscription',
              payment_status: 'paid',
              metadata: { user_id: user.id },
            },
          },
        })
      ).status
    ).toBe(200);
    expect(users.get(user.id)!.plan).toBe('paid');
    expect(users.get(user.id)!.stripe_customer_id).toBe('cus_keep');
    expect(users.get(user.id)!.stripe_subscription_id).toBe('sub_keep');

    // Expanded customer/subscription objects extract `.id` cleanly even when stripe_subscription_id is NULL
    const { user: expandedUser } = await signInTestUser(app, env, 'expanded@example.com');
    expect(
      (
        await sendSignedWebhook(app, env, {
          id: 'evt_expanded_checkout_null',
          type: 'checkout.session.completed',
          data: {
            object: {
              mode: 'subscription',
              payment_status: 'paid',
              metadata: { user_id: expandedUser.id },
              customer: { id: 'cus_expanded_obj' },
            },
          },
        })
      ).status
    ).toBe(200);
    expect(users.get(expandedUser.id)!.plan).toBe('paid');
    expect(users.get(expandedUser.id)!.stripe_customer_id).toBe('cus_expanded_obj');
    expect(users.get(expandedUser.id)!.stripe_subscription_id).toBeNull();

    expect(
      (
        await sendSignedWebhook(app, env, {
          id: 'evt_expanded_del_null_sub',
          type: 'customer.subscription.deleted',
          data: {
            object: {
              id: 'sub_expanded_new',
              customer: { id: 'cus_expanded_obj' },
            },
          },
        })
      ).status
    ).toBe(200);
    expect(users.get(expandedUser.id)!.plan).toBe('grace');

    expect(
      (
        await sendSignedWebhook(app, env, {
          id: 'evt_expanded_upd_null_sub',
          type: 'customer.subscription.updated',
          data: {
            object: {
              id: 'sub_expanded_new',
              status: 'active',
              customer: { id: 'cus_expanded_obj' },
            },
          },
        })
      ).status
    ).toBe(200);
    expect(users.get(expandedUser.id)!.plan).toBe('paid');
    expect(users.get(expandedUser.id)!.stripe_subscription_id).toBe('sub_expanded_new');
  });

  it('handles customer.subscription.updated scoping, stale sub protection, out-of-order metadata fallback, and statuses', async () => {
    const app = createApp();
    const { env, users } = createBillingTestEnv();
    const { user } = await signInTestUser(app, env, 'subsync@example.com');

    // 1. Out-of-order active subscription.updated arrives before checkout.session.completed
    expect(
      (
        await sendSignedWebhook(app, env, {
          id: 'evt_sub_ooo',
          type: 'customer.subscription.updated',
          data: {
            object: {
              id: 'sub_new',
              customer: 'cus_subsync',
              status: 'active',
              metadata: { user_id: user.id },
            },
          },
        })
      ).status
    ).toBe(200);
    expect(users.get(user.id)!.plan).toBe('paid');
    expect(users.get(user.id)!.stripe_customer_id).toBe('cus_subsync');
    expect(users.get(user.id)!.stripe_subscription_id).toBe('sub_new');

    // 2. past_due leaves plan unchanged
    expect(
      (
        await sendSignedWebhook(app, env, {
          id: 'evt_sub_past_due',
          type: 'customer.subscription.updated',
          data: { object: { id: 'sub_new', customer: 'cus_subsync', status: 'past_due' } },
        })
      ).status
    ).toBe(200);
    expect(users.get(user.id)!.plan).toBe('paid');

    // 3. Stale older subscription canceled does NOT downgrade newer active subscription
    expect(
      (
        await sendSignedWebhook(app, env, {
          id: 'evt_sub_old_cancel',
          type: 'customer.subscription.updated',
          data: { object: { id: 'sub_old', customer: 'cus_subsync', status: 'canceled' } },
        })
      ).status
    ).toBe(200);
    expect(users.get(user.id)!.plan).toBe('paid');
    expect(users.get(user.id)!.stripe_subscription_id).toBe('sub_new');

    // 4. Matching subscription unpaid transitions user to grace
    expect(
      (
        await sendSignedWebhook(app, env, {
          id: 'evt_sub_unpaid',
          type: 'customer.subscription.updated',
          data: { object: { id: 'sub_new', customer: 'cus_subsync', status: 'unpaid' } },
        })
      ).status
    ).toBe(200);
    expect(users.get(user.id)!.plan).toBe('grace');
    expect(users.get(user.id)!.plan_expires_at).not.toBeNull();

    // 5. Stale older subscription active MUST NOT overwrite newer subscription ID or resurrect user
    expect(
      (
        await sendSignedWebhook(app, env, {
          id: 'evt_sub_old_active',
          type: 'customer.subscription.updated',
          data: {
            object: {
              id: 'sub_old',
              customer: 'cus_subsync',
              status: 'active',
              metadata: { user_id: user.id },
            },
          },
        })
      ).status
    ).toBe(200);
    expect(users.get(user.id)!.plan).toBe('grace');
    expect(users.get(user.id)!.stripe_subscription_id).toBe('sub_new');

    // 6. Same subscription trialing restores paid and clears plan_expires_at
    expect(
      (
        await sendSignedWebhook(app, env, {
          id: 'evt_sub_new_trialing',
          type: 'customer.subscription.updated',
          data: { object: { id: 'sub_new', customer: 'cus_subsync', status: 'trialing' } },
        })
      ).status
    ).toBe(200);
    expect(users.get(user.id)!.plan).toBe('paid');
    expect(users.get(user.id)!.plan_expires_at).toBeNull();
  });

  it('validates stripe.ts app metadata, optional configurationId, trimmed customerId, HTTPS URLs, and sanitized errors', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ url: 'https://checkout.stripe.com/c/pay/cs_yarn_1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );

    // Checkout: metadata[app]=yarn, subscription_data[metadata][app]=yarn, whitespace customerId falls back to customer_email
    const checkout = await createStripeCheckoutSession({
      stripeSecretKey: ' sk_test_key\n',
      priceId: ' price_yarn_10 ',
      userId: 'u_meta_1',
      email: 'yarn@example.com',
      customerId: '   ',
      successUrl: 'https://yarn.test/?billing=success',
      cancelUrl: 'https://yarn.test/?billing=canceled',
    });
    expect(checkout).toEqual({ checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_yarn_1' });
    const checkoutForm = new URLSearchParams(String(fetchSpy.mock.calls[0]![1]?.body));
    expect(checkoutForm.get('metadata[app]')).toBe('yarn');
    expect(checkoutForm.get('subscription_data[metadata][app]')).toBe('yarn');
    expect(checkoutForm.get('customer')).toBeNull();
    expect(checkoutForm.get('customer_email')).toBe('yarn@example.com');

    // Checkout: invalid/non-https/null URLs rejected
    for (const badBody of [
      null,
      { url: '   ' },
      { url: 123 },
      { url: 'http://checkout.stripe.com/insecure' },
      { url: 'javascript:alert(1)' },
      { url: ' https://checkout.stripe.com/leading-space' },
    ]) {
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify(badBody), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      );
      await expect(
        createStripeCheckoutSession({
          stripeSecretKey: 'sk_test_key',
          priceId: 'price_yarn_10',
          userId: 'u_meta_1',
          email: 'yarn@example.com',
          successUrl: 'https://yarn.test/?billing=success',
          cancelUrl: 'https://yarn.test/?billing=canceled',
        })
      ).rejects.toThrow('Stripe Checkout did not return a valid HTTPS URL');
    }

    // Checkout: non-2xx JSON error includes status/type/code only, never message or raw secret sentinel
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            type: 'invalid_request_error',
            code: 'resource_missing',
            message: 'Echoed secret sk_live_SENTINEL_12345',
          },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } }
      )
    );
    await expect(
      createStripeCheckoutSession({
        stripeSecretKey: 'sk_test_key',
        priceId: 'price_yarn_10',
        userId: 'u_meta_1',
        email: 'yarn@example.com',
        successUrl: 'https://yarn.test/?billing=success',
        cancelUrl: 'https://yarn.test/?billing=canceled',
      })
    ).rejects.toThrow(/^Stripe Checkout failed \(400\): type=invalid_request_error, code=resource_missing$/);

    // Checkout: non-JSON error omits raw body
    fetchSpy.mockResolvedValueOnce(new Response('SECRET_SENTINEL_BODY', { status: 500 }));
    await expect(
      createStripeCheckoutSession({
        stripeSecretKey: 'sk_test_key',
        priceId: 'price_yarn_10',
        userId: 'u_meta_1',
        email: 'yarn@example.com',
        successUrl: 'https://yarn.test/?billing=success',
        cancelUrl: 'https://yarn.test/?billing=canceled',
      })
    ).rejects.toThrow(/^Stripe Checkout failed \(500\)$/);

    // Portal: whitespace customerId throws before fetch
    const callsBeforeWs = fetchSpy.mock.calls.length;
    await expect(
      createStripePortalSession({
        stripeSecretKey: 'sk_test_key',
        customerId: '   ',
        returnUrl: 'https://yarn.test',
      })
    ).rejects.toThrow('Stripe customer ID is required');
    expect(fetchSpy.mock.calls.length).toBe(callsBeforeWs);

    // Portal: configurationId sent trimmed when provided
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ url: 'https://billing.stripe.com/p/session/cfg_1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );
    const portal = await createStripePortalSession({
      stripeSecretKey: 'sk_test_key',
      customerId: ' cus_trimmed_1 ',
      returnUrl: 'https://yarn.test',
      configurationId: ' bpc_yarn_123 \n',
    });
    expect(portal).toEqual({ portalUrl: 'https://billing.stripe.com/p/session/cfg_1' });
    const portalForm = new URLSearchParams(String(fetchSpy.mock.calls.at(-1)![1]?.body));
    expect(portalForm.get('customer')).toBe('cus_trimmed_1');
    expect(portalForm.get('configuration')).toBe('bpc_yarn_123');

    // Portal: invalid URL rejected
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ url: 'javascript:alert(1)' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );
    await expect(
      createStripePortalSession({
        stripeSecretKey: 'sk_test_key',
        customerId: 'cus_1',
        returnUrl: 'https://yarn.test',
      })
    ).rejects.toThrow('Stripe Billing Portal did not return a valid HTTPS URL');

    // Portal: non-2xx JSON error sanitized
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: { type: 'api_error', code: 'portal_err', message: 'sk_live_PORTAL_SENTINEL' },
        }),
        { status: 502, headers: { 'content-type': 'application/json' } }
      )
    );
    await expect(
      createStripePortalSession({
        stripeSecretKey: 'sk_test_key',
        customerId: 'cus_1',
        returnUrl: 'https://yarn.test',
      })
    ).rejects.toThrow(/^Stripe Billing Portal failed \(502\): type=api_error, code=portal_err$/);
  });

  it('normalizes PUBLIC_WEB_BASE_URL, forwards STRIPE_PORTAL_CONFIGURATION_ID, sanitizes 502 logs, and exposes hasBillingProfile on /auth/me', async () => {
    const app = createApp();
    const { env, users } = createBillingTestEnv();
    const { sessionToken, user } = await signInTestUser(app, env, 'profile@example.com');

    // Before checkout: hasBillingProfile is false
    const meBefore = await app.request(
      'http://api.test/api/v1/auth/me',
      { headers: { authorization: `Bearer ${sessionToken}` } },
      env
    );
    expect(meBefore.status).toBe(200);
    expect(((await meBefore.json()) as UserAccountInfo).hasBillingProfile).toBe(false);

    // Multi-slash, empty, and whitespace PUBLIC_WEB_BASE_URL normalization on checkout
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    for (const [rawBase, expectedBase] of [
      ['https://custom.example.com///', 'https://custom.example.com'],
      ['', 'https://yarn-web-eu6.pages.dev'],
      ['   ', 'https://yarn-web-eu6.pages.dev'],
      ['///', 'https://yarn-web-eu6.pages.dev'],
    ] as const) {
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ url: 'https://checkout.stripe.com/c/pay/norm_1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      );
      const res = await app.request(
        'http://api.test/api/v1/billing/checkout',
        { method: 'POST', headers: { authorization: `Bearer ${sessionToken}` } },
        { ...env, PUBLIC_WEB_BASE_URL: rawBase }
      );
      expect(res.status).toBe(200);
      const form = new URLSearchParams(String(fetchSpy.mock.calls.at(-1)![1]?.body));
      expect(form.get('success_url')).toBe(`${expectedBase}/?billing=success`);
      expect(form.get('cancel_url')).toBe(`${expectedBase}/?billing=canceled`);
    }

    // Set stripe_customer_id -> /auth/me reports hasBillingProfile: true
    users.get(user.id)!.stripe_customer_id = 'cus_profile_1';
    const meAfter = await app.request(
      'http://api.test/api/v1/auth/me',
      { headers: { authorization: `Bearer ${sessionToken}` } },
      env
    );
    expect(meAfter.status).toBe(200);
    expect(((await meAfter.json()) as UserAccountInfo).hasBillingProfile).toBe(true);

    // Portal forwards STRIPE_PORTAL_CONFIGURATION_ID and normalizes PUBLIC_WEB_BASE_URL
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ url: 'https://billing.stripe.com/p/session/norm_1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );
    const portalRes = await app.request(
      'http://api.test/api/v1/billing/portal',
      { method: 'POST', headers: { authorization: `Bearer ${sessionToken}` } },
      {
        ...env,
        PUBLIC_WEB_BASE_URL: '  https://custom.example.com//  ',
        STRIPE_PORTAL_CONFIGURATION_ID: ' bpc_yarn_portal ',
      }
    );
    expect(portalRes.status).toBe(200);
    const portalForm = new URLSearchParams(String(fetchSpy.mock.calls.at(-1)![1]?.body));
    expect(portalForm.get('return_url')).toBe('https://custom.example.com');
    expect(portalForm.get('configuration')).toBe('bpc_yarn_portal');

    // Sanitized console.error on 502 never logs raw upstream text or secret sentinel
    const errLogSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            type: 'invalid_request_error',
            code: 'invalid_key',
            message: 'LEAK_SENTINEL_SK_LIVE_999',
          },
        }),
        { status: 401, headers: { 'content-type': 'application/json' } }
      )
    );
    const failCheckout = await app.request(
      'http://api.test/api/v1/billing/checkout',
      { method: 'POST', headers: { authorization: `Bearer ${sessionToken}` } },
      env
    );
    expect(failCheckout.status).toBe(502);

    // Whitespace-only stripe_customer_id -> hasBillingProfile: false and 400 on /billing/portal
    users.get(user.id)!.stripe_customer_id = '   ';
    const meWhitespace = await app.request(
      'http://api.test/api/v1/auth/me',
      { headers: { authorization: `Bearer ${sessionToken}` } },
      env
    );
    expect(meWhitespace.status).toBe(200);
    expect(((await meWhitespace.json()) as UserAccountInfo).hasBillingProfile).toBe(false);

    const portalWhitespace = await app.request(
      'http://api.test/api/v1/billing/portal',
      { method: 'POST', headers: { authorization: `Bearer ${sessionToken}` } },
      env
    );
    expect(portalWhitespace.status).toBe(400);

    // Expired grace on /auth/me returns effective 'free' WITHOUT mutating D1 row
    users.get(user.id)!.plan = 'grace';
    users.get(user.id)!.plan_expires_at = Date.now() - 10_000;
    const meExpiredGrace = await app.request(
      'http://api.test/api/v1/auth/me',
      { headers: { authorization: `Bearer ${sessionToken}` } },
      env
    );
    expect(meExpiredGrace.status).toBe(200);
    expect(((await meExpiredGrace.json()) as UserAccountInfo).plan).toBe('free');
    expect(users.get(user.id)!.plan).toBe('grace');
    const logged = errLogSpy.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(logged).not.toContain('LEAK_SENTINEL_SK_LIVE_999');
    expect(logged).toContain('invalid_request_error');
    expect(logged).toContain('invalid_key');
  });

  it('isolates shared Stripe account events (unhandled types, metadata.app, price ID) without polluting stripe_events', async () => {
    const app = createApp();
    const { env, users, stripeEvents } = createBillingTestEnv();
    const { user } = await signInTestUser(app, env, 'shared@example.com');

    // Unhandled event type ignored without inserting into stripe_events
    const unhandledRes = await sendSignedWebhook(app, env, {
      id: 'evt_invoice_created_1',
      type: 'invoice.created',
      data: { object: { id: 'in_1' } },
    });
    expect(unhandledRes.status).toBe(200);
    expect(await unhandledRes.json()).toEqual({ received: true, ignored: true });
    expect(stripeEvents.has('evt_invoice_created_1')).toBe(false);

    // Array data.object ignored without inserting into stripe_events
    const arrObjRes = await sendSignedWebhook(app, env, {
      id: 'evt_arr_obj_1',
      type: 'checkout.session.completed',
      data: { object: [] },
    });
    expect(arrObjRes.status).toBe(200);
    expect(await arrObjRes.json()).toEqual({ received: true, ignored: true });
    expect(stripeEvents.has('evt_arr_obj_1')).toBe(false);

    // Cross-product metadata.app = 'ducipont' ignored on all 3 handled event types
    for (const [id, type, extra] of [
      [
        'evt_ducipont_co',
        'checkout.session.completed',
        { mode: 'subscription', payment_status: 'paid', customer: 'cus_d', subscription: 'sub_d' },
      ],
      ['evt_ducipont_del', 'customer.subscription.deleted', { id: 'sub_d', customer: 'cus_d' }],
      [
        'evt_ducipont_upd',
        'customer.subscription.updated',
        { id: 'sub_d', customer: 'cus_d', status: 'active' },
      ],
    ] as const) {
      const res = await sendSignedWebhook(app, env, {
        id,
        type,
        data: { object: { ...extra, metadata: { app: 'ducipont', user_id: user.id } } },
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ received: true, ignored: true });
      expect(stripeEvents.has(id)).toBe(false);
    }
    expect(users.get(user.id)!.plan).toBe('free');

    // Non-matching price.id on customer.subscription.updated (active) ignored
    const wrongPriceRes = await sendSignedWebhook(app, env, {
      id: 'evt_wrong_price',
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_other_prod',
          customer: 'cus_other',
          status: 'active',
          metadata: { app: 'yarn', user_id: user.id },
          items: { data: [{ price: { id: 'price_ducipont_other' } }] },
        },
      },
    });
    expect(wrongPriceRes.status).toBe(200);
    expect(await wrongPriceRes.json()).toEqual({ received: true, ignored: true });
    expect(stripeEvents.has('evt_wrong_price')).toBe(false);
    expect(users.get(user.id)!.plan).toBe('free');

    // Matching price.id succeeds
    const rightPriceRes = await sendSignedWebhook(app, env, {
      id: 'evt_right_price',
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_yarn_ok',
          customer: 'cus_yarn_ok',
          status: 'active',
          metadata: { app: 'yarn', user_id: user.id },
          items: { data: [{ price: { id: env.STRIPE_PRICE_ID_PAID_10 } }] },
        },
      },
    });
    expect(rightPriceRes.status).toBe(200);
    expect(await rightPriceRes.json()).toEqual({ received: true });
    expect(users.get(user.id)!.plan).toBe('paid');
    expect(users.get(user.id)!.stripe_subscription_id).toBe('sub_yarn_ok');
  });

  it('guards out-of-order checkout, preserves re-subscription and expanded customer downgrade, and prevents free->grace bounces', async () => {
    const app = createApp();
    const { env, users } = createBillingTestEnv();
    const { user } = await signInTestUser(app, env, 'ordering@example.com');
    const row = users.get(user.id)!;

    // 1. S1e: delayed checkout.session.completed (distinct event.id) must NOT resurrect grace+sub_1
    row.plan = 'grace';
    row.stripe_customer_id = 'cus_ord';
    row.stripe_subscription_id = 'sub_1';
    row.plan_expires_at = 1_900_000_000_000;
    const staleCoRes = await sendSignedWebhook(app, env, {
      id: 'evt_stale_co_sub1',
      type: 'checkout.session.completed',
      data: {
        object: {
          mode: 'subscription',
          payment_status: 'paid',
          metadata: { app: 'yarn', user_id: user.id },
          customer: 'cus_ord',
          subscription: 'sub_1',
        },
      },
    });
    expect(staleCoRes.status).toBe(200);
    expect(row.plan).toBe('grace');
    expect(row.plan_expires_at).toBe(1_900_000_000_000);

    // 2. checkout.session.completed without subId must NOT resurrect grace user
    const nullSubCoRes = await sendSignedWebhook(app, env, {
      id: 'evt_null_sub_co',
      type: 'checkout.session.completed',
      data: {
        object: {
          mode: 'subscription',
          payment_status: 'paid',
          metadata: { user_id: user.id },
          customer: 'cus_ord',
        },
      },
    });
    expect(nullSubCoRes.status).toBe(200);
    expect(row.plan).toBe('grace');

    // 3. S3: grace+sub_1 re-subscribing with sub_2 MUST succeed
    const resubRes = await sendSignedWebhook(app, env, {
      id: 'evt_resub_sub2',
      type: 'checkout.session.completed',
      data: {
        object: {
          mode: 'subscription',
          payment_status: 'paid',
          metadata: { app: 'yarn', user_id: user.id },
          customer: 'cus_ord',
          subscription: 'sub_2',
        },
      },
    });
    expect(resubRes.status).toBe(200);
    expect(row.plan).toBe('paid');
    expect(row.stripe_subscription_id).toBe('sub_2');
    expect(row.plan_expires_at).toBeNull();

    // 4. S1f: older checkout.session.completed (sub_1) must NOT overwrite active paid+sub_2
    const olderCoRes = await sendSignedWebhook(app, env, {
      id: 'evt_older_co_sub1',
      type: 'checkout.session.completed',
      data: {
        object: {
          mode: 'subscription',
          payment_status: 'paid',
          metadata: { app: 'yarn', user_id: user.id },
          customer: 'cus_ord',
          subscription: 'sub_1',
        },
      },
    });
    expect(olderCoRes.status).toBe(200);
    expect(row.plan).toBe('paid');
    expect(row.stripe_subscription_id).toBe('sub_2');

    // 5. S4b: expanded customer object on customer.subscription.updated (canceled) MUST downgrade paid -> grace
    const expandedCancelRes = await sendSignedWebhook(app, env, {
      id: 'evt_expanded_cancel',
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_2',
          customer: { id: 'cus_ord' },
          status: 'canceled',
        },
      },
    });
    expect(expandedCancelRes.status).toBe(200);
    expect(row.plan).toBe('grace');
    expect(row.plan_expires_at).not.toBeNull();

    // 6. grace + stripe_subscription_id = NULL upgrading with sub_3 MUST succeed (SQLite IS safety)
    row.stripe_subscription_id = null;
    const graceNullUpgradeRes = await sendSignedWebhook(app, env, {
      id: 'evt_grace_null_sub3',
      type: 'checkout.session.completed',
      data: {
        object: {
          mode: 'subscription',
          payment_status: 'paid',
          metadata: { user_id: user.id },
          customer: 'cus_ord',
          subscription: 'sub_3',
        },
      },
    });
    expect(graceNullUpgradeRes.status).toBe(200);
    expect(row.plan).toBe('paid');
    expect(row.stripe_subscription_id).toBe('sub_3');

    // 7. incomplete_expired and late deleted on 'free' user with stripe_customer_id stay 'free'
    row.plan = 'free';
    row.plan_expires_at = null;
    const incExpRes = await sendSignedWebhook(app, env, {
      id: 'evt_free_inc_exp',
      type: 'customer.subscription.updated',
      data: { object: { id: 'sub_3', customer: 'cus_ord', status: 'incomplete_expired' } },
    });
    expect(incExpRes.status).toBe(200);
    expect(row.plan).toBe('free');

    const lateDelRes = await sendSignedWebhook(app, env, {
      id: 'evt_free_late_del',
      type: 'customer.subscription.deleted',
      data: { object: { id: 'sub_3', customer: 'cus_ord' } },
    });
    expect(lateDelRes.status).toBe(200);
    expect(row.plan).toBe('free');
  });

  it('returns 400 for empty and invalid UTF-8 webhook bodies and logs stripe_event_rollback_failed when rollback DELETE fails', async () => {
    const app = createApp();
    const { env, triggerNextUserUpdateFailure, triggerNextEventDeleteFailure } =
      createBillingTestEnv();
    const { user } = await signInTestUser(app, env, 'bodyedge@example.com');

    // Empty body string (Content-Length: 0) -> 400
    const emptyStrRes = await app.request(
      'http://api.test/api/v1/webhooks/stripe',
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '' },
      env
    );
    expect(emptyStrRes.status).toBe(400);

    // 0-byte ReadableStream without Content-Length -> 400 Empty webhook payload
    const emptyStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
    const emptyStreamReq = new Request('http://api.test/api/v1/webhooks/stripe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: emptyStream,
      duplex: 'half',
    } as RequestInit);
    const emptyStreamRes = await app.request(emptyStreamReq, undefined, env);
    expect(emptyStreamRes.status).toBe(400);
    expect(await emptyStreamRes.json()).toEqual({ error: 'Empty webhook payload' });

    // Invalid UTF-8 bytes -> 400 Invalid UTF-8 webhook payload
    const invalidUtf8 = new Uint8Array([0xff, 0xfe, 0x80]);
    const utf8Res = await app.request(
      'http://api.test/api/v1/webhooks/stripe',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: invalidUtf8,
      },
      env
    );
    expect(utf8Res.status).toBe(400);
    expect(await utf8Res.json()).toEqual({ error: 'Invalid UTF-8 webhook payload' });

    // Rollback DELETE failure logs structured stripe_event_rollback_failed error
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    triggerNextUserUpdateFailure();
    triggerNextEventDeleteFailure();
    const failRes = await sendSignedWebhook(app, env, {
      id: 'evt_rollback_fail_1',
      type: 'checkout.session.completed',
      data: {
        object: {
          mode: 'subscription',
          payment_status: 'paid',
          metadata: { user_id: user.id },
          customer: 'cus_rf',
          subscription: 'sub_rf',
        },
      },
    });
    expect(failRes.status).toBe(500);
    const logs = errSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logs).toContain('stripe_event_rollback_failed');
    expect(logs).toContain('evt_rollback_fail_1');
  });

  it('trims RESEND_API_KEY/EMAIL_FROM, logs sanitized status on failure, and deletes orphaned magic_links row', async () => {
    const app = createApp();
    const { env, magicLinks } = createBillingTestEnv();
    env.ALLOW_DEV_MAGIC_LINK = 'false';
    env.RESEND_API_KEY = '  re_test_trimmed_key  ';
    env.EMAIL_FROM = '  Yarn <yarn@ducipont.com>  ';

    let seenAuth: string | undefined;
    let seenFrom: string | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (_url, init) => {
      const headers = new Headers(init?.headers);
      seenAuth = headers.get('authorization') ?? undefined;
      const body = JSON.parse(String(init?.body)) as { from?: string };
      seenFrom = body.from;
      return new Response('{"message":"boom"}', { status: 500 });
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const failRes = await app.request(
      'http://api.test/api/v1/auth/magic-link',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'resendfail@example.com' }),
      },
      env
    );
    expect(failRes.status).toBe(502);
    expect(seenAuth).toBe('Bearer re_test_trimmed_key');
    expect(seenFrom).toBe('Yarn <yarn@ducipont.com>');
    expect(magicLinks.size).toBe(0);
    const logs = errSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logs).toContain('resend_send_failed');
    expect(logs).not.toContain('re_test_trimmed_key');
    expect(logs).not.toContain('resendfail@example.com');

    // Whitespace-only RESEND_API_KEY treated as unconfigured (503)
    env.RESEND_API_KEY = '   ';
    const unconfRes = await app.request(
      'http://api.test/api/v1/auth/magic-link',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'unconfigured@example.com' }),
      },
      env
    );
    expect(unconfRes.status).toBe(503);
  });
});


