import { createApp } from './app.js';
import type { WorkerEnv } from './types.js';

const app = createApp();

export default {
  fetch: app.fetch,

  async scheduled(_controller: ScheduledController, env: WorkerEnv): Promise<void> {
    const now = Date.now();
    const staleUploadCutoff = now - 24 * 60 * 60 * 1000;

    // Mark expired free-tier videos whose R2 lifecycle TTL has elapsed
    await env.DB.prepare(
      `UPDATE videos
       SET status = 'expired'
       WHERE storage_tier = 'free' AND status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?`
    )
      .bind(now)
      .run();

    // Mark abandoned uploads (>24h) as expired (R2 lifecycle aborts incomplete multipart parts)
    await env.DB.prepare(
      `UPDATE videos
       SET status = 'expired'
       WHERE status = 'uploading' AND created_at <= ?`
    )
      .bind(staleUploadCutoff)
      .run();
  },
};
