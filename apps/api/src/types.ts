export interface WorkerEnv {
  DB: D1Database;
  FREE_BUCKET: R2Bucket;
  PAID_BUCKET: R2Bucket;
  FREE_EXPIRY_DAYS?: string;
  PUBLIC_WEB_BASE_URL?: string;
  FREE_MEDIA_BASE_URL?: string;
  PAID_MEDIA_BASE_URL?: string;
  FREE_BUCKET_NAME?: string;
  PAID_BUCKET_NAME?: string;
  // Optional R2 S3 API credentials for direct client-to-R2 SigV4 presigned PUTs
  R2_ACCOUNT_ID?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  // Secret for Worker-proxied upload tokens in local wrangler dev
  UPLOAD_SIGNING_SECRET?: string;
  // Phase 5: Optional email magic-link & Stripe $10/mo Paid Hosting secrets
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;
  ALLOW_DEV_MAGIC_LINK?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_ID_PAID_10?: string;
  STRIPE_PORTAL_CONFIGURATION_ID?: string;
}

export interface UserRow {
  id: string;
  email: string;
  plan: 'free' | 'paid' | 'grace';
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  storage_used_bytes: number;
  plan_expires_at: number | null;
  created_at: number;
}

export interface VideoRow {
  id: string;
  owner_user_id: string | null;
  owner_device_hash: string;
  title: string;
  duration_ms: number;
  width: number;
  height: number;
  size_bytes: number;
  storage_tier: 'free' | 'paid' | 'byo';
  media_url: string;
  thumbnail_url: string | null;
  r2_object_key: string | null;
  transcript_url: string | null;
  status: 'uploading' | 'active' | 'expired' | 'deleted';
  expires_at: number | null;
  created_at: number;
}

export interface CommentRow {
  id: string;
  video_id: string;
  parent_id: string | null;
  author_name: string;
  timestamp_ms: number | null;
  body: string;
  created_at: number;
}

export interface ReactionRow {
  id: string;
  video_id: string;
  emoji: string;
  timestamp_ms: number;
  viewer_fingerprint: string;
  created_at: number;
}

export interface GuideRow {
  id: string;
  owner_user_id: string | null;
  owner_device_hash: string;
  title: string;
  summary: string;
  step_count: number;
  storage_tier: 'free' | 'paid' | 'byo';
  manifest_url: string;
  thumbnail_url: string | null;
  r2_prefix: string | null;
  linked_video_id: string | null;
  status: 'uploading' | 'active' | 'expired' | 'deleted';
  expires_at: number | null;
  created_at: number;
}

export interface GuideCommentRow {
  id: string;
  guide_id: string;
  step_id: string | null;
  author_name: string;
  body: string;
  created_at: number;
}
