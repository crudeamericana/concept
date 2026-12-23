import { z } from 'zod';
import { ALLOWED_REACTIONS, TIER_LIMITS } from './constants.js';

export const StorageTierSchema = z.enum(['free', 'paid', 'byo']);

export const VideoStatusSchema = z.enum(['uploading', 'active', 'expired', 'deleted']);

const MAX_DURATION_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_BYO_FILE_SIZE_BYTES = 50 * 1024 * 1024 * 1024; // 50 GB

function isPrivateOrReservedIpv4(host: string): boolean {
  const parts = host.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast (224/4), reserved (240/4), broadcast
  return false;
}

/**
 * Validates that a user-supplied BYO media/thumbnail/transcript URL is a safe
 * public HTTPS URL (prevents SSRF, localhost/private-IP links, trailing-dot bypasses, and scheme injection).
 */
export function isValidByoPublicUrl(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;

  // Strip trailing DNS root dots (e.g. "localhost." or "metadata.google.internal.")
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa')
  ) {
    return false;
  }

  // Reject IPv6 literals and single-number decimal/hex/octal IP forms
  if (host.startsWith('[') || host.includes(':')) return false;
  if (/^(?:\d+|0x[0-9a-f]+)$/i.test(host)) return false;

  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    if (isPrivateOrReservedIpv4(host)) return false;
  }

  // Require at least one dot for a public hostname
  if (!host.includes('.')) return false;

  return true;
}

export const ByoPublicUrlSchema = z
  .string()
  .max(2048)
  .refine(isValidByoPublicUrl, {
    message: 'Must be a valid public HTTPS URL (no localhost, private IPs, or credentials)',
  });

export const InitVideoRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(160),
    durationMs: z.number().int().safe().positive().max(MAX_DURATION_MS),
    width: z.number().int().min(160).max(7680),
    height: z.number().int().min(120).max(4320),
    sizeBytes: z.number().int().safe().positive(),
    storageTier: z.enum(['free', 'paid']),
    hasTranscript: z.boolean().default(false),
    existingVideoId: z.string().regex(/^[A-Za-z0-9_-]{8,16}$/).optional(),
  })
  .superRefine((val, ctx) => {
    const limits = TIER_LIMITS[val.storageTier];
    // Allow portrait orientation (e.g. 1080x1920) while bounding short & long edges
    const shortEdge = Math.min(val.width, val.height);
    const longEdge = Math.max(val.width, val.height);
    const maxLongEdge = Math.round((limits.maxHeight * 16) / 9) * 2; // generous ultrawide allowance
    if (shortEdge > limits.maxHeight || longEdge > Math.max(maxLongEdge, 3840)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['height'],
        message: `${val.storageTier} tier max resolution is ${limits.maxHeight}p`,
      });
    }
    if (val.sizeBytes > limits.maxFileSizeBytes) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['sizeBytes'],
        message: `${val.storageTier} tier max file size is ${Math.round(limits.maxFileSizeBytes / (1024 * 1024))} MB`,
      });
    }
  });

export type InitVideoRequest = z.infer<typeof InitVideoRequestSchema>;

export const CompleteVideoRequestSchema = z.object({
  actualSizeBytes: z.number().int().safe().positive().max(MAX_BYO_FILE_SIZE_BYTES).optional(),
  hasThumbnail: z.boolean().default(false),
  hasTranscript: z.boolean().default(false),
});

export type CompleteVideoRequest = z.infer<typeof CompleteVideoRequestSchema>;

export const RegisterByoRequestSchema = z.object({
  title: z.string().trim().min(1).max(160),
  durationMs: z.number().int().safe().positive().max(MAX_DURATION_MS),
  width: z.number().int().min(160).max(7680),
  height: z.number().int().min(120).max(4320),
  sizeBytes: z.number().int().safe().positive().max(MAX_BYO_FILE_SIZE_BYTES),
  mediaUrl: ByoPublicUrlSchema,
  thumbnailUrl: ByoPublicUrlSchema.optional(),
  transcriptUrl: ByoPublicUrlSchema.optional(),
  existingVideoId: z.string().regex(/^[A-Za-z0-9_-]{8,16}$/).optional(),
});

export type RegisterByoRequest = z.infer<typeof RegisterByoRequestSchema>;

export const CreateCommentRequestSchema = z.object({
  authorName: z.string().trim().min(1).max(64),
  body: z.string().trim().min(1).max(2000),
  timestampMs: z.number().int().safe().nonnegative().max(MAX_DURATION_MS).nullable().optional(),
  parentId: z.string().min(1).max(64).nullable().optional(),
});

export type CreateCommentRequest = z.infer<typeof CreateCommentRequestSchema>;

export const CreateReactionRequestSchema = z.object({
  emoji: z.enum(ALLOWED_REACTIONS),
  timestampMs: z.number().int().safe().nonnegative().max(MAX_DURATION_MS),
});

export type CreateReactionRequest = z.infer<typeof CreateReactionRequestSchema>;

export const CreateReportRequestSchema = z.object({
  reason: z.enum(['spam', 'copyright', 'harassment', 'illegal', 'other']),
  details: z.string().trim().max(1000).optional(),
});

export type CreateReportRequest = z.infer<typeof CreateReportRequestSchema>;

export const RequestMagicLinkSchema = z.object({
  email: z.string().trim().email().max(254),
});

export type RequestMagicLinkRequest = z.infer<typeof RequestMagicLinkSchema>;

export const VerifyMagicLinkSchema = z.object({
  token: z.string().trim().min(16).max(256),
});

export type VerifyMagicLinkRequest = z.infer<typeof VerifyMagicLinkSchema>;

export type UserPlan = 'free' | 'paid' | 'grace';

export interface UserAccountInfo {
  id: string;
  email: string;
  plan: UserPlan;
  storageUsedBytes: number;
  storageSoftCapBytes: number;
  planExpiresAt: number | null;
  hasBillingProfile?: boolean;
}

export interface UploadTarget {
  url: string;
  method: 'PUT';
  headers: Record<string, string>;
}

export interface InitVideoResponse {
  id: string;
  shareUrl: string;
  status: 'uploading';
  expiresAt: number | null;
  objectKey: string;
  mediaUrl: string;
  thumbnailUrl: string;
  transcriptUrl: string | null;
  uploadTargets: {
    video: UploadTarget;
    thumbnail: UploadTarget;
    transcript: UploadTarget | null;
  };
}

export interface PublicComment {
  id: string;
  videoId: string;
  parentId: string | null;
  authorName: string;
  timestampMs: number | null;
  body: string;
  createdAt: number;
}

export interface PublicReaction {
  id: string;
  videoId: string;
  emoji: (typeof ALLOWED_REACTIONS)[number];
  timestampMs: number;
  createdAt: number;
}

export interface PublicVideoPayload {
  id: string;
  title: string;
  durationMs: number;
  width: number;
  height: number;
  sizeBytes: number;
  storageTier: 'free' | 'paid' | 'byo';
  mediaUrl: string | null;
  thumbnailUrl: string | null;
  transcriptUrl: string | null;
  status: 'uploading' | 'active' | 'expired' | 'deleted';
  expiresAt: number | null;
  createdAt: number;
  comments: PublicComment[];
  reactions: PublicReaction[];
}
