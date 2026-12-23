import { createApp } from './app.js';
import { deleteR2Prefix } from './guidesRoutes.js';
import type { GuideRow, VideoRow, WorkerEnv } from './types.js';

const app = createApp();

function companionKeysForVideo(videoObjectKey: string): string[] {
  return [
    videoObjectKey,
    videoObjectKey.replace(/\.mp4$/, '.jpg'),
    videoObjectKey.replace(/\.mp4$/, '.json'),
  ];
}

export default {
  fetch: app.fetch,

  async scheduled(_controller: ScheduledController, env: WorkerEnv): Promise<void> {
    const now = Date.now();
    const staleUploadCutoff = now - 24 * 60 * 60 * 1000;

    // 1. Mark expired free-tier videos whose R2 lifecycle TTL has elapsed
    await env.DB.prepare(
      `UPDATE videos
       SET status = 'expired'
       WHERE storage_tier = 'free' AND status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?`
    )
      .bind(now)
      .run();

    // 1b. Purge R2 objects and mark expired free-tier active guides
    const expiredFreeGuides = await env.DB.prepare(
      `SELECT id, storage_tier, r2_prefix
       FROM guides
       WHERE storage_tier = 'free' AND status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?
       LIMIT 200`
    )
      .bind(now)
      .all<Pick<GuideRow, 'id' | 'storage_tier' | 'r2_prefix'>>();

    for (const g of expiredFreeGuides.results ?? []) {
      await deleteR2Prefix(
        env.FREE_BUCKET,
        g.r2_prefix ?? `guides/${g.id}`,
        'cron_guide_r2_delete_failed'
      );
      await env.DB.prepare(
        `UPDATE guides SET status = 'expired' WHERE id = ? AND status = 'active'`
      )
        .bind(g.id)
        .run();
    }

    // 2. Purge R2 objects for abandoned single-part uploads (>24h) before marking expired
    const staleUploads = await env.DB.prepare(
      `SELECT id, storage_tier, r2_object_key
       FROM videos
       WHERE status = 'uploading' AND created_at <= ?
       LIMIT 200`
    )
      .bind(staleUploadCutoff)
      .all<Pick<VideoRow, 'id' | 'storage_tier' | 'r2_object_key'>>();

    for (const row of staleUploads.results ?? []) {
      if (row.r2_object_key && (row.storage_tier === 'free' || row.storage_tier === 'paid')) {
        const bucket = row.storage_tier === 'paid' ? env.PAID_BUCKET : env.FREE_BUCKET;
        await Promise.all(
          companionKeysForVideo(row.r2_object_key).map((k) =>
            bucket.delete(k).catch((err) => {
              console.error(JSON.stringify({ event: 'cron_r2_delete_failed', key: k, err: String(err) }));
            })
          )
        );
      }
    }

    await env.DB.prepare(
      `UPDATE videos
       SET status = 'expired'
       WHERE status = 'uploading' AND created_at <= ?`
    )
      .bind(staleUploadCutoff)
      .run();

    // 2b. Purge R2 objects for stale uploading guides (>24h) before marking expired
    const staleGuides = await env.DB.prepare(
      `SELECT id, storage_tier, r2_prefix
       FROM guides
       WHERE status = 'uploading' AND created_at <= ?
       LIMIT 200`
    )
      .bind(staleUploadCutoff)
      .all<Pick<GuideRow, 'id' | 'storage_tier' | 'r2_prefix'>>();

    for (const g of staleGuides.results ?? []) {
      if (g.storage_tier === 'free' || g.storage_tier === 'paid') {
        const bucket = g.storage_tier === 'paid' ? env.PAID_BUCKET : env.FREE_BUCKET;
        await deleteR2Prefix(
          bucket,
          g.r2_prefix ?? `guides/${g.id}`,
          'cron_guide_r2_delete_failed'
        );
      }
      await env.DB.prepare(
        `UPDATE guides SET status = 'expired' WHERE id = ? AND status = 'uploading'`
      )
        .bind(g.id)
        .run();
    }

    // 3. Downgrade elapsed 30-day grace-period users and clean up their expired paid objects
    const expiredGraceUsers = await env.DB.prepare(
      `SELECT id FROM users
       WHERE plan = 'grace' AND plan_expires_at IS NOT NULL AND plan_expires_at <= ?
       LIMIT 100`
    )
      .bind(now)
      .all<{ id: string }>();

    for (const u of expiredGraceUsers.results ?? []) {
      const paidVideos = await env.DB.prepare(
        `SELECT id, r2_object_key FROM videos
         WHERE owner_user_id = ? AND storage_tier = 'paid' AND status = 'active'`
      )
        .bind(u.id)
        .all<Pick<VideoRow, 'id' | 'r2_object_key'>>();

      for (const v of paidVideos.results ?? []) {
        if (v.r2_object_key) {
          await Promise.all(
            companionKeysForVideo(v.r2_object_key).map((k) =>
              env.PAID_BUCKET.delete(k).catch((err) => {
                console.error(JSON.stringify({ event: 'cron_paid_r2_delete_failed', key: k, err: String(err) }));
              })
            )
          );
        }
      }

      await env.DB.prepare(
        `UPDATE videos SET status = 'expired' WHERE owner_user_id = ? AND storage_tier = 'paid' AND status = 'active'`
      )
        .bind(u.id)
        .run();

      const paidGuides = await env.DB.prepare(
        `SELECT id, r2_prefix FROM guides
         WHERE owner_user_id = ? AND storage_tier = 'paid' AND status = 'active'`
      )
        .bind(u.id)
        .all<Pick<GuideRow, 'id' | 'r2_prefix'>>();

      for (const g of paidGuides.results ?? []) {
        await deleteR2Prefix(
          env.PAID_BUCKET,
          g.r2_prefix ?? `guides/${g.id}`,
          'cron_paid_guide_r2_delete_failed'
        );
      }

      await env.DB.prepare(
        `UPDATE guides SET status = 'expired' WHERE owner_user_id = ? AND storage_tier = 'paid' AND status = 'active'`
      )
        .bind(u.id)
        .run();

      await env.DB.prepare(
        `UPDATE users SET plan = 'free', plan_expires_at = NULL, storage_used_bytes = 0
         WHERE id = ? AND plan = 'grace' AND plan_expires_at IS NOT NULL AND plan_expires_at <= ?`
      )
        .bind(u.id, now)
        .run();
    }

    // 4. Prune expired magic links, expired sessions, and old Stripe event records so D1 tables stay lean
    const stripeEventCutoff = now - 90 * 24 * 60 * 60 * 1000;
    await env.DB.prepare('DELETE FROM magic_links WHERE expires_at <= ? OR used_at IS NOT NULL')
      .bind(now)
      .run();
    await env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now).run();
    await env.DB.prepare('DELETE FROM stripe_events WHERE processed_at < ?')
      .bind(stripeEventCutoff)
      .run();
  },
};
