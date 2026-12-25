import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveEffectiveUserPlan } from '../auth.js';
import worker from '../index.js';
import type { GuideRow, UserRow, VideoRow, WorkerEnv } from '../types.js';

interface PaginatedBucket {
  store: Set<string>;
  bucket: R2Bucket;
  listCalls: Array<{ prefix?: string; cursor?: string }>;
  failDeleteKeys: Set<string>;
}

function createPaginatedMockBucket(pageSize = 2): PaginatedBucket {
  const store = new Set<string>();
  const listCalls: Array<{ prefix?: string; cursor?: string }> = [];
  const failDeleteKeys = new Set<string>();

  const bucket = {
    async list(opts?: { prefix?: string; cursor?: string }) {
      listCalls.push({ prefix: opts?.prefix, cursor: opts?.cursor });
      const prefix = opts?.prefix ?? '';
      const matched = [...store]
        .filter((k) => k.startsWith(prefix))
        .sort()
        .filter((k) => !opts?.cursor || k > opts.cursor);
      const slice = matched.slice(0, pageSize);
      const truncated = matched.length > pageSize;
      return {
        objects: slice.map((key) => ({ key })),
        truncated,
        cursor: truncated ? slice[slice.length - 1] : undefined,
      };
    },
    async delete(key: string) {
      if (failDeleteKeys.has(key)) {
        throw new Error(`simulated R2 failure for ${key}`);
      }
      store.delete(key);
    },
  } as unknown as R2Bucket;

  return { store, bucket, listCalls, failDeleteKeys };
}

