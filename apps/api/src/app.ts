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
} from '@yarn/shared';
import {
  authenticateBearerUser,
  formatAccountInfo,
  generateOpaqueToken,
  resolveEffectiveUserPlan,
  sendMagicLinkEmail,
  sha256Hex,
} from './auth.js';
import { registerGuideRoutes } from './guidesRoutes.js';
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
const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024;
const MAX_TRANSCRIPT_BYTES = 5 * 1024 * 1024;
const MAX_STRIPE_WEBHOOK_BYTES = 1024 * 1024;

export function parseExpiryDays(raw?: string): number {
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
  const cfIp = reqHeader('cf-connecting-ip')?.trim();
  if (cfIp) return cfIp;
  const xff = reqHeader('x-forwarded-for')?.split(',')[0]?.trim();
  if (xff) return xff;
  return 'local-dev';
}

function getDerivedCompanionKey(
  videoObjectKey: string,
  kind: 'video' | 'thumbnail' | 'transcript'
): string {
  if (!videoObjectKey.endsWith('.mp4')) {
    throw new Error('Invalid video object key suffix');
  }
  if (kind === 'video') return videoObjectKey;
  if (kind === 'thumbnail') return videoObjectKey.replace(/\.mp4$/, '.jpg');
  return videoObjectKey.replace(/\.mp4$/, '.json');
}

function getBucketForTier(env: WorkerEnv, tier: 'free' | 'paid'): R2Bucket {
  return tier === 'paid' ? env.PAID_BUCKET : env.FREE_BUCKET;
}

/**
 * Ownership rule:
 * - If a video belongs to a signed-in user account (`owner_user_id !== null`),
 *   require that authenticated user (preventing device-hash takeover on shared machines).
 * - If a video is anonymous (`owner_user_id === null`), authorize by `owner_device_hash`.
 */
function isVideoOwner(
  video: Pick<VideoRow, 'owner_device_hash' | 'owner_user_id'>,
  deviceHash: string | null,
  user: UserRow | null
): boolean {
  if (video.owner_user_id) {
    return Boolean(user && user.id === video.owner_user_id);
  }
  return Boolean(deviceHash && video.owner_device_hash === deviceHash);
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
  await Promise.all(
    keys.map((k) =>
      bucket.delete(k).catch((err) => {
        console.error(JSON.stringify({ event: 'r2_delete_failed', key: k, err: String(err) }));
      })
    )
  );
}

export function resolvePublicWebBaseUrl(
  raw?: string,
  fallback = 'https://yarn-web-eu6.pages.dev'
): string {
  return raw?.trim().replace(/\/+$/, '') || fallback.replace(/\/+$/, '');
}

function resolveMediaBaseUrl(raw: string | undefined, fallback: string): string {
  return raw?.trim().replace(/\/+$/, '') || fallback.replace(/\/+$/, '');
}

function extractStripeObjectId(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed || null;
  }
  if (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof (value as { id?: unknown }).id === 'string'
  ) {
    const trimmed = (value as { id: string }).id.trim();
    return trimmed || null;
  }
  return null;
}

export function getAffectedRowCount(res: unknown): number {
  const meta = (res as { meta?: { changes?: number } } | null)?.meta;
  return typeof meta?.changes === 'number' ? meta.changes : 1;
}

/**
 * Reads an upload body while strictly enforcing `maxBytes` without buffering unbounded data
 * if a client omits or spoofs `Content-Length`.
 */
export async function readBoundedUploadBody(
  request: Request,
  maxBytes: number
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; status: 400 | 413; error: string }> {
  const declaredLenHeader = request.headers.get('content-length');
  if (declaredLenHeader !== null) {
    const declaredLen = Number(declaredLenHeader);
    if (!Number.isFinite(declaredLen) || declaredLen <= 0) {
      return { ok: false, status: 400, error: 'Invalid Content-Length header' };
    }
    if (declaredLen > maxBytes) {
      return { ok: false, status: 413, error: 'Uploaded object size exceeds limit' };
    }
  }

  if (!request.body) {
    return { ok: false, status: 400, error: 'Missing request body' };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, status: 413, error: 'Uploaded object size exceeds limit' };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (total === 0) {
    return { ok: false, status: 400, error: 'Uploaded object cannot be empty' };
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: merged };
}

function parseSingleByteRange(
  rangeHeader: string | null,
  totalSize: number
): { start: number; end: number } | 'invalid' | null {
  if (!rangeHeader) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return 'invalid';
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return 'invalid';

  if (!rawStart && rawEnd) {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'invalid';
    const start = Math.max(0, totalSize - suffix);
    return { start, end: totalSize - 1 };
  }

  const start = Number(rawStart);
  const end = rawEnd ? Math.min(totalSize - 1, Number(rawEnd)) : totalSize - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= totalSize || end < start) {
    return 'invalid';
  }
  return { start, end };
}

