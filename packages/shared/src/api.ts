import { z } from 'zod';
import { ALLOWED_REACTIONS, TIER_LIMITS } from './constants.js';

export const StorageTierSchema = z.enum(['free', 'paid', 'byo']);

export const VideoStatusSchema = z.enum(['uploading', 'active', 'expired', 'deleted']);

const PRIVATE_IPV4_PATTERNS = [
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^169\.254\./,
  /^0\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, // CGNAT
];

/**
 * Validates that a user-supplied BYO media/thumbnail/transcript URL is a safe
 * public HTTPS URL (prevents SSRF, localhost/private-IP links, and scheme injection).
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

  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return false;
  }

  // Reject IPv6 literals (especially loopback/ULA/link-local) and numeric IPv4 literals
  if (host.startsWith('[') || host.includes(':')) return false;
  if (/^\d+$/.test(host)) return false; // Decimal integer IP form

  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    if (PRIVATE_IPV4_PATTERNS.some((re) => re.test(host))) return false;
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
    durationMs: z.number().int().positive(),
    width: z.number().int().min(160).max(7680),
    height: z.number().int().min(120).max(4320),
    sizeBytes: z.number().int().positive(),
    storageTier: z.enum(['free', 'paid']),
    hasTranscript: z.boolean().default(false),
    existingVideoId: z.string().regex(/^[A-Za-z0-9_-]{8,16}$/).optional(),
  })
  .superRefine((val, ctx) => {
    const limits = TIER_LIMITS[val.storageTier];
    if (val.height > limits.maxHeight) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['height'],
        message: `${val.storageTier} tier max height is ${limits.maxHeight}p`,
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
  actualSizeBytes: z.number().int().positive().optional(),
  hasThumbnail: z.boolean().default(false),
  hasTranscript: z.boolean().default(false),
});

export type CompleteVideoRequest = z.infer<typeof CompleteVideoRequestSchema>;

export const RegisterByoRequestSchema = z.object({
  title: z.string().trim().min(1).max(160),
  durationMs: z.number().int().positive(),
  width: z.number().int().min(160).max(7680),
  height: z.number().int().min(120).max(4320),
  sizeBytes: z.number().int().positive(),
  mediaUrl: ByoPublicUrlSchema,
  thumbnailUrl: ByoPublicUrlSchema.optional(),
  transcriptUrl: ByoPublicUrlSchema.optional(),
  existingVideoId: z.string().regex(/^[A-Za-z0-9_-]{8,16}$/).optional(),
});

export type RegisterByoRequest = z.infer<typeof RegisterByoRequestSchema>;

export const CreateCommentRequestSchema = z.object({
  authorName: z.string().trim().min(1).max(64),
  body: z.string().trim().min(1).max(2000),
  timestampMs: z.number().int().nonnegative().nullable().optional(),
  parentId: z.string().min(1).max(64).nullable().optional(),
});

export type CreateCommentRequest = z.infer<typeof CreateCommentRequestSchema>;

export const CreateReactionRequestSchema = z.object({
  emoji: z.enum(ALLOWED_REACTIONS),
  timestampMs: z.number().int().nonnegative(),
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