function createScheduledEnv() {
  const guides = new Map<string, GuideRow>();
  const videos = new Map<string, VideoRow>();
  const users = new Map<string, UserRow>();
  const stripeEvents = new Map<string, { id: string; type: string; processed_at: number }>();
  const executedSql: string[] = [];
  const free = createPaginatedMockBucket(2);
  const paid = createPaginatedMockBucket(2);

  const db = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async run() {
              executedSql.push(sql);
              if (sql.includes("UPDATE guides SET status = 'expired' WHERE id = ? AND status = 'active'")) {
                const g = guides.get(String(args[0]));
                if (g && g.status === 'active') g.status = 'expired';
                return { success: true };
              }
              if (sql.includes("UPDATE guides SET status = 'expired' WHERE id = ? AND status = 'uploading'")) {
                const g = guides.get(String(args[0]));
                if (g && g.status === 'uploading') g.status = 'expired';
                return { success: true };
              }
              if (
                sql.includes("UPDATE guides SET status = 'expired'") &&
                sql.includes('WHERE owner_user_id = ?')
              ) {
                const uid = String(args[0]);
                for (const g of guides.values()) {
                  if (g.owner_user_id === uid && g.storage_tier === 'paid' && g.status === 'active') {
                    g.status = 'expired';
                  }
                }
                return { success: true };
              }
              if (
                sql.includes("UPDATE videos SET status = 'expired'") &&
                sql.includes('WHERE owner_user_id = ?')
              ) {
                const uid = String(args[0]);
                for (const v of videos.values()) {
                  if (v.owner_user_id === uid && v.storage_tier === 'paid' && v.status === 'active') {
                    v.status = 'expired';
                  }
                }
                return { success: true };
              }
              if (sql.includes("UPDATE videos") && sql.includes("WHERE storage_tier = 'free' AND status = 'active'")) {
                const now = Number(args[0]);
                for (const v of videos.values()) {
                  if (v.storage_tier === 'free' && v.status === 'active' && v.expires_at !== null && v.expires_at <= now) {
                    v.status = 'expired';
                  }
                }
                return { success: true };
              }
              if (sql.includes("UPDATE videos SET status = 'expired' WHERE id = ? AND status = 'uploading'")) {
                const v = videos.get(String(args[0]));
                if (v && v.status === 'uploading') {
                  v.status = 'expired';
                }
                return { success: true };
              }
              if (sql.includes("UPDATE videos") && sql.includes("WHERE status = 'uploading' AND created_at <= ?")) {
                const cutoff = Number(args[0]);
                for (const v of videos.values()) {
                  if (v.status === 'uploading' && v.created_at <= cutoff) {
                    v.status = 'expired';
                  }
                }
                return { success: true };
              }
              if (sql.includes("UPDATE users SET plan = 'free'")) {
                const uid = String(args[0]);
                const now = Number(args[1]);
                const u = users.get(uid);
                if (u && u.plan === 'grace' && u.plan_expires_at !== null && u.plan_expires_at <= now) {
                  u.plan = 'free';
                  u.plan_expires_at = null;
                  u.storage_used_bytes = 0;
                }
                return { success: true };
              }
              if (sql.includes('DELETE FROM stripe_events WHERE processed_at < ?')) {
                const cutoff = Number(args[0]);
                for (const [evtId, evt] of stripeEvents.entries()) {
                  if (evt.processed_at < cutoff) {
                    stripeEvents.delete(evtId);
                  }
                }
                return { success: true };
              }
              return { success: true };
            },
            async all<T>() {
              if (
                sql.includes('FROM guides') &&
                sql.includes("storage_tier = 'free' AND status = 'active'")
              ) {
                const now = Number(args[0]);
                const results = [...guides.values()]
                  .filter(
                    (g) =>
                      g.storage_tier === 'free' &&
                      g.status === 'active' &&
                      g.expires_at !== null &&
                      g.expires_at <= now
                  )
                  .slice(0, 200)
                  .map((g) => ({ id: g.id, storage_tier: g.storage_tier, r2_prefix: g.r2_prefix }));
                return { results: results as unknown as T[] };
              }
              if (sql.includes('FROM guides') && sql.includes("status = 'uploading'")) {
                const cutoff = Number(args[0]);
                const results = [...guides.values()]
                  .filter((g) => g.status === 'uploading' && g.created_at <= cutoff)
                  .slice(0, 200)
                  .map((g) => ({ id: g.id, storage_tier: g.storage_tier, r2_prefix: g.r2_prefix }));
                return { results: results as unknown as T[] };
              }
              if (
                sql.includes('FROM guides') &&
                sql.includes("WHERE owner_user_id = ? AND storage_tier = 'paid' AND status = 'active'")
              ) {
                const uid = String(args[0]);
                const results = [...guides.values()]
                  .filter((g) => g.owner_user_id === uid && g.storage_tier === 'paid' && g.status === 'active')
                  .map((g) => ({ id: g.id, r2_prefix: g.r2_prefix }));
                return { results: results as unknown as T[] };
              }
              if (sql.includes('FROM videos') && sql.includes("status = 'uploading'")) {
                const cutoff = Number(args[0]);
                const results = [...videos.values()]
                  .filter((v) => v.status === 'uploading' && v.created_at <= cutoff)
                  .slice(0, 200)
                  .map((v) => ({ id: v.id, storage_tier: v.storage_tier, r2_object_key: v.r2_object_key }));
                return { results: results as unknown as T[] };
              }
              if (
                sql.includes('FROM videos') &&
                sql.includes("WHERE owner_user_id = ? AND storage_tier = 'paid' AND status = 'active'")
              ) {
                const uid = String(args[0]);
                const results = [...videos.values()]
                  .filter((v) => v.owner_user_id === uid && v.storage_tier === 'paid' && v.status === 'active')
                  .map((v) => ({ id: v.id, r2_object_key: v.r2_object_key }));
                return { results: results as unknown as T[] };
              }
              if (sql.includes('FROM users') && sql.includes("plan = 'grace'")) {
                const now = Number(args[0]);
                const results = [...users.values()]
                  .filter((u) => u.plan === 'grace' && u.plan_expires_at !== null && u.plan_expires_at <= now)
                  .slice(0, 100)
                  .map((u) => ({ id: u.id }));
                return { results: results as unknown as T[] };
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
    FREE_BUCKET: free.bucket,
    PAID_BUCKET: paid.bucket,
  } as WorkerEnv;

  return { env, guides, videos, users, stripeEvents, executedSql, free, paid };
}

function makeGuide(overrides: Partial<GuideRow> & Pick<GuideRow, 'id'>): GuideRow {
  return {
    owner_user_id: null,
    owner_device_hash: 'a'.repeat(64),
    title: 'Guide',
    summary: '',
    step_count: 1,
    storage_tier: 'free',
    manifest_url: `https://api.yarn.test/api/v1/guides/${overrides.id}/assets/manifest.json`,
    thumbnail_url: null,
    r2_prefix: `guides/${overrides.id}`,
    linked_video_id: null,
    status: 'active',
    expires_at: Date.now() + 7 * 24 * 60 * 60 * 1000,
    created_at: Date.now(),
    ...overrides,
  };
}

describe('scheduled worker cleanup', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('paginates R2 deletion for expired free-tier guides without touching sibling prefix or active guides', async () => {
    const { env, guides, free } = createScheduledEnv();
    const now = Date.now();

    guides.set('g1', makeGuide({ id: 'g1', expires_at: now - 1000, status: 'active' }));
    guides.set('g12', makeGuide({ id: 'g12', expires_at: now + 86_400_000, status: 'active' }));

    // 3 objects under guides/g1/ requires 2 pages when pageSize = 2
    free.store.add('guides/g1/manifest.json');
    free.store.add('guides/g1/step-1.png');
    free.store.add('guides/g1/step-2.png');
    // Sibling prefix guides/g12/ must remain completely untouched
    free.store.add('guides/g12/manifest.json');

    await worker.scheduled({} as ScheduledController, env);

    expect(guides.get('g1')?.status).toBe('expired');
    expect(guides.get('g12')?.status).toBe('active');
    expect(free.store.has('guides/g1/manifest.json')).toBe(false);
    expect(free.store.has('guides/g1/step-1.png')).toBe(false);
    expect(free.store.has('guides/g1/step-2.png')).toBe(false);
    expect(free.store.has('guides/g12/manifest.json')).toBe(true);
    expect(free.listCalls.filter((c) => c.prefix === 'guides/g1/').length).toBeGreaterThanOrEqual(2);
  });

  it('cleans up stale uploading guides (>24h) and leaves recent uploading guides (<24h) intact', async () => {
    const { env, guides, free, paid } = createScheduledEnv();
    const now = Date.now();

    guides.set(
      'stale-free',
      makeGuide({
        id: 'stale-free',
        storage_tier: 'free',
        status: 'uploading',
        created_at: now - 25 * 60 * 60 * 1000,
      })
    );
    guides.set(
      'stale-paid',
      makeGuide({
        id: 'stale-paid',
        storage_tier: 'paid',
        status: 'uploading',
        expires_at: null,
        created_at: now - 26 * 60 * 60 * 1000,
      })
    );
    guides.set(
      'recent-up',
      makeGuide({
        id: 'recent-up',
        storage_tier: 'free',
        status: 'uploading',
        created_at: now - 2 * 60 * 60 * 1000,
      })
    );

    free.store.add('guides/stale-free/step-1.png');
    paid.store.add('guides/stale-paid/step-1.png');
    free.store.add('guides/recent-up/step-1.png');

    await worker.scheduled({} as ScheduledController, env);

    expect(guides.get('stale-free')?.status).toBe('expired');
    expect(guides.get('stale-paid')?.status).toBe('expired');
    expect(guides.get('recent-up')?.status).toBe('uploading');
    expect(free.store.has('guides/stale-free/step-1.png')).toBe(false);
    expect(paid.store.has('guides/stale-paid/step-1.png')).toBe(false);
    expect(free.store.has('guides/recent-up/step-1.png')).toBe(true);
  });

  it('leaves active paid guides with expires_at null untouched', async () => {
    const { env, guides, paid } = createScheduledEnv();

    guides.set(
      'paid-active',
      makeGuide({
        id: 'paid-active',
        storage_tier: 'paid',
        status: 'active',
        expires_at: null,
      })
    );
    paid.store.add('guides/paid-active/manifest.json');

    await worker.scheduled({} as ScheduledController, env);

    expect(guides.get('paid-active')?.status).toBe('active');
    expect(paid.store.has('guides/paid-active/manifest.json')).toBe(true);
  });

  it('logs partial R2 delete failure and still finishes remaining cleanup', async () => {
    const { env, guides, free } = createScheduledEnv();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const now = Date.now();

    guides.set('g-fail', makeGuide({ id: 'g-fail', status: 'active', expires_at: now - 1000 }));
    guides.set('g-ok', makeGuide({ id: 'g-ok', status: 'active', expires_at: now - 1000 }));

    free.store.add('guides/g-fail/manifest.json');
    free.store.add('guides/g-fail/step-1.png');
    free.failDeleteKeys.add('guides/g-fail/manifest.json');
    free.store.add('guides/g-ok/manifest.json');

    await worker.scheduled({} as ScheduledController, env);

    expect(errorSpy).toHaveBeenCalled();
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain('cron_guide_r2_delete_failed');
    expect(free.store.has('guides/g-fail/manifest.json')).toBe(true);
    expect(free.store.has('guides/g-fail/step-1.png')).toBe(false);
    expect(free.store.has('guides/g-ok/manifest.json')).toBe(false);
    expect(guides.get('g-fail')?.status).toBe('expired');
    expect(guides.get('g-ok')?.status).toBe('expired');
  });

  it('cleans up paid guides alongside paid videos for grace-period expired users', async () => {
    const { env, guides, videos, users, paid } = createScheduledEnv();
    const now = Date.now();

    users.set('u1', {
      id: 'u1',
      email: 'grace@example.com',
      plan: 'grace',
      stripe_customer_id: null,
      stripe_subscription_id: null,
      storage_used_bytes: 5000,
      plan_expires_at: now - 1000,
      created_at: now - 40 * 86_400_000,
    });

    videos.set('v1', {
      id: 'v1',
      owner_user_id: 'u1',
      owner_device_hash: 'b'.repeat(64),
      title: 'Paid Vid',
      duration_ms: 1000,
      width: 1920,
      height: 1080,
      size_bytes: 2000,
      storage_tier: 'paid',
      media_url: 'https://api.yarn.test/v1.mp4',
      thumbnail_url: null,
      r2_object_key: 'v/v1/tok.mp4',
      transcript_url: null,
      status: 'active',
      expires_at: null,
      created_at: now - 10 * 86_400_000,
    });

    guides.set(
      'gp1',
      makeGuide({
        id: 'gp1',
        owner_user_id: 'u1',
        storage_tier: 'paid',
        status: 'active',
        expires_at: null,
      })
    );

    paid.store.add('v/v1/tok.mp4');
    paid.store.add('v/v1/tok.jpg');
    paid.store.add('v/v1/tok.json');
    paid.store.add('guides/gp1/manifest.json');
    paid.store.add('guides/gp1/step-1.png');

    await worker.scheduled({} as ScheduledController, env);

    expect(users.get('u1')?.plan).toBe('free');
    expect(users.get('u1')?.storage_used_bytes).toBe(0);
    expect(videos.get('v1')?.status).toBe('expired');
    expect(guides.get('gp1')?.status).toBe('expired');
    expect(paid.store.size).toBe(0);
  });

  it('resolveEffectiveUserPlan enforces free in memory without mutating D1 so cron purges PAID_BUCKET', async () => {
    const { env, guides, videos, users, executedSql, paid } = createScheduledEnv();
    const now = Date.now();

    const user: UserRow = {
      id: 'u-grace-leak-check',
      email: 'leak@example.com',
      plan: 'grace',
      stripe_customer_id: 'cus_leak',
      stripe_subscription_id: 'sub_leak',
      storage_used_bytes: 4096,
      plan_expires_at: now - 5_000,
      created_at: now - 60 * 86_400_000,
    };
    users.set(user.id, user);
    videos.set('v-leak', {
      id: 'v-leak',
      owner_user_id: user.id,
      owner_device_hash: 'c'.repeat(64),
      title: 'Paid Video',
      duration_ms: 1000,
      width: 1920,
      height: 1080,
      size_bytes: 4096,
      storage_tier: 'paid',
      media_url: 'https://api.yarn.test/v-leak.mp4',
      thumbnail_url: null,
      r2_object_key: 'v/v-leak/tok.mp4',
      transcript_url: null,
      status: 'active',
      expires_at: null,
      created_at: now - 35 * 86_400_000,
    });
    guides.set(
      'g-leak',
      makeGuide({
        id: 'g-leak',
        owner_user_id: user.id,
        storage_tier: 'paid',
        status: 'active',
        expires_at: null,
      })
    );
    paid.store.add('v/v-leak/tok.mp4');
    paid.store.add('guides/g-leak/manifest.json');

    const effective = await resolveEffectiveUserPlan(env.DB, user, now);
    expect(effective.plan).toBe('free');
    expect(effective.plan_expires_at).toBeNull();
    // D1 row must remain 'grace' and no UPDATE users query executed
    expect(users.get(user.id)?.plan).toBe('grace');
    expect(users.get(user.id)?.storage_used_bytes).toBe(4096);
    expect(executedSql).toHaveLength(0);

    // Subsequent daily cron sees the 'grace' row, purges PAID_BUCKET, resets bytes, and downgrades
    await worker.scheduled({} as ScheduledController, env);
    expect(users.get(user.id)?.plan).toBe('free');
    expect(users.get(user.id)?.storage_used_bytes).toBe(0);
    expect(videos.get('v-leak')?.status).toBe('expired');
    expect(guides.get('g-leak')?.status).toBe('expired');
    expect(paid.store.size).toBe(0);
  });

  it('prunes stripe_events older than 90 days while keeping recent events', async () => {
    const { env, stripeEvents } = createScheduledEnv();
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;

    stripeEvents.set('evt_old', {
      id: 'evt_old',
      type: 'checkout.session.completed',
      processed_at: now - 91 * dayMs,
    });
    stripeEvents.set('evt_recent', {
      id: 'evt_recent',
      type: 'customer.subscription.updated',
      processed_at: now - 10 * dayMs,
    });

    await worker.scheduled({} as ScheduledController, env);

    expect(stripeEvents.has('evt_old')).toBe(false);
    expect(stripeEvents.has('evt_recent')).toBe(true);
  });

  it('expires only the 200 purged stale uploading videos per run so backlogged rows do not leak R2 objects', async () => {
    const { env, videos, free } = createScheduledEnv();
    const staleCreatedAt = Date.now() - 25 * 60 * 60 * 1000;

    for (let i = 0; i < 205; i++) {
      const id = `v-stale-${String(i).padStart(3, '0')}`;
      const key = `v/${id}/tok.mp4`;
      videos.set(id, {
        id,
        owner_user_id: null,
        owner_device_hash: 'd'.repeat(64),
        title: `Stale ${i}`,
        duration_ms: 1000,
        width: 1280,
        height: 720,
        size_bytes: 128,
        storage_tier: 'free',
        media_url: `https://api.yarn.test/${id}.mp4`,
        thumbnail_url: null,
        r2_object_key: key,
        transcript_url: null,
        status: 'uploading',
        expires_at: null,
        created_at: staleCreatedAt,
      });
      free.store.add(key);
    }

    await worker.scheduled({} as ScheduledController, env);

    const expiredCount = [...videos.values()].filter((v) => v.status === 'expired').length;
    const stillUploadingCount = [...videos.values()].filter((v) => v.status === 'uploading').length;
    expect(expiredCount).toBe(200);
    expect(stillUploadingCount).toBe(5);
    expect(free.store.size).toBe(5);

    // Every remaining R2 key belongs strictly to a video still in 'uploading' state
    for (const v of videos.values()) {
      expect(free.store.has(v.r2_object_key!)).toBe(v.status === 'uploading');
    }

    // Second run clears the final 5
    await worker.scheduled({} as ScheduledController, env);
    expect([...videos.values()].filter((v) => v.status === 'expired')).toHaveLength(205);
    expect(free.store.size).toBe(0);
  });
});