async function buildUploadTarget(params: {
  env: WorkerEnv;
  requestOrigin: string;
  videoId: string;
  tier: 'free' | 'paid';
  objectKey: string;
  kind: 'video' | 'thumbnail' | 'transcript';
  contentType: string;
  contentLength?: number;
}): Promise<UploadTarget> {
  const { env, requestOrigin, videoId, tier, objectKey, kind, contentType, contentLength } = params;
  const bucketName =
    tier === 'paid'
      ? (env.PAID_BUCKET_NAME ?? 'yarn-paid')
      : (env.FREE_BUCKET_NAME ?? 'yarn-free');

  if (env.R2_ACCOUNT_ID && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY) {
    const presigned = await createR2PresignedPutUrl({
      accountId: env.R2_ACCOUNT_ID,
      accessKeyId: env.R2_ACCESS_KEY_ID,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY,
      bucketName,
      objectKey,
      contentType,
      contentLength,
      expiresInSeconds: 1800,
    });
    const headers: Record<string, string> = { 'Content-Type': contentType };
    if (contentLength !== undefined) {
      headers['Content-Length'] = String(contentLength);
    }
    return {
      url: presigned,
      method: 'PUT',
      headers,
    };
  }

  const secret = env.UPLOAD_SIGNING_SECRET?.trim();
  if (!secret) {
    throw new Error('UPLOAD_SIGNING_SECRET is not configured on this server');
  }
  const token = await signWorkerUploadToken(
    secret,
    videoId,
    kind,
    Date.now() + 30 * 60 * 1000,
    objectKey
  );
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

  app.use(
    '/api/*',
    cors({
      origin: '*',
      exposeHeaders: ['Content-Length', 'Content-Range', 'Accept-Ranges', 'ETag'],
    })
  );

  app.use('/api/*', async (c, next) => {
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
  });

  app.get('/health', (c) => {
    return c.json({ ok: true, service: 'yarn-api' });
  });

  // ---------------------------------------------------------------------------
  // Phase 5: Optional Email Magic-Link Auth & $10/mo Stripe Paid Hosting
  // ---------------------------------------------------------------------------

  app.post('/api/v1/auth/magic-link', async (c) => {
    const ip = getClientIp((h) => c.req.header(h));
    if (!limiter.check(`magic:ip:${ip}`, 10, 15 * 60 * 1000)) {
      return c.json({ error: 'Too many sign-in requests. Try again shortly.' }, 429);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = RequestMagicLinkSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid email address' }, 400);
    }

    const email = parsed.data.email.toLowerCase();
    if (!limiter.check(`magic:email:${email}`, 5, 15 * 60 * 1000)) {
      return c.json({ error: 'Too many sign-in requests for this email. Try again shortly.' }, 429);
    }

    // Security: NEVER return raw devToken unless ALLOW_DEV_MAGIC_LINK is explicitly set to 'true'
    const allowDevToken = c.env.ALLOW_DEV_MAGIC_LINK === 'true';
    if (!allowDevToken && !c.env.RESEND_API_KEY?.trim()) {
      return c.json({ error: 'Email sign-in is not configured on this server yet.' }, 503);
    }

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
    if (!allowDevToken && !sent) {
      await c.env.DB.prepare('DELETE FROM magic_links WHERE token_hash = ?')
        .bind(tokenHash)
        .run()
        .catch(() => undefined);
      return c.json({ error: 'Failed to send sign-in email. Please try again.' }, 502);
    }

    return c.json({
      ok: true,
      emailSent: sent,
      ...(allowDevToken ? { devToken: rawToken } : {}),
    });
  });

  app.post('/api/v1/auth/verify', async (c) => {
    const ip = getClientIp((h) => c.req.header(h));
    if (!limiter.check(`verify:${ip}`, 15, 15 * 60 * 1000)) {
      return c.json({ error: 'Too many verification attempts. Try again shortly.' }, 429);
    }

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

    // Atomic single-use consumption prevents concurrent replay of the same magic link
    const consumeRes = await c.env.DB.prepare(
      'UPDATE magic_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?'
    )
      .bind(now, tokenHash, now)
      .run();
    if (getAffectedRowCount(consumeRes) === 0) {
      return c.json({ error: 'Verification token has already been used' }, 401);
    }

    let user = await c.env.DB.prepare('SELECT * FROM users WHERE email = ?')
      .bind(link.email)
      .first<UserRow>();

    if (!user) {
      const userId = `usr_${nanoid(12)}`;
      await c.env.DB.prepare(
        `INSERT OR IGNORE INTO users (id, email, plan, stripe_customer_id, stripe_subscription_id, storage_used_bytes, plan_expires_at, created_at)
         VALUES (?, ?, 'free', NULL, NULL, 0, NULL, ?)`
      )
        .bind(userId, link.email, now)
        .run();

      user =
        (await c.env.DB.prepare('SELECT * FROM users WHERE email = ?')
          .bind(link.email)
          .first<UserRow>()) ?? {
          id: userId,
          email: link.email,
          plan: 'free',
          stripe_customer_id: null,
          stripe_subscription_id: null,
          storage_used_bytes: 0,
          plan_expires_at: null,
          created_at: now,
        };
    } else {
      user = await resolveEffectiveUserPlan(c.env.DB, user, now);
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

  app.post('/api/v1/auth/logout', async (c) => {
    const authHeader = c.req.header('authorization');
    const match = authHeader ? /^Bearer\s+([A-Za-z0-9._-]+)$/i.exec(authHeader.trim()) : null;
    if (match?.[1]) {
      const tokenHash = await sha256Hex(match[1]);
      await c.env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
    }
    return c.json({ ok: true });
  });

  app.get('/api/v1/auth/me', async (c) => {
    const user = await authenticateBearerUser(c.env.DB, c.req.header('authorization'));
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    return c.json(formatAccountInfo(user));
  });

  app.post('/api/v1/billing/checkout', async (c) => {
    const user = await authenticateBearerUser(c.env.DB, c.req.header('authorization'));
    if (!user) return c.json({ error: 'Sign in first to subscribe to Paid Hosting ($10/mo)' }, 401);

    if (!limiter.check(`checkout:${user.id}`, 10, 15 * 60 * 1000)) {
      return c.json({ error: 'Too many checkout requests. Try again shortly.' }, 429);
    }
    if (user.plan === 'paid') {
      return c.json({ error: 'You already have an active Paid Hosting subscription.' }, 409);
    }
    const stripeSecretKey = c.env.STRIPE_SECRET_KEY?.trim();
    const stripePriceId = c.env.STRIPE_PRICE_ID_PAID_10?.trim();
    if (!stripeSecretKey || !stripePriceId) {
      return c.json({ error: 'Stripe billing is not configured on this server' }, 503);
    }

    const webBase = resolvePublicWebBaseUrl(c.env.PUBLIC_WEB_BASE_URL);
    try {
      const session = await createStripeCheckoutSession({
        stripeSecretKey,
        priceId: stripePriceId,
        userId: user.id,
        email: user.email,
        customerId: user.stripe_customer_id,
        successUrl: `${webBase}/?billing=success`,
        cancelUrl: `${webBase}/?billing=canceled`,
      });
      return c.json(session);
    } catch (err) {
      console.error(JSON.stringify({ event: 'stripe_checkout_error', err: String(err) }));
      return c.json({ error: 'Unable to start billing checkout right now.' }, 502);
    }
  });

  app.post('/api/v1/billing/portal', async (c) => {
    const user = await authenticateBearerUser(c.env.DB, c.req.header('authorization'));
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    if (!limiter.check(`portal:${user.id}`, 20, 15 * 60 * 1000)) {
      return c.json({ error: 'Too many billing portal requests. Try again shortly.' }, 429);
    }
    if (!user.stripe_customer_id?.trim()) {
      return c.json({ error: 'No active Stripe billing profile found for this account' }, 400);
    }
    const stripeSecretKey = c.env.STRIPE_SECRET_KEY?.trim();
    if (!stripeSecretKey) {
      return c.json({ error: 'Stripe billing is not configured on this server' }, 503);
    }

    const webBase = resolvePublicWebBaseUrl(c.env.PUBLIC_WEB_BASE_URL);
    try {
      const portal = await createStripePortalSession({
        stripeSecretKey,
        customerId: user.stripe_customer_id,
        returnUrl: webBase,
        configurationId: c.env.STRIPE_PORTAL_CONFIGURATION_ID,
      });
      return c.json(portal);
    } catch (err) {
      console.error(JSON.stringify({ event: 'stripe_portal_error', err: String(err) }));
      return c.json({ error: 'Unable to open billing portal right now.' }, 502);
    }
  });

  const HANDLED_STRIPE_EVENTS = new Set([
    'checkout.session.completed',
    'customer.subscription.deleted',
    'customer.subscription.updated',
  ]);

  app.post('/api/v1/webhooks/stripe', async (c) => {
    const webhookSecret = c.env.STRIPE_WEBHOOK_SECRET?.trim();
    if (!webhookSecret) {
      return c.json({ error: 'Stripe webhook secret not configured' }, 503);
    }

    const bodyResult = await readBoundedUploadBody(c.req.raw, MAX_STRIPE_WEBHOOK_BYTES);
    if (!bodyResult.ok) {
      if (bodyResult.error === 'Uploaded object cannot be empty') {
        return c.json({ error: 'Empty webhook payload' }, 400);
      }
      return c.json(
        { error: bodyResult.status === 413 ? 'Webhook payload too large' : bodyResult.error },
        bodyResult.status
      );
    }

    let rawBody: string;
    try {
      rawBody = new TextDecoder('utf-8', { fatal: true }).decode(bodyResult.bytes);
    } catch {
      return c.json({ error: 'Invalid UTF-8 webhook payload' }, 400);
    }

    const sigOk = await verifyStripeWebhookSignature(
      rawBody,
      c.req.header('stripe-signature'),
      webhookSecret
    );
    if (!sigOk) {
      return c.json({ error: 'Invalid Stripe signature' }, 400);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return c.json({ error: 'Malformed JSON payload' }, 400);
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return c.json({ error: 'Invalid Stripe event payload' }, 400);
    }

    const event = parsed as {
      id?: unknown;
      type?: unknown;
      data?: {
        object?: {
          mode?: unknown;
          payment_status?: unknown;
          client_reference_id?: unknown;
          customer?: unknown;
          subscription?: unknown;
          id?: unknown;
          status?: unknown;
          items?: {
            data?: Array<{ price?: { id?: unknown } | null } | null>;
          } | null;
          metadata?: { user_id?: unknown; app?: unknown } | null;
        };
      };
    };

    if (typeof event.type !== 'string' || !event.type) {
      return c.json({ error: 'Invalid Stripe event payload' }, 400);
    }
    const eventType = event.type;

    if (!HANDLED_STRIPE_EVENTS.has(eventType)) {
      return c.json({ received: true, ignored: true });
    }

    const obj = event.data?.object;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      return c.json({ received: true, ignored: true });
    }

    const objMeta =
      obj.metadata && typeof obj.metadata === 'object' && !Array.isArray(obj.metadata)
        ? obj.metadata
        : null;
    // Ignore cross-product events on the shared Stripe account (e.g. metadata.app = 'ducipont')
    if (
      typeof objMeta?.app === 'string' &&
      objMeta.app.trim() &&
      objMeta.app.trim() !== 'yarn'
    ) {
      return c.json({ received: true, ignored: true });
    }

    const status = typeof obj.status === 'string' ? obj.status : '';
    const configuredPriceId = c.env.STRIPE_PRICE_ID_PAID_10?.trim();
    if (
      eventType === 'customer.subscription.updated' &&
      (status === 'active' || status === 'trialing') &&
      configuredPriceId &&
      obj.items &&
      typeof obj.items === 'object' &&
      Array.isArray(obj.items.data)
    ) {
      const itemPriceIds = obj.items.data
        .map((item) =>
          item &&
          typeof item === 'object' &&
          'price' in item &&
          item.price &&
          typeof item.price === 'object' &&
          typeof item.price.id === 'string'
            ? item.price.id
            : null
        )
        .filter((id): id is string => id !== null);
      if (itemPriceIds.length > 0 && !itemPriceIds.includes(configuredPriceId)) {
        return c.json({ received: true, ignored: true });
      }
    }

    // Race-safe idempotency claim via PRIMARY KEY conflict. If the state update below throws
    // a transient D1 error, delete the claim in catch before rethrowing so Stripe can retry.
    const rawEventId = typeof event.id === 'string' ? event.id.trim() : '';
    const eventId = rawEventId.length > 0 ? rawEventId : null;
    if (eventId) {
      const claim = await c.env.DB.prepare(
        'INSERT OR IGNORE INTO stripe_events (id, type, processed_at) VALUES (?, ?, ?)'
      )
        .bind(eventId, eventType, Date.now())
        .run();
      const claimChanges = (claim as { meta?: { changes?: unknown } } | null)?.meta?.changes;
      if (typeof claimChanges !== 'number') {
        console.warn(
          JSON.stringify({ event: 'stripe_event_claim_changes_missing', eventId, eventType })
        );
      } else if (claimChanges === 0) {
        return c.json({ received: true, duplicate: true });
      }
    }

    try {
      if (eventType === 'checkout.session.completed') {
        // Only activate paid tier when checkout mode is subscription (or omitted in minimal mocks)
        // and payment is not explicitly unpaid
        const validMode = obj.mode === undefined || obj.mode === 'subscription';
        const validPayment =
          obj.payment_status === undefined ||
          obj.payment_status === 'paid' ||
          obj.payment_status === 'no_payment_required';
        const metaUserId =
          typeof objMeta?.user_id === 'string' && objMeta.user_id ? objMeta.user_id : null;
        const refUserId =
          typeof obj.client_reference_id === 'string' && obj.client_reference_id
            ? obj.client_reference_id
            : null;
        const userId = metaUserId ?? refUserId;
        const customerId = extractStripeObjectId(obj.customer);
        const subId = extractStripeObjectId(obj.subscription);
        if (userId && validMode && validPayment) {
          if (subId) {
            // Prevent delayed checkout.session.completed (with a distinct event.id) from
            // resurrecting grace+sub_1 or overwriting active paid+sub_2, while allowing
            // grace+sub_1 re-subscriptions with sub_2 (and grace+NULL upgrades via IS).
            await c.env.DB.prepare(
              `UPDATE users
               SET plan = 'paid',
                   stripe_customer_id = COALESCE(?, stripe_customer_id),
                   stripe_subscription_id = COALESCE(?, stripe_subscription_id),
                   plan_expires_at = NULL
               WHERE id = ?
                 AND (plan != 'paid' OR stripe_subscription_id IS NULL OR stripe_subscription_id = ?)
                 AND NOT (plan = 'grace' AND stripe_subscription_id IS ?)`
            )
              .bind(customerId, subId, userId, subId, subId)
              .run();
          } else {
            await c.env.DB.prepare(
              `UPDATE users
               SET plan = 'paid',
                   stripe_customer_id = COALESCE(?, stripe_customer_id),
                   plan_expires_at = NULL
               WHERE id = ? AND plan != 'grace'`
            )
              .bind(customerId, userId)
              .run();
          }
        }
      } else if (eventType === 'customer.subscription.deleted') {
        // Generous 30-day grace period so users can resubscribe or migrate links to BYO.
        // Scope by subscription ID when present and restrict to paid/grace so free users
        // never bounce back into grace on delayed delete events.
        const graceEndsAt = Date.now() + PAID_CANCELLATION_GRACE_DAYS * MS_PER_DAY;
        const customerId = extractStripeObjectId(obj.customer);
        const subId = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : null;
        if (subId && customerId) {
          await c.env.DB.prepare(
            `UPDATE users
             SET plan = 'grace', plan_expires_at = COALESCE(plan_expires_at, ?)
             WHERE (stripe_subscription_id = ? OR (stripe_subscription_id IS NULL AND stripe_customer_id = ?))
               AND plan IN ('paid', 'grace')`
          )
            .bind(graceEndsAt, subId, customerId)
            .run();
        } else if (subId) {
          await c.env.DB.prepare(
            `UPDATE users
             SET plan = 'grace', plan_expires_at = COALESCE(plan_expires_at, ?)
             WHERE stripe_subscription_id = ? AND plan IN ('paid', 'grace')`
          )
            .bind(graceEndsAt, subId)
            .run();
        } else if (customerId) {
          await c.env.DB.prepare(
            `UPDATE users
             SET plan = 'grace', plan_expires_at = COALESCE(plan_expires_at, ?)
             WHERE stripe_customer_id = ? AND plan IN ('paid', 'grace')`
          )
            .bind(graceEndsAt, customerId)
            .run();
        }
      } else if (eventType === 'customer.subscription.updated') {
        const customerId = extractStripeObjectId(obj.customer);
        const subId = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : null;
        const metaUserId =
          typeof objMeta?.user_id === 'string' && objMeta.user_id ? objMeta.user_id : null;
        if (status === 'active' || status === 'trialing') {
          // Scope active/trialing updates to matching subscription ID (or NULL) so a stale
          // update from an older subscription cannot overwrite a newer active subscription.
          let affected = 0;
          if (customerId && subId) {
            const res = await c.env.DB.prepare(
              `UPDATE users
               SET plan = 'paid',
                   stripe_subscription_id = COALESCE(?, stripe_subscription_id),
                   plan_expires_at = NULL
               WHERE stripe_customer_id = ? AND (stripe_subscription_id = ? OR stripe_subscription_id IS NULL)`
            )
              .bind(subId, customerId, subId)
              .run();
            affected = getAffectedRowCount(res);
          } else if (customerId && !subId) {
            const res = await c.env.DB.prepare(
              `UPDATE users
               SET plan = 'paid', plan_expires_at = NULL
               WHERE stripe_customer_id = ? AND stripe_subscription_id IS NULL`
            )
              .bind(customerId)
              .run();
            affected = getAffectedRowCount(res);
          }
          // Out-of-order fallback when subscription.updated arrives before checkout.session.completed.
          // Still scoped to (NULL OR matching subId) so stale subscriptions never clobber a newer one;
          // re-subscriptions are linked authoritatively by checkout.session.completed.
          if (affected === 0 && metaUserId) {
            await c.env.DB.prepare(
              `UPDATE users
               SET plan = 'paid',
                   stripe_customer_id = COALESCE(?, stripe_customer_id),
                   stripe_subscription_id = COALESCE(?, stripe_subscription_id),
                   plan_expires_at = NULL
               WHERE id = ? AND (stripe_subscription_id IS NULL OR stripe_subscription_id = ?)`
            )
              .bind(customerId, subId, metaUserId, subId)
              .run();
          }
        } else if (
          status === 'canceled' ||
          status === 'unpaid' ||
          status === 'incomplete_expired'
        ) {
          const graceEndsAt = Date.now() + PAID_CANCELLATION_GRACE_DAYS * MS_PER_DAY;
          if (subId && customerId) {
            await c.env.DB.prepare(
              `UPDATE users
               SET plan = 'grace', plan_expires_at = COALESCE(plan_expires_at, ?)
               WHERE (stripe_subscription_id = ? OR (stripe_subscription_id IS NULL AND stripe_customer_id = ?))
                 AND plan IN ('paid', 'grace')`
            )
              .bind(graceEndsAt, subId, customerId)
              .run();
          } else if (subId) {
            await c.env.DB.prepare(
              `UPDATE users
               SET plan = 'grace', plan_expires_at = COALESCE(plan_expires_at, ?)
               WHERE stripe_subscription_id = ? AND plan IN ('paid', 'grace')`
            )
              .bind(graceEndsAt, subId)
              .run();
          } else if (customerId) {
            await c.env.DB.prepare(
              `UPDATE users
               SET plan = 'grace', plan_expires_at = COALESCE(plan_expires_at, ?)
               WHERE stripe_customer_id = ? AND plan IN ('paid', 'grace')`
            )
              .bind(graceEndsAt, customerId)
              .run();
          }
        }
      }
    } catch (err) {
      if (eventId) {
        await c.env.DB.prepare('DELETE FROM stripe_events WHERE id = ?')
          .bind(eventId)
          .run()
          .catch((rollbackErr) => {
            console.error(
              JSON.stringify({
                event: 'stripe_event_rollback_failed',
                eventId,
                eventType,
                err: String(rollbackErr),
              })
            );
          });
      }
      throw err;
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
    // Enforce IP limit first so rotating x-device-hash cannot bypass rate limiting
    if (
      !limiter.check(`init:ip:${ip}`, 25, 60 * 60 * 1000) ||
      !limiter.check(`init:dev:${deviceHash}`, 20, 60 * 60 * 1000)
    ) {
      return c.json({ error: 'Upload rate limit exceeded. Try again later.' }, 429);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = InitVideoRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 400);
    }

    const data = parsed.data;
    const authUser = await authenticateBearerUser(c.env.DB, c.req.header('authorization'));

    // Look up existing video upfront so ownership and net storage delta are checked accurately
    let existing: VideoRow | null = null;
    if (data.existingVideoId) {
      existing = await c.env.DB.prepare('SELECT * FROM videos WHERE id = ?')
        .bind(data.existingVideoId)
        .first<VideoRow>();

      if (!existing || !isVideoOwner(existing, deviceHash, authUser)) {
        return c.json({ error: 'Cannot restore or upgrade video not owned by this device/account' }, 403);
      }
    }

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
      const reclaimedBytes =
        existing && existing.storage_tier === 'paid' && existing.owner_user_id === authUser.id && existing.status === 'active'
          ? existing.size_bytes
          : 0;
      const projectedUsed = Math.max(0, authUser.storage_used_bytes - reclaimedBytes) + data.sizeBytes;
      if (projectedUsed > TIER_LIMITS.paid.accountSoftCapBytes) {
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
    const webBase = resolvePublicWebBaseUrl(c.env.PUBLIC_WEB_BASE_URL);
    const mediaBase =
      data.storageTier === 'paid'
        ? resolveMediaBaseUrl(c.env.PAID_MEDIA_BASE_URL, `${requestOrigin}/api/v1/media/paid`)
        : resolveMediaBaseUrl(c.env.FREE_MEDIA_BASE_URL, `${requestOrigin}/api/v1/media/free`);

    const mediaUrl = `${mediaBase}/${objectKey}`;
    const thumbnailUrl = `${mediaBase}/${thumbKey}`;
    const transcriptUrl = data.hasTranscript ? `${mediaBase}/${transcriptKey}` : null;

    let videoTarget: UploadTarget;
    let thumbnailTarget: UploadTarget;
    let transcriptTarget: UploadTarget | null;
    try {
      [videoTarget, thumbnailTarget, transcriptTarget] = await Promise.all([
        buildUploadTarget({
          env: c.env,
          requestOrigin,
          videoId,
          tier: data.storageTier,
          objectKey,
          kind: 'video',
          contentType: 'video/mp4',
          contentLength: data.sizeBytes,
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
    } catch (err) {
      console.error(JSON.stringify({ event: 'upload_target_init_failed', err: String(err) }));
      return c.json({ error: 'Upload storage is not configured on this server' }, 503);
    }

    if (existing) {
      // Clean up old hosted objects & reclaim paid bytes atomically
      const wasActivePaid =
        existing.storage_tier === 'paid' && existing.owner_user_id && existing.status === 'active';
      await deleteHostedR2Objects(c.env, existing);

      // Update created_at to `now` so restoring an expired (>45d) video is not killed by the 24h cron
      const updateRes = await c.env.DB.prepare(
        `UPDATE videos
         SET owner_user_id = ?, title = ?, duration_ms = ?, width = ?, height = ?, size_bytes = ?,
             storage_tier = ?, media_url = ?, thumbnail_url = ?, r2_object_key = ?,
             transcript_url = ?, status = 'uploading', expires_at = ?, created_at = ?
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
          now,
          videoId
        )
        .run();

      if (wasActivePaid && getAffectedRowCount(updateRes) > 0) {
        await c.env.DB.prepare(
          'UPDATE users SET storage_used_bytes = MAX(0, storage_used_bytes - ?) WHERE id = ?'
        )
          .bind(existing.size_bytes, existing.owner_user_id)
          .run();
      }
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

    const secret = c.env.UPLOAD_SIGNING_SECRET?.trim();
    if (!secret) {
      return c.json({ error: 'Direct worker uploads are disabled on this server' }, 503);
    }

    const row = await c.env.DB.prepare('SELECT * FROM videos WHERE id = ?')
      .bind(id)
      .first<VideoRow>();
    if (!row || !row.r2_object_key || (row.storage_tier !== 'free' && row.storage_tier !== 'paid')) {
      return c.json({ error: 'Upload session not found' }, 404);
    }
    if (row.status !== 'uploading') {
      return c.json({ error: 'Upload session is no longer accepting writes' }, 409);
    }

    const key = getDerivedCompanionKey(row.r2_object_key, kind);
    const tokenOk = await verifyWorkerUploadToken(
      secret,
      id,
      kind,
      c.req.header('x-upload-token'),
      key
    );
    if (!tokenOk) {
      return c.json({ error: 'Invalid or expired upload token' }, 401);
    }

    const maxBytes =
      kind === 'video'
        ? TIER_LIMITS[row.storage_tier].maxFileSizeBytes
        : kind === 'thumbnail'
          ? MAX_THUMBNAIL_BYTES
          : MAX_TRANSCRIPT_BYTES;

    const readResult = await readBoundedUploadBody(c.req.raw, maxBytes);
    if (!readResult.ok) {
      return c.json({ error: readResult.error }, readResult.status);
    }

    const bucket = getBucketForTier(c.env, row.storage_tier);
    const contentType =
      kind === 'video' ? 'video/mp4' : kind === 'thumbnail' ? 'image/jpeg' : 'application/json';

    await bucket.put(key, readResult.bytes, { httpMetadata: { contentType } });
    return c.json({ ok: true, key, sizeBytes: readResult.bytes.byteLength });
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
    if (row.status !== 'uploading') {
      return c.json({ error: 'Video upload is not in uploading state' }, 409);
    }

    const bucket = getBucketForTier(c.env, row.storage_tier);
    const head = await bucket.head(row.r2_object_key);
    if (!head || head.size <= 0) {
      return c.json({ error: 'Uploaded video object not found or empty in R2' }, 400);
    }

    const tierMaxBytes = TIER_LIMITS[row.storage_tier].maxFileSizeBytes;
    if (head.size > tierMaxBytes) {
      await deleteHostedR2Objects(c.env, row);
      await c.env.DB.prepare("UPDATE videos SET status = 'deleted' WHERE id = ?").bind(id).run();
      return c.json(
        {
          error: `Uploaded file (${head.size} bytes) exceeds ${row.storage_tier} tier limit (${tierMaxBytes} bytes) and was purged.`,
        },
        413
      );
    }

    // Verify companion thumbnail & transcript sizes/presence if claimed
    let verifiedThumbUrl: string | null = null;
    let totalActualBytes = head.size;
    if (parsed.data.hasThumbnail && row.thumbnail_url) {
      const thumbKey = getDerivedCompanionKey(row.r2_object_key, 'thumbnail');
      const thumbHead = await bucket.head(thumbKey);
      if (thumbHead && thumbHead.size > 0 && thumbHead.size <= MAX_THUMBNAIL_BYTES) {
        verifiedThumbUrl = row.thumbnail_url;
        totalActualBytes += thumbHead.size;
      } else if (thumbHead) {
        await bucket.delete(thumbKey).catch(() => undefined);
      }
    }

    let verifiedTranscriptUrl: string | null = null;
    if (parsed.data.hasTranscript && row.transcript_url) {
      const trKey = getDerivedCompanionKey(row.r2_object_key, 'transcript');
      const trHead = await bucket.head(trKey);
      if (trHead && trHead.size > 0 && trHead.size <= MAX_TRANSCRIPT_BYTES) {
        verifiedTranscriptUrl = row.transcript_url;
        totalActualBytes += trHead.size;
      } else if (trHead) {
        await bucket.delete(trKey).catch(() => undefined);
      }
    }

    // Re-verify Paid 250 GB account fair-use cap against actual server-measured bytes
    if (row.storage_tier === 'paid' && row.owner_user_id) {
      const owner = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?')
        .bind(row.owner_user_id)
        .first<UserRow>();
      if (owner && owner.storage_used_bytes + totalActualBytes > TIER_LIMITS.paid.accountSoftCapBytes) {
        await deleteHostedR2Objects(c.env, row);
        await c.env.DB.prepare("UPDATE videos SET status = 'deleted' WHERE id = ?").bind(id).run();
        return c.json(
          { error: 'Actual uploaded size exceeds account fair-use cap (250 GB) and was purged.' },
          413
        );
      }
    }

    const updateRes = await c.env.DB.prepare(
      `UPDATE videos
       SET status = 'active', size_bytes = ?, thumbnail_url = ?, transcript_url = ?
       WHERE id = ? AND status = 'uploading'`
    )
      .bind(head.size, verifiedThumbUrl, verifiedTranscriptUrl, id)
      .run();

    if (getAffectedRowCount(updateRes) === 0) {
      return c.json({ error: 'Video upload already completed or canceled' }, 409);
    }

    if (row.storage_tier === 'paid' && row.owner_user_id) {
      await c.env.DB.prepare(
        'UPDATE users SET storage_used_bytes = storage_used_bytes + ? WHERE id = ?'
      )
        .bind(head.size, row.owner_user_id)
        .run();
    }

    const webBase = resolvePublicWebBaseUrl(c.env.PUBLIC_WEB_BASE_URL);
    return c.json({
      id,
      status: 'active',
      sizeBytes: head.size,
      shareUrl: `${webBase}/${id}`,
      mediaUrl: row.media_url,
      thumbnailUrl: verifiedThumbUrl,
      transcriptUrl: verifiedTranscriptUrl,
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

    const delRes = await c.env.DB.prepare(
      "UPDATE videos SET status = 'deleted' WHERE id = ? AND status != 'deleted'"
    )
      .bind(id)
      .run();

    if (getAffectedRowCount(delRes) === 0) {
      return c.json({ error: 'Video already deleted' }, 404);
    }

    await deleteHostedR2Objects(c.env, row);

    if (row.storage_tier === 'paid' && row.owner_user_id && row.status === 'active') {
      await c.env.DB.prepare(
        'UPDATE users SET storage_used_bytes = MAX(0, storage_used_bytes - ?) WHERE id = ?'
      )
        .bind(row.size_bytes, row.owner_user_id)
        .run();
    }

    return c.json({ ok: true, id, status: 'deleted' });
  });

  app.on(['GET', 'HEAD'], '/api/v1/media/:tier/*', async (c) => {
    const tier = c.req.param('tier');
    if (tier !== 'free' && tier !== 'paid') {
      return c.json({ error: 'Invalid media tier' }, 400);
    }
    const prefix = `/api/v1/media/${tier}/`;
    const pathname = new URL(c.req.url).pathname;
    const objectKey = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : '';
    if (!objectKey || objectKey.includes('..') || objectKey.startsWith('/')) {
      return c.json({ error: 'Invalid object key' }, 400);
    }

    const bucket = getBucketForTier(c.env, tier);
    const rangeHeader = c.req.header('range') ?? null;

    if (c.req.method === 'HEAD') {
      const head = await bucket.head(objectKey);
      if (!head) return c.json({ error: 'Media object not found' }, 404);
      const headers = new Headers();
      headers.set('Content-Type', head.httpMetadata?.contentType ?? 'application/octet-stream');
      headers.set('Content-Length', String(head.size));
      headers.set('Cache-Control', 'public, max-age=31536000, immutable');
      headers.set('Accept-Ranges', 'bytes');
      headers.set('X-Content-Type-Options', 'nosniff');
      headers.set('X-Robots-Tag', 'noindex, nofollow');
      if (head.httpEtag) headers.set('ETag', head.httpEtag);
      return new Response(null, { status: 200, headers });
    }

    if (!rangeHeader) {
      const obj = await bucket.get(objectKey);
      if (!obj) {
        return c.json({ error: 'Media object not found' }, 404);
      }

      const headers = new Headers();
      headers.set('Content-Type', obj.httpMetadata?.contentType ?? 'application/octet-stream');
      headers.set('Cache-Control', 'public, max-age=31536000, immutable');
      headers.set('Accept-Ranges', 'bytes');
      headers.set('X-Content-Type-Options', 'nosniff');
      headers.set('X-Robots-Tag', 'noindex, nofollow');
      if (obj.httpEtag) headers.set('ETag', obj.httpEtag);
      if (typeof obj.size === 'number') {
        headers.set('Content-Length', String(obj.size));
      }
      return new Response(obj.body, { status: 200, headers });
    }

    const head = await bucket.head(objectKey);
    if (!head) {
      return c.json({ error: 'Media object not found' }, 404);
    }

    const parsedRange = parseSingleByteRange(rangeHeader, head.size);
    if (parsedRange === 'invalid') {
      return new Response('Range Not Satisfiable', {
        status: 416,
        headers: { 'Content-Range': `bytes */${head.size}` },
      });
    }

    const obj = parsedRange
      ? await bucket.get(objectKey, {
          range: { offset: parsedRange.start, length: parsedRange.end - parsedRange.start + 1 },
        })
      : await bucket.get(objectKey);

    if (!obj) {
      return c.json({ error: 'Media object not found' }, 404);
    }

    const headers = new Headers();
    headers.set('Content-Type', obj.httpMetadata?.contentType ?? 'application/octet-stream');
    headers.set('Cache-Control', 'public, max-age=31536000, immutable');
    headers.set('Accept-Ranges', 'bytes');
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('X-Robots-Tag', 'noindex, nofollow');
    if (obj.httpEtag) headers.set('ETag', obj.httpEtag);

    if (parsedRange) {
      const len = parsedRange.end - parsedRange.start + 1;
      headers.set('Content-Range', `bytes ${parsedRange.start}-${parsedRange.end}/${head.size}`);
      headers.set('Content-Length', String(len));
      return new Response(obj.body, { status: 206, headers });
    }

    headers.set('Content-Length', String(head.size));
    return new Response(obj.body, { status: 200, headers });
  });

  app.post('/api/v1/videos/register-byo', async (c) => {
    const deviceHash = getDeviceHash(c.req.header('x-device-hash'));
    if (!deviceHash) {
      return c.json({ error: 'Missing or invalid x-device-hash header' }, 400);
    }

    const ip = getClientIp((h) => c.req.header(h));
    if (!limiter.check(`byo:ip:${ip}`, 30, 60 * 60 * 1000)) {
      return c.json({ error: 'BYO registration rate limit exceeded. Try again later.' }, 429);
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
    const webBase = resolvePublicWebBaseUrl(c.env.PUBLIC_WEB_BASE_URL);

    if (data.existingVideoId) {
      const existing = await c.env.DB.prepare('SELECT * FROM videos WHERE id = ?')
        .bind(data.existingVideoId)
        .first<VideoRow>();

      if (!existing || !isVideoOwner(existing, deviceHash, authUser)) {
        return c.json({ error: 'Cannot migrate video not owned by this device/account' }, 403);
      }

      const oldSnapshot: VideoRow = { ...existing };
      const wasActivePaid =
        oldSnapshot.storage_tier === 'paid' && oldSnapshot.owner_user_id && oldSnapshot.status === 'active';

      const migrateRes = await c.env.DB.prepare(
        `UPDATE videos
         SET title = ?, duration_ms = ?, width = ?, height = ?, size_bytes = ?,
             storage_tier = 'byo', media_url = ?, thumbnail_url = ?, r2_object_key = NULL,
             transcript_url = ?, status = 'active', expires_at = NULL
         WHERE id = ? AND storage_tier = ?`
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
          videoId,
          oldSnapshot.storage_tier
        )
        .run();

      // Free hosted R2 objects & reclaim paid storage quota once when migration wins
      if (getAffectedRowCount(migrateRes) > 0) {
        await deleteHostedR2Objects(c.env, oldSnapshot);
        if (wasActivePaid) {
          await c.env.DB.prepare(
            'UPDATE users SET storage_used_bytes = MAX(0, storage_used_bytes - ?) WHERE id = ?'
          )
            .bind(oldSnapshot.size_bytes, oldSnapshot.owner_user_id)
            .run();
        }
      }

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

    let comments: CommentRow[] = [];
    let reactions: ReactionRow[] = [];
    if (effectiveStatus === 'active') {
      const [commentsRes, reactionsRes] = await Promise.all([
        c.env.DB.prepare('SELECT * FROM comments WHERE video_id = ? ORDER BY created_at ASC LIMIT 200')
          .bind(id)
          .all<CommentRow>(),
        c.env.DB.prepare('SELECT * FROM reactions WHERE video_id = ? ORDER BY timestamp_ms ASC LIMIT 500')
          .bind(id)
          .all<ReactionRow>(),
      ]);
      comments = commentsRes.results ?? [];
      reactions = reactionsRes.results ?? [];
    }

    const payload: PublicVideoPayload = {
      id: row.id,
      title: row.title,
      durationMs: row.duration_ms,
      width: row.width,
      height: row.height,
      sizeBytes: row.size_bytes,
      storageTier: row.storage_tier,
      mediaUrl: effectiveStatus === 'active' ? row.media_url : null,
      thumbnailUrl: effectiveStatus === 'active' ? row.thumbnail_url : null,
      transcriptUrl: effectiveStatus === 'active' ? row.transcript_url : null,
      status: effectiveStatus,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      comments: comments.map((cm) => ({
        id: cm.id,
        videoId: cm.video_id,
        parentId: cm.parent_id,
        authorName: cm.author_name,
        timestampMs: cm.timestamp_ms,
        body: cm.body,
        createdAt: cm.created_at,
      })),
      reactions: reactions.map((rx) => ({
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

    const video = await c.env.DB.prepare(
      'SELECT id, status, expires_at, duration_ms FROM videos WHERE id = ?'
    )
      .bind(id)
      .first<{ id: string; status: string; expires_at: number | null; duration_ms: number }>();

    const now = Date.now();
    if (
      !video ||
      video.status !== 'active' ||
      (video.expires_at !== null && video.expires_at <= now)
    ) {
      return c.json({ error: 'Video unavailable for comments' }, 404);
    }

    const clampedTimestamp =
      parsed.data.timestampMs !== null && parsed.data.timestampMs !== undefined
        ? Math.min(parsed.data.timestampMs, video.duration_ms + 5000)
        : null;

    if (parsed.data.parentId) {
      const parent = await c.env.DB.prepare(
        'SELECT id FROM comments WHERE id = ? AND video_id = ?'
      )
        .bind(parsed.data.parentId, id)
        .first<{ id: string }>();
      if (!parent) {
        return c.json({ error: 'Parent comment not found for this video' }, 400);
      }
    }

    const commentId = nanoid(12);
    await c.env.DB.prepare(
      `INSERT INTO comments (id, video_id, parent_id, author_name, timestamp_ms, body, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        commentId,
        id,
        parsed.data.parentId ?? null,
        parsed.data.authorName,
        clampedTimestamp,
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
        timestampMs: clampedTimestamp,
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

    const res = await c.env.DB.prepare(
      'DELETE FROM comments WHERE (id = ? OR parent_id = ?) AND video_id = ?'
    )
      .bind(commentId, commentId, id)
      .run();

    if (getAffectedRowCount(res) === 0) {
      return c.json({ error: 'Comment not found' }, 404);
    }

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

    const video = await c.env.DB.prepare(
      'SELECT id, status, expires_at, duration_ms FROM videos WHERE id = ?'
    )
      .bind(id)
      .first<{ id: string; status: string; expires_at: number | null; duration_ms: number }>();

    const now = Date.now();
    if (
      !video ||
      video.status !== 'active' ||
      (video.expires_at !== null && video.expires_at <= now)
    ) {
      return c.json({ error: 'Video unavailable for reactions' }, 404);
    }

    const clampedTimestamp = Math.min(parsed.data.timestampMs, video.duration_ms + 5000);
    const reactionId = nanoid(12);
    const viewerHash = await sha256Hex(`rx:${id}:${ip}`);

    await c.env.DB.prepare(
      `INSERT INTO reactions (id, video_id, emoji, timestamp_ms, viewer_fingerprint, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(reactionId, id, parsed.data.emoji, clampedTimestamp, viewerHash, now)
      .run();

    return c.json(
      {
        id: reactionId,
        videoId: id,
        emoji: parsed.data.emoji,
        timestampMs: clampedTimestamp,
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

    const video = await c.env.DB.prepare('SELECT id, status FROM videos WHERE id = ?')
      .bind(id)
      .first<{ id: string; status: string }>();
    if (!video || video.status === 'deleted') {
      return c.json({ error: 'Video not found' }, 404);
    }

    const reportId = nanoid(12);
    const now = Date.now();
    const reporterHash = await sha256Hex(`rep:${id}:${ip}`);
    await c.env.DB.prepare(
      `INSERT INTO reports (id, video_id, reason, details, reporter_fingerprint, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(reportId, id, parsed.data.reason, parsed.data.details ?? null, reporterHash, now)
      .run();

    return c.json({ ok: true, id: reportId }, 201);
  });

  registerGuideRoutes(app, limiter);

  return app;
}
