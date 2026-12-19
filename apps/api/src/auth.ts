import { TIER_LIMITS, type UserAccountInfo } from '@freeloom/shared';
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
  };
}

/**
 * Resolves a `Bearer <token>` Authorization header to a UserRow, automatically
 * expiring elapsed 30-day grace periods back to 'free'.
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

  if (user.plan === 'grace' && user.plan_expires_at !== null && user.plan_expires_at <= nowMs) {
    await db
      .prepare("UPDATE users SET plan = 'free', plan_expires_at = NULL WHERE id = ?")
      .bind(user.id)
      .run();
    return { ...user, plan: 'free', plan_expires_at: null };
  }

  return user;
}

export async function sendMagicLinkEmail(
  env: WorkerEnv,
  email: string,
  token: string
): Promise<boolean> {
  if (!env.RESEND_API_KEY) return false;
  const from = env.EMAIL_FROM ?? 'Free Loom <noreply@freeloom.example>';
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${env.RESEND_API_KEY}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      from,
      to: [email],
      subject: 'Your Free Loom sign-in code',
      text: `Paste this one-time verification token into Free Loom Desktop (valid for 15 minutes):\n\n${token}\n`,
    }),
  });
  return res.ok;
}
