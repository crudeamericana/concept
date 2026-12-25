import { TIER_LIMITS, type UserAccountInfo } from '@yarn/shared';
import type { UserRow, WorkerEnv } from './types.js';

const encoder = new TextEncoder();

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function generateOpaqueToken(byteLength = 24): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function formatAccountInfo(user: UserRow): UserAccountInfo {
  return {
    id: user.id,
    email: user.email,
    plan: user.plan,
    storageUsedBytes: Math.max(0, user.storage_used_bytes),
    storageSoftCapBytes: TIER_LIMITS.paid.accountSoftCapBytes,
    planExpiresAt: user.plan_expires_at,
    hasBillingProfile: Boolean(user.stripe_customer_id?.trim()),
  };
}

export async function resolveEffectiveUserPlan(
  _db: D1Database,
  user: UserRow,
  nowMs: number = Date.now()
): Promise<UserRow> {
  if (user.plan === 'grace' && user.plan_expires_at !== null && user.plan_expires_at <= nowMs) {
    // Enforce 'free' in memory only; leave plan='grace' in D1 so the daily cron
    // purges PAID_BUCKET videos/guides and resets storage_used_bytes = 0 before downgrading.
    return { ...user, plan: 'free', plan_expires_at: null };
  }
  return user;
}

/**
 * Resolves a `Bearer <token>` Authorization header to a UserRow, enforcing
 * elapsed 30-day grace periods as effective 'free' in memory without mutating D1.
 */
export async function authenticateBearerUser(
  db: D1Database,
  authHeader: string | undefined,
  nowMs: number = Date.now()
): Promise<UserRow | null> {
  if (!authHeader) return null;
  const match = /^Bearer\s+([A-Za-z0-9._-]+)$/i.exec(authHeader.trim());
  if (!match?.[1]) return null;

  const tokenHash = await sha256Hex(match[1]);
  const session = await db
    .prepare('SELECT user_id, expires_at FROM sessions WHERE token_hash = ?')
    .bind(tokenHash)
    .first<{ user_id: string; expires_at: number }>();

  if (!session || session.expires_at <= nowMs) return null;

  const user = await db
    .prepare('SELECT * FROM users WHERE id = ?')
    .bind(session.user_id)
    .first<UserRow>();
  if (!user) return null;

  return resolveEffectiveUserPlan(db, user, nowMs);
}

export async function sendMagicLinkEmail(
  env: WorkerEnv,
  email: string,
  token: string
): Promise<boolean> {
  const apiKey = env.RESEND_API_KEY?.trim();
  if (!apiKey) return false;
  const from = env.EMAIL_FROM?.trim() || 'Yarn <noreply@yarn.example>';
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: [email],
        subject: 'Your Yarn sign-in code',
        text: `Paste this one-time verification token into Yarn (valid for 15 minutes):\n\n${token}\n`,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const ok = res.ok;
    if (!ok) {
      console.error(JSON.stringify({ event: 'resend_send_failed', status: res.status }));
    }
    await res.body?.cancel().catch(() => undefined);
    return ok;
  } catch {
    return false;
  }
}
