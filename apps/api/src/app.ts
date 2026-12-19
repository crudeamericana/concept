import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { nanoid } from 'nanoid';
import {
  CompleteVideoRequestSchema,
  CreateCommentRequestSchema,
  CreateReactionRequestSchema,
  CreateReportRequestSchema,
  FREE_DEFAULT_EXPIRY_DAYS,
  FREE_MAX_EXPIRY_DAYS,
  FREE_MIN_EXPIRY_DAYS,
  InitVideoRequestSchema,
  PAID_CANCELLATION_GRACE_DAYS,
  RegisterByoRequestSchema,
  RequestMagicLinkSchema,
  TIER_LIMITS,
  VerifyMagicLinkSchema,
  type AllowedReaction,
  type InitVideoResponse,
  type PublicVideoPayload,
  type UploadTarget,
} from '@freeloom/shared';
import {
  authenticateBearerUser,
  formatAccountInfo,
  generateOpaqueToken,
  sendMagicLinkEmail,
  sha256Hex,
} from './auth.js';
import {
  createR2PresignedPutUrl,
  signWorkerUploadToken,
  verifyWorkerUploadToken,
} from './r2Presign.js';
import { MemoryRateLimiter } from './rateLimit.js';
import {
  createStripeCheckoutSession,
  createStripePortalSession,
  verifyStripeWebhookSignature,
} from './stripe.js';
import type { CommentRow, ReactionRow, UserRow, VideoRow, WorkerEnv } from './types.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const DEV_UPLOAD_SECRET_FALLBACK = 'freeloom-dev-upload-secret-change-in-prod';

function parseExpiryDays(raw?: string): number {
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed >= FREE_MIN_EXPIRY_DAYS && parsed <= FREE_MAX_EXPIRY_DAYS) {
    return Math.round(parsed);
  }
  return FREE_DEFAULT_EXPIRY_DAYS;
}

