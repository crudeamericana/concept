import { z } from 'zod';
import { ByoPublicUrlSchema } from './api.js';

export type ByoProviderPreset = 'r2' | 's3' | 'b2' | 'custom';

export interface ByoProviderPresetInfo {
  id: ByoProviderPreset;
  name: string;
  defaultRegion: string;
  endpointPlaceholder: string;
  publicBaseUrlPlaceholder: string;
  notes: string;
}

export const BYO_PROVIDER_PRESETS: readonly ByoProviderPresetInfo[] = [
  {
    id: 'r2',
    name: 'Cloudflare R2 ($0 egress)',
    defaultRegion: 'auto',
    endpointPlaceholder: 'https://<account_id>.r2.cloudflarestorage.com',
    publicBaseUrlPlaceholder: 'https://videos.yourdomain.com',
    notes: 'Connect a Custom Domain or r2.dev public URL to your R2 bucket and add the CORS rule below.',
  },
  {
    id: 's3',
    name: 'Amazon S3',
    defaultRegion: 'us-east-1',
    endpointPlaceholder: 'https://s3.us-east-1.amazonaws.com',
    publicBaseUrlPlaceholder: 'https://your-bucket.s3.us-east-1.amazonaws.com',
    notes: 'Ensure public read (or CloudFront distribution) and CORS GET/HEAD access for transcript captions.',
  },
  {
    id: 'b2',
    name: 'Backblaze B2 (S3-compatible)',
    defaultRegion: 'us-west-004',
    endpointPlaceholder: 'https://s3.us-west-004.backblazeb2.com',
    publicBaseUrlPlaceholder: 'https://f004.backblazeb2.com/file/your-bucket',
    notes: 'Use an Application Key scoped to your bucket with read/write permissions.',
  },
  {
    id: 'custom',
    name: 'Custom S3-Compatible (MinIO, Wasabi, Tigris)',
    defaultRegion: 'us-east-1',
    endpointPlaceholder: 'https://s3.example.com',
    publicBaseUrlPlaceholder: 'https://cdn.example.com/your-bucket',
    notes: 'Any S3 SigV4 endpoint supporting PUT/DELETE and public HTTPS range GET requests.',
  },
] as const;

export const BYO_RECOMMENDED_CORS_JSON = JSON.stringify(
  [
    {
      AllowedOrigins: ['*'],
      AllowedMethods: ['GET', 'HEAD'],
      AllowedHeaders: ['Range', 'Content-Type'],
      ExposeHeaders: ['Content-Length', 'Content-Range', 'Accept-Ranges'],
      MaxAgeSeconds: 86400,
    },
  ],
  null,
  2
);

export const ByoConfigInputSchema = z.object({
  provider: z.enum(['r2', 's3', 'b2', 'custom']),
  endpointUrl: ByoPublicUrlSchema,
  bucketName: z
    .string()
    .trim()
    .min(3)
    .max(63)
    .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, 'Invalid S3/R2 bucket name')
    .refine((v) => !v.includes('..') && !/^\d{1,3}(\.\d{1,3}){3}$/.test(v), {
      message: 'Bucket name cannot contain consecutive dots or be formatted as an IP address',
    }),
  region: z.string().trim().min(1).max(64).default('auto'),
  accessKeyId: z.string().trim().min(4).max(128),
  secretAccessKey: z.string().trim().min(8).max(256),
  publicBaseUrl: ByoPublicUrlSchema,
  keyPrefix: z
    .string()
    .trim()
    .max(64)
    .regex(/^[A-Za-z0-9/_-]*$/, 'Key prefix may only contain letters, numbers, /, _, -')
    .transform((v) => v.replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/'))
    .default('yarn'),
});

export type ByoConfigInput = z.infer<typeof ByoConfigInputSchema>;

/** Redacted view safe to render in the desktop UI (never exposes raw secretAccessKey). */
export interface ByoPublicConfig {
  configured: boolean;
  provider: ByoProviderPreset;
  endpointUrl: string;
  bucketName: string;
  region: string;
  accessKeyIdPreview: string;
  hasSecretKey: boolean;
  publicBaseUrl: string;
  keyPrefix: string;
}

export interface ByoConnectionTestResult {
  ok: boolean;
  canWrite: boolean;
  publicHeadOk: boolean;
  range206Ok: boolean;
  corsOk: boolean;
  cleanedUp: boolean;
  probeUrl?: string;
  message: string;
}