function getDeviceHash(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!/^[a-f0-9]{32,128}$/i.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

function getClientIp(reqHeader: (name: string) => string | undefined): string {
  return (
    reqHeader('cf-connecting-ip') ??
    reqHeader('x-forwarded-for')?.split(',')[0]?.trim() ??
    'local-dev'
  );
}

function getDerivedCompanionKey(
  videoObjectKey: string,
  kind: 'video' | 'thumbnail' | 'transcript'
): string {
  if (kind === 'video') return videoObjectKey;
  if (kind === 'thumbnail') return videoObjectKey.replace(/\.mp4$/, '.jpg');
  return videoObjectKey.replace(/\.mp4$/, '.json');
}

function getBucketForTier(env: WorkerEnv, tier: 'free' | 'paid'): R2Bucket {
  return tier === 'paid' ? env.PAID_BUCKET : env.FREE_BUCKET;
}

function isVideoOwner(
  video: Pick<VideoRow, 'owner_device_hash' | 'owner_user_id'>,
  deviceHash: string | null,
  user: UserRow | null
): boolean {
  if (deviceHash && video.owner_device_hash === deviceHash) return true;
  if (user && video.owner_user_id && video.owner_user_id === user.id) return true;
  return false;
}

async function deleteHostedR2Objects(env: WorkerEnv, video: VideoRow): Promise<void> {
  if ((video.storage_tier !== 'free' && video.storage_tier !== 'paid') || !video.r2_object_key) {
    return;
  }
  const bucket = getBucketForTier(env, video.storage_tier);
  const keys = [
    video.r2_object_key,
    getDerivedCompanionKey(video.r2_object_key, 'thumbnail'),
    getDerivedCompanionKey(video.r2_object_key, 'transcript'),
  ];
  await Promise.all(keys.map((k) => bucket.delete(k).catch(() => undefined)));
}

async function buildUploadTarget(params: {
  env: WorkerEnv;
  requestOrigin: string;
  videoId: string;
  tier: 'free' | 'paid';
  objectKey: string;
  kind: 'video' | 'thumbnail' | 'transcript';
  contentType: string;
}): Promise<UploadTarget> {
  const { env, requestOrigin, videoId, tier, objectKey, kind, contentType } = params;
  const bucketName =
    tier === 'paid'
      ? (env.PAID_BUCKET_NAME ?? 'freeloom-paid')
      : (env.FREE_BUCKET_NAME ?? 'freeloom-free');

  if (env.R2_ACCOUNT_ID && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY) {
    const presigned = await createR2PresignedPutUrl({
      accountId: env.R2_ACCOUNT_ID,
      accessKeyId: env.R2_ACCESS_KEY_ID,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY,
      bucketName,
      objectKey,
      contentType,
      expiresInSeconds: 1800,
    });
    return {
      url: presigned,
      method: 'PUT',
      headers: { 'Content-Type': contentType },
    };
  }

  const secret = env.UPLOAD_SIGNING_SECRET ?? DEV_UPLOAD_SECRET_FALLBACK;
  const token = await signWorkerUploadToken(secret, videoId, kind, Date.now() + 30 * 60 * 1000);
  return {
    url: `${requestOrigin.replace(/\/$/, '')}/api/v1/uploads/${videoId}/${kind}`,
    method: 'PUT',
    headers: {
      'Content-Type': contentType,
      'x-upload-token': token,
    },
  };
}

export function createApp() {
  const app = new Hono<{ Bindings: WorkerEnv }>();
  const limiter = new MemoryRateLimiter();

  app.use('/api/*', cors());

  app.get('/health', (c) => {
    return c.json({ ok: true, service: 'freeloom-api' });
  });

  // ---------------------------------------------------------------------------
  // Phase 5: Optional Email Magic-Link Auth & $10/mo Stripe Paid Hosting
  // ---------------------------------------------------------------------------

  app.post('/api/v1/auth/magic-link', async (c) => {
    const ip = getClientIp((h) => c.req.header(h));
    if (!limiter.check(`magic:${ip}`, 10, 15 * 60 * 1000)) {
      return c.json({ error: 'Too many sign-in requests. Try again shortly.' }, 429);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = RequestMagicLinkSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid email address' }, 400);
    }

    const email = parsed.data.email.toLowerCase();
    const rawToken = generateOpaqueToken(20);
    const tokenHash = await sha256Hex(rawToken);
    const now = Date.now();
    const expiresAt = now + 15 * 60 * 1000;

    await c.env.DB.prepare(
      `INSERT INTO magic_links (token_hash, email, expires_at, used_at, created_at)
       VALUES (?, ?, ?, NULL, ?)`
    )
      .bind(tokenHash, email, expiresAt, now)
      .run();

    const sent = await sendMagicLinkEmail(c.env, email, rawToken);
    const allowDevToken = c.env.ALLOW_DEV_MAGIC_LINK === 'true' || !c.env.RESEND_API_KEY;

    return c.json({
      ok: true,
      emailSent: sent,
      ...(allowDevToken ? { devToken: rawToken } : {}),
    });
  });

  app.post('/api/v1/auth/verify', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = VerifyMagicLinkSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid verification token' }, 400);
    }

    const tokenHash = await sha256Hex(parsed.data.token);
    const now = Date.now();
    const link = await c.env.DB.prepare(
      'SELECT token_hash, email, expires_at, used_at FROM magic_links WHERE token_hash = ?'
    )
      .bind(tokenHash)
      .first<{ token_hash: string; email: string; expires_at: number; used_at: number | null }>();

    if (!link || link.used_at !== null || link.expires_at <= now) {
      return c.json({ error: 'Verification token is invalid or expired' }, 401);
    }

    await c.env.DB.prepare('UPDATE magic_links SET used_at = ? WHERE token_hash = ?')
      .bind(now, tokenHash)
      .run();

    let user = await c.env.DB.prepare('SELECT * FROM users WHERE email = ?')
      .bind(link.email)
      .first<UserRow>();

    if (!user) {
      const userId = `usr_${nanoid(12)}`;
      await c.env.DB.prepare(
        `INSERT INTO users (id, email, plan, stripe_customer_id, stripe_subscription_id, storage_used_bytes, plan_expires_at, created_at)
         VALUES (?, ?, 'free', NULL, NULL, 0, NULL, ?)`
      )
        .bind(userId, link.email, now)
        .run();

      user = {
        id: userId,
        email: link.email,
        plan: 'free',
        stripe_customer_id: null,
        stripe_subscription_id: null,
        storage_used_bytes: 0,
        plan_expires_at: null,
        created_at: now,
      };
    }

    const sessionToken = generateOpaqueToken(32);
    const sessionHash = await sha256Hex(sessionToken);
    const sessionExpiresAt = now + 30 * MS_PER_DAY;
    await c.env.DB.prepare(
      `INSERT INTO sessions (token_hash, user_id, expires_at, created_at)
       VALUES (?, ?, ?, ?)`
    )
      .bind(sessionHash, user.id, sessionExpiresAt, now)
      .run();

    return c.json({
      sessionToken,
      user: formatAccountInfo(user),
    });
  });

  app.get('/api/v1/auth/me', async (c) => {
    const user = await authenticateBearerUser(c.env.DB, c.req.header('authorization'));
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    return c.json(formatAccountInfo(user));
  });

  app.post('/api/v1/billing/checkout', async (c) => {
    const user = await authenticateBearerUser(c.env.DB, c.req.header('authorization'));
    if (!user) return c.json({ error: 'Sign in first to subscribe to Paid Hosting ($10/mo)' }, 401);

    if (!c.env.STRIPE_SECRET_KEY || !c.env.STRIPE_PRICE_ID_PAID_10) {
      return c.json({ error: 'Stripe billing is not configured on this server' }, 503);
    }

    const webBase = (c.env.PUBLIC_WEB_BASE_URL ?? 'https://v.freeloom.example').replace(/\/$/, '');
    const session = await createStripeCheckoutSession({
      stripeSecretKey: c.env.STRIPE_SECRET_KEY,
      priceId: c.env.STRIPE_PRICE_ID_PAID_10,
      userId: user.id,
      email: user.email,
      customerId: user.stripe_customer_id,
      successUrl: `${webBase}/?billing=success`,
      cancelUrl: `${webBase}/?billing=canceled`,
    });

    return c.json(session);
  });

  app.post('/api/v1/billing/portal', async (c) => {
    const user = await authenticateBearerUser(c.env.DB, c.req.header('authorization'));
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    if (!user.stripe_customer_id) {
      return c.json({ error: 'No active Stripe billing profile found for this account' }, 400);
    }
    if (!c.env.STRIPE_SECRET_KEY) {
      return c.json({ error: 'Stripe billing is not configured on this server' }, 503);
    }

    const webBase = (c.env.PUBLIC_WEB_BASE_URL ?? 'https://v.freeloom.example').replace(/\/$/, '');
    const portal = await createStripePortalSession({
      stripeSecretKey: c.env.STRIPE_SECRET_KEY,
      customerId: user.stripe_customer_id,
      returnUrl: webBase,
    });
    return c.json(portal);
  });

  app.post('/api/v1/webhooks/stripe', async (c) => {
    if (!c.env.STRIPE_WEBHOOK_SECRET) {
      return c.json({ error: 'Stripe webhook secret not configured' }, 503);
    }

    const rawBody = await c.req.text();
    const sigOk = await verifyStripeWebhookSignature(
      rawBody,
      c.req.header('stripe-signature'),
      c.env.STRIPE_WEBHOOK_SECRET
    );
    if (!sigOk) {
      return c.json({ error: 'Invalid Stripe signature' }, 400);
    }

    const event = JSON.parse(rawBody) as {
      type?: string;
      data?: {
        object?: {
          client_reference_id?: string;
          customer?: string;
          subscription?: string;
          id?: string;
          status?: string;
          metadata?: { user_id?: string };
        };
      };
    };

    const obj = event.data?.object;
    if (!obj) return c.json({ received: true });

    if (event.type === 'checkout.session.completed') {
      const userId = obj.metadata?.user_id ?? obj.client_reference_id;
      if (userId) {
        await c.env.DB.prepare(
          `UPDATE users
           SET plan = 'paid', stripe_customer_id = ?, stripe_subscription_id = ?, plan_expires_at = NULL
           WHERE id = ?`
        )
          .bind(obj.customer ?? null, obj.subscription ?? null, userId)
          .run();
      }
    } else if (event.type === 'customer.subscription.deleted') {
      // Generous 30-day grace period so users can resubscribe or migrate links to BYO
      const graceEndsAt = Date.now() + PAID_CANCELLATION_GRACE_DAYS * MS_PER_DAY;
      const customerId = obj.customer ?? null;
      const subId = obj.id ?? null;
      if (customerId || subId) {
        await c.env.DB.prepare(
          `UPDATE users
           SET plan = 'grace', plan_expires_at = ?
           WHERE stripe_customer_id = ? OR stripe_subscription_id = ?`
        )
          .bind(graceEndsAt, customerId, subId)
          .run();
      }
    } else if (event.type === 'customer.subscription.updated') {
      const customerId = obj.customer ?? null;
      const status = obj.status ?? '';
      if (customerId && (status === 'active' || status === 'trialing')) {
        await c.env.DB.prepare(
          `UPDATE users SET plan = 'paid', plan_expires_at = NULL WHERE stripe_customer_id = ?`
        )
          .bind(customerId)
          .run();
      } else if (customerId && (status === 'canceled' || status === 'unpaid')) {
        const graceEndsAt = Date.now() + PAID_CANCELLATION_GRACE_DAYS * MS_PER_DAY;
        await c.env.DB.prepare(
          `UPDATE users SET plan = 'grace', plan_expires_at = ? WHERE stripe_customer_id = ?`
        )
          .bind(graceEndsAt, customerId)
          .run();
      }
    }

    return c.json({ received: true });
  });

  // ---------------------------------------------------------------------------
  // Video Init, Upload, Complete, Delete & Link-Preserving BYO Migration
  // ---------------------------------------------------------------------------

  app.post('/api/v1/videos/init', async (c) => {
    const deviceHash = getDeviceHash(c.req.header('x-device-hash'));
    if (!deviceHash) {
      return c.json({ error: 'Missing or invalid x-device-hash header' }, 400);
    }

    const ip = getClientIp((h) => c.req.header(h));
    if (!limiter.check(`init:${ip}:${deviceHash}`, 20, 60 * 60 * 1000)) {
      return c.json({ error: 'Upload rate limit exceeded. Try again later.' }, 429);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = InitVideoRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 400);
    }

    const data = parsed.data;
    const authUser = await authenticateBearerUser(c.env.DB, c.req.header('authorization'));

    if (data.storageTier === 'paid') {
      if (!authUser) {
        return c.json({ error: 'Sign in to use $10/mo Paid Hosting' }, 401);
      }
      if (authUser.plan !== 'paid') {
        return c.json(
          { error: 'An active $10/mo Paid Hosting subscription is required for permanent 2K uploads' },
          402
        );
      }
      if (authUser.storage_used_bytes + data.sizeBytes > TIER_LIMITS.paid.accountSoftCapBytes) {
        return c.json(
          {
            error:
              'Account fair-use cap (250 GB) reached. Delete old hosted videos or connect BYO storage for unlimited archival hosting.',
          },
          413
        );
      }
    }

    const now = Date.now();
    const expiryDays = parseExpiryDays(c.env.FREE_EXPIRY_DAYS);
    const expiresAt = data.storageTier === 'free' ? now + expiryDays * MS_PER_DAY : null;
    const videoId = data.existingVideoId ?? nanoid(10);
    const randomToken = nanoid(12);
    const objectKey = `v/${videoId}/${randomToken}.mp4`;
    const thumbKey = getDerivedCompanionKey(objectKey, 'thumbnail');
    const transcriptKey = getDerivedCompanionKey(objectKey, 'transcript');

    const requestOrigin = new URL(c.req.url).origin;
    const webBase = (c.env.PUBLIC_WEB_BASE_URL ?? 'https://v.freeloom.example').replace(/\/$/, '');
    const mediaBase = (
      data.storageTier === 'paid'
        ? (c.env.PAID_MEDIA_BASE_URL ?? `${requestOrigin}/api/v1/media/paid`)
        : (c.env.FREE_MEDIA_BASE_URL ?? `${requestOrigin}/api/v1/media/free`)
    ).replace(/\/$/, '');

    const mediaUrl = `${mediaBase}/${objectKey}`;
    const thumbnailUrl = `${mediaBase}/${thumbKey}`;
    const transcriptUrl = data.hasTranscript ? `${mediaBase}/${transcriptKey}` : null;

    if (data.existingVideoId) {
      const existing = await c.env.DB.prepare('SELECT * FROM videos WHERE id = ?')
        .bind(data.existingVideoId)
        .first<VideoRow>();

      if (!existing || !isVideoOwner(existing, deviceHash, authUser)) {
        return c.json({ error: 'Cannot restore or upgrade video not owned by this device/account' }, 403);
      }

      // Clean up old hosted objects if moving tiers or re-uploading
      await deleteHostedR2Objects(c.env, existing);
      if (existing.storage_tier === 'paid' && existing.owner_user_id && existing.status === 'active') {
        await c.env.DB.prepare(
          'UPDATE users SET storage_used_bytes = MAX(0, storage_used_bytes - ?) WHERE id = ?'
        )
          .bind(existing.size_bytes, existing.owner_user_id)
          .run();
      }

      await c.env.DB.prepare(
        `UPDATE videos
         SET owner_user_id = ?, title = ?, duration_ms = ?, width = ?, height = ?, size_bytes = ?,
             storage_tier = ?, media_url = ?, thumbnail_url = ?, r2_object_key = ?,
             transcript_url = ?, status = 'uploading', expires_at = ?
         WHERE id = ?`
      )
        .bind(
          authUser?.id ?? existing.owner_user_id,
          data.title,
          data.durationMs,
          data.width,
          data.height,
          data.sizeBytes,
          data.storageTier,
          mediaUrl,
          thumbnailUrl,
          objectKey,
          transcriptUrl,
          expiresAt,
          videoId
        )
        .run();
    } else {
      await c.env.DB.prepare(
        `INSERT INTO videos (
          id, owner_user_id, owner_device_hash, title, duration_ms, width, height, size_bytes,
          storage_tier, media_url, thumbnail_url, r2_object_key, transcript_url, status, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'uploading', ?, ?)`
      )
        .bind(
          videoId,
          authUser?.id ?? null,
          deviceHash,
          data.title,
          data.durationMs,
          data.width,
          data.height,
          data.sizeBytes,
          data.storageTier,
          mediaUrl,
          thumbnailUrl,
          objectKey,
          transcriptUrl,
          expiresAt,
          now
        )
        .run();
    }

    const [videoTarget, thumbnailTarget, transcriptTarget] = await Promise.all([
      buildUploadTarget({
        env: c.env,
        requestOrigin,
        videoId,
        tier: data.storageTier,
        objectKey,
        kind: 'video',
        contentType: 'video/mp4',
      }),
      buildUploadTarget({
        env: c.env,
        requestOrigin,
        videoId,
        tier: data.storageTier,
        objectKey: thumbKey,
        kind: 'thumbnail',
        contentType: 'image/jpeg',
      }),
      data.hasTranscript
        ? buildUploadTarget({
            env: c.env,
            requestOrigin,
            videoId,
            tier: data.storageTier,
            objectKey: transcriptKey,
            kind: 'transcript',
            contentType: 'application/json',
          })
        : Promise.resolve(null),
    ]);

    const response: InitVideoResponse = {
      id: videoId,
      shareUrl: `${webBase}/${videoId}`,
      status: 'uploading',
      expiresAt,
      objectKey,
      mediaUrl,
      thumbnailUrl,
      transcriptUrl,
      uploadTargets: {
        video: videoTarget,
        thumbnail: thumbnailTarget,
        transcript: transcriptTarget,
      },
    };

    return c.json(response, 201);
  });

  app.put('/api/v1/uploads/:id/:kind', async (c) => {
    const id = c.req.param('id');
    const kind = c.req.param('kind');
    if (kind !== 'video' && kind !== 'thumbnail' && kind !== 'transcript') {
      return c.json({ error: 'Invalid upload kind' }, 400);
    }

    const secret = c.env.UPLOAD_SIGNING_SECRET ?? DEV_UPLOAD_SECRET_FALLBACK;
    const tokenOk = await verifyWorkerUploadToken(secret, id, kind, c.req.header('x-upload-token'));
    if (!tokenOk) {
      return c.json({ error: 'Invalid or expired upload token' }, 401);
    }

    const row = await c.env.DB.prepare('SELECT * FROM videos WHERE id = ?')
      .bind(id)
      .first<VideoRow>();
    if (!row || !row.r2_object_key || (row.storage_tier !== 'free' && row.storage_tier !== 'paid')) {
      return c.json({ error: 'Upload session not found' }, 404);
    }

    const payload = await c.req.arrayBuffer();
    const maxBytes =
      kind === 'video'
        ? TIER_LIMITS[row.storage_tier].maxFileSizeBytes
        : kind === 'thumbnail'
          ? 2 * 1024 * 1024
          : 5 * 1024 * 1024;
    if (payload.byteLength === 0 || payload.byteLength > maxBytes) {
      return c.json({ error: 'Uploaded object size out of bounds' }, 413);
    }

    const bucket = getBucketForTier(c.env, row.storage_tier);
    const key = getDerivedCompanionKey(row.r2_object_key, kind);
    const contentType =
      kind === 'video' ? 'video/mp4' : kind === 'thumbnail' ? 'image/jpeg' : 'application/json';

    await bucket.put(key, payload, { httpMetadata: { contentType } });
    return c.json({ ok: true, key, sizeBytes: payload.byteLength });
  });

  app.post('/api/v1/videos/:id/complete', async (c) => {
    const deviceHash = getDeviceHash(c.req.header('x-device-hash'));
    const authUser = await authenticateBearerUser(c.env.DB, c.req.header('authorization'));
    if (!deviceHash && !authUser) {
      return c.json({ error: 'Missing ownership header' }, 400);
    }

    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    const parsed = CompleteVideoRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 400);
    }

    const row = await c.env.DB.prepare('SELECT * FROM videos WHERE id = ?')
      .bind(id)
      .first<VideoRow>();
    if (!row || row.status === 'deleted') {
      return c.json({ error: 'Video not found' }, 404);
    }
    if (!isVideoOwner(row, deviceHash, authUser)) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    if (row.storage_tier === 'byo' || !row.r2_object_key) {
      return c.json({ error: 'BYO videos do not use hosted R2 completion' }, 400);
    }

    const bucket = getBucketForTier(c.env, row.storage_tier);
    const head = await bucket.head(row.r2_object_key);
    if (!head) {
      return c.json({ error: 'Uploaded video object not found in R2' }, 400);
    }

    const tierMaxBytes = TIER_LIMITS[row.storage_tier].maxFileSizeBytes;
    if (head.size > tierMaxBytes) {
      await bucket.delete(row.r2_object_key);
      await c.env.DB.prepare("UPDATE videos SET status = 'deleted' WHERE id = ?").bind(id).run();
      return c.json(
        {
          error: `Uploaded file (${head.size} bytes) exceeds ${row.storage_tier} tier limit (${tierMaxBytes} bytes) and was purged.`,
        },
        413
      );
    }

    const thumbUrl = parsed.data.hasThumbnail ? row.thumbnail_url : null;
    const transcriptUrl = parsed.data.hasTranscript ? row.transcript_url : null;

    await c.env.DB.prepare(
      `UPDATE videos
       SET status = 'active', size_bytes = ?, thumbnail_url = ?, transcript_url = ?
       WHERE id = ?`
    )
      .bind(head.size, thumbUrl, transcriptUrl, id)
      .run();

    if (row.storage_tier === 'paid' && row.owner_user_id) {
      await c.env.DB.prepare(
        'UPDATE users SET storage_used_bytes = storage_used_bytes + ? WHERE id = ?'
      )
        .bind(head.size, row.owner_user_id)
        .run();
    }

    const webBase = (c.env.PUBLIC_WEB_BASE_URL ?? 'https://v.freeloom.example').replace(/\/$/, '');
    return c.json({
      id,
      status: 'active',
      sizeBytes: head.size,
      shareUrl: `${webBase}/${id}`,
      mediaUrl: row.media_url,
      thumbnailUrl: thumbUrl,
      transcriptUrl,
      expiresAt: row.expires_at,
    });
  });

  app.delete('/api/v1/videos/:id', async (c) => {
    const deviceHash = getDeviceHash(c.req.header('x-device-hash'));
    const authUser = await authenticateBearerUser(c.env.DB, c.req.header('authorization'));
    if (!deviceHash && !authUser) {
      return c.json({ error: 'Missing ownership header' }, 400);
    }

    const id = c.req.param('id');
    const row = await c.env.DB.prepare('SELECT * FROM videos WHERE id = ?')
      .bind(id)
      .first<VideoRow>();

    if (!row || row.status === 'deleted') {
      return c.json({ error: 'Video not found' }, 404);
    }
    if (!isVideoOwner(row, deviceHash, authUser)) {
      return c.json({ error: 'Forbidden' }, 403);
    }

    await deleteHostedR2Objects(c.env, row);
    await c.env.DB.prepare("UPDATE videos SET status = 'deleted' WHERE id = ?").bind(id).run();

    if (row.storage_tier === 'paid' && row.owner_user_id && row.status === 'active') {
      await c.env.DB.prepare(
        'UPDATE users SET storage_used_bytes = MAX(0, storage_used_bytes - ?) WHERE id = ?'
      )
        .bind(row.size_bytes, row.owner_user_id)
        .run();
    }

    return c.json({ ok: true, id, status: 'deleted' });
  });

  app.get('/api/v1/media/:tier/*', async (c) => {
    const tier = c.req.param('tier');
    if (tier !== 'free' && tier !== 'paid') {
      return c.json({ error: 'Invalid media tier' }, 400);
    }
    const prefix = `/api/v1/media/${tier}/`;
    const pathname = new URL(c.req.url).pathname;
    const objectKey = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : '';
    if (!objectKey || objectKey.includes('..')) {
      return c.json({ error: 'Invalid object key' }, 400);
    }

    const bucket = getBucketForTier(c.env, tier);
    const obj = await bucket.get(objectKey);
    if (!obj) {
      return c.json({ error: 'Media object not found' }, 404);
    }

    const headers = new Headers();
    headers.set('Content-Type', obj.httpMetadata?.contentType ?? 'application/octet-stream');
    headers.set('Cache-Control', 'public, max-age=31536000, immutable');
    headers.set('Accept-Ranges', 'bytes');
    headers.set('X-Robots-Tag', 'noindex, nofollow');
    return new Response(obj.body, { status: 200, headers });
  });

  app.post('/api/v1/videos/register-byo', async (c) => {
    const deviceHash = getDeviceHash(c.req.header('x-device-hash'));
    if (!deviceHash) {
      return c.json({ error: 'Missing or invalid x-device-hash header' }, 400);
    }

    const authUser = await authenticateBearerUser(c.env.DB, c.req.header('authorization'));
    const body = await c.req.json().catch(() => null);
    const parsed = RegisterByoRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 400);
    }

    const data = parsed.data;
    const now = Date.now();
    const videoId = data.existingVideoId ?? nanoid(10);
    const webBase = (c.env.PUBLIC_WEB_BASE_URL ?? 'https://v.freeloom.example').replace(/\/$/, '');

    if (data.existingVideoId) {
      const existing = await c.env.DB.prepare('SELECT * FROM videos WHERE id = ?')
        .bind(data.existingVideoId)
        .first<VideoRow>();

      if (!existing || !isVideoOwner(existing, deviceHash, authUser)) {
        return c.json({ error: 'Cannot migrate video not owned by this device/account' }, 403);
      }

      // Free hosted R2 objects & reclaim paid storage quota when migrating to BYO
      await deleteHostedR2Objects(c.env, existing);
      if (existing.storage_tier === 'paid' && existing.owner_user_id && existing.status === 'active') {
        await c.env.DB.prepare(
          'UPDATE users SET storage_used_bytes = MAX(0, storage_used_bytes - ?) WHERE id = ?'
        )
          .bind(existing.size_bytes, existing.owner_user_id)
          .run();
      }

      await c.env.DB.prepare(
        `UPDATE videos
         SET title = ?, duration_ms = ?, width = ?, height = ?, size_bytes = ?,
             storage_tier = 'byo', media_url = ?, thumbnail_url = ?, r2_object_key = NULL,
             transcript_url = ?, status = 'active', expires_at = NULL
         WHERE id = ?`
      )
        .bind(
          data.title,
          data.durationMs,
          data.width,
          data.height,
          data.sizeBytes,
          data.mediaUrl,
          data.thumbnailUrl ?? null,
          data.transcriptUrl ?? null,
          videoId
        )
        .run();

      return c.json(
        {
          id: videoId,
          shareUrl: `${webBase}/${videoId}`,
          status: 'active',
          storageTier: 'byo',
          expiresAt: null,
          migrated: true,
        },
        200
      );
    }

    await c.env.DB.prepare(
      `INSERT INTO videos (
        id, owner_user_id, owner_device_hash, title, duration_ms, width, height, size_bytes,
        storage_tier, media_url, thumbnail_url, r2_object_key, transcript_url, status, expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'byo', ?, ?, NULL, ?, 'active', NULL, ?)`
    )
      .bind(
        videoId,
        authUser?.id ?? null,
        deviceHash,
        data.title,
        data.durationMs,
        data.width,
        data.height,
        data.sizeBytes,
        data.mediaUrl,
        data.thumbnailUrl ?? null,
        data.transcriptUrl ?? null,
        now
      )
      .run();

    return c.json(
      {
        id: videoId,
        shareUrl: `${webBase}/${videoId}`,
        status: 'active',
        storageTier: 'byo',
        expiresAt: null,
      },
      201
    );
  });

  app.get('/api/v1/videos/:id', async (c) => {
    c.header('X-Robots-Tag', 'noindex, nofollow');
    const id = c.req.param('id');

    const row = await c.env.DB.prepare('SELECT * FROM videos WHERE id = ?')
      .bind(id)
      .first<VideoRow>();

    if (!row || row.status === 'deleted') {
      return c.json({ error: 'Video not found' }, 404);
    }

    const now = Date.now();
    const effectiveStatus =
      row.status === 'active' && row.expires_at !== null && row.expires_at <= now
        ? 'expired'
        : row.status;

    const commentsRes = await c.env.DB.prepare(
      'SELECT * FROM comments WHERE video_id = ? ORDER BY created_at ASC LIMIT 200'
    )
      .bind(id)
      .all<CommentRow>();

    const reactionsRes = await c.env.DB.prepare(
      'SELECT * FROM reactions WHERE video_id = ? ORDER BY timestamp_ms ASC LIMIT 500'
    )
      .bind(id)
      .all<ReactionRow>();

    const payload: PublicVideoPayload = {
      id: row.id,
      title: row.title,
      durationMs: row.duration_ms,
      width: row.width,
      height: row.height,
      sizeBytes: row.size_bytes,
      storageTier: row.storage_tier,
      mediaUrl: effectiveStatus === 'active' ? row.media_url : null,
      thumbnailUrl: effectiveStatus === 'expired' ? null : row.thumbnail_url,
      transcriptUrl: effectiveStatus === 'active' ? row.transcript_url : null,
      status: effectiveStatus,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      comments: (commentsRes.results ?? []).map((cm) => ({
        id: cm.id,
        videoId: cm.video_id,
        parentId: cm.parent_id,
        authorName: cm.author_name,
        timestampMs: cm.timestamp_ms,
        body: cm.body,
        createdAt: cm.created_at,
      })),
      reactions: (reactionsRes.results ?? []).map((rx) => ({
        id: rx.id,
        videoId: rx.video_id,
        emoji: rx.emoji as AllowedReaction,
        timestampMs: rx.timestamp_ms,
        createdAt: rx.created_at,
      })),
    };

    return c.json(payload);
  });

  app.post('/api/v1/videos/:id/comments', async (c) => {
    const ip = getClientIp((h) => c.req.header(h));
    if (!limiter.check(`comment:${ip}`, 30, 10 * 60 * 1000)) {
      return c.json({ error: 'Too many comments. Please wait a moment.' }, 429);
    }

    const id = c.req.param('id');
    const body = await c.req.json().catch(() => null);
    const parsed = CreateCommentRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 400);
    }

    const video = await c.env.DB.prepare('SELECT id, status FROM videos WHERE id = ?')
      .bind(id)
      .first<{ id: string; status: string }>();

    if (!video || video.status === 'deleted' || video.status === 'expired') {
      return c.json({ error: 'Video unavailable for comments' }, 404);
    }

    const commentId = nanoid(12);
    const now = Date.now();
    await c.env.DB.prepare(
      `INSERT INTO comments (id, video_id, parent_id, author_name, timestamp_ms, body, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        commentId,
        id,
        parsed.data.parentId ?? null,
        parsed.data.authorName,
        parsed.data.timestampMs ?? null,
        parsed.data.body,
        now
      )
      .run();

    return c.json(
      {
        id: commentId,
        videoId: id,
        parentId: parsed.data.parentId ?? null,
        authorName: parsed.data.authorName,
        timestampMs: parsed.data.timestampMs ?? null,
        body: parsed.data.body,
        createdAt: now,
      },
      201
    );
  });

  app.delete('/api/v1/videos/:id/comments/:commentId', async (c) => {
    const deviceHash = getDeviceHash(c.req.header('x-device-hash'));
    const authUser = await authenticateBearerUser(c.env.DB, c.req.header('authorization'));
    if (!deviceHash && !authUser) {
      return c.json({ error: 'Missing ownership header' }, 400);
    }

    const id = c.req.param('id');
    const commentId = c.req.param('commentId');

    const video = await c.env.DB.prepare(
      'SELECT id, owner_device_hash, owner_user_id FROM videos WHERE id = ?'
    )
      .bind(id)
      .first<Pick<VideoRow, 'id' | 'owner_device_hash' | 'owner_user_id'>>();
    if (!video) return c.json({ error: 'Video not found' }, 404);
    if (!isVideoOwner(video, deviceHash, authUser)) return c.json({ error: 'Forbidden' }, 403);

    await c.env.DB.prepare('DELETE FROM comments WHERE id = ? AND video_id = ?')
      .bind(commentId, id)
      .run();

    return c.json({ ok: true, id: commentId });
  });

  app.post('/api/v1/videos/:id/reactions', async (c) => {
    const ip = getClientIp((h) => c.req.header(h));
    if (!limiter.check(`reaction:${ip}`, 60, 5 * 60 * 1000)) {
      return c.json({ error: 'Too many reactions. Please slow down.' }, 429);
    }

    const id = c.req.param('id');
    const body = await c.req.json().catch(() => null);
    const parsed = CreateReactionRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 400);
    }

    const video = await c.env.DB.prepare('SELECT id, status FROM videos WHERE id = ?')
      .bind(id)
      .first<{ id: string; status: string }>();

    if (!video || video.status === 'deleted' || video.status === 'expired') {
      return c.json({ error: 'Video unavailable for reactions' }, 404);
    }

    const reactionId = nanoid(12);
    const now = Date.now();

    await c.env.DB.prepare(
      `INSERT INTO reactions (id, video_id, emoji, timestamp_ms, viewer_fingerprint, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(reactionId, id, parsed.data.emoji, parsed.data.timestampMs, ip, now)
      .run();

    return c.json(
      {
        id: reactionId,
        videoId: id,
        emoji: parsed.data.emoji,
        timestampMs: parsed.data.timestampMs,
        createdAt: now,
      },
      201
    );
  });

  app.post('/api/v1/videos/:id/report', async (c) => {
    const ip = getClientIp((h) => c.req.header(h));
    if (!limiter.check(`report:${ip}`, 10, 60 * 60 * 1000)) {
      return c.json({ error: 'Report rate limit exceeded.' }, 429);
    }

    const id = c.req.param('id');
    const body = await c.req.json().catch(() => null);
    const parsed = CreateReportRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 400);
    }

    const video = await c.env.DB.prepare('SELECT id FROM videos WHERE id = ?')
      .bind(id)
      .first<{ id: string }>();
    if (!video) {
      return c.json({ error: 'Video not found' }, 404);
    }

    const reportId = nanoid(12);
    const now = Date.now();
    await c.env.DB.prepare(
      `INSERT INTO reports (id, video_id, reason, details, reporter_fingerprint, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(reportId, id, parsed.data.reason, parsed.data.details ?? null, ip, now)
      .run();

    return c.json({ ok: true, id: reportId }, 201);
  });

  return app;
}
