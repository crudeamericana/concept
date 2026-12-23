const encoder = new TextEncoder();

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function computeHmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return toHex(sig);
}

function constantTimeEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Pure Web Crypto Stripe webhook signature verifier (`Stripe-Signature: t=...,v1=...`)
 * enforcing a +/- 5 minute replay tolerance window and constant-time comparison.
 */
export async function verifyStripeWebhookSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  webhookSecret: string,
  nowSec: number = Math.floor(Date.now() / 1000)
): Promise<boolean> {
  const trimmedSecret = webhookSecret.trim();
  if (!signatureHeader || !trimmedSecret) return false;

  let timestamp: number | null = null;
  const v1Sigs: string[] = [];

  for (const rawPart of signatureHeader.split(',')) {
    const part = rawPart.trim();
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const k = part.slice(0, eqIdx).trim();
    const v = part.slice(eqIdx + 1).trim();
    if (k === 't' && /^\d+$/.test(v)) {
      const parsed = Number(v);
      if (Number.isSafeInteger(parsed)) timestamp = parsed;
    } else if (k === 'v1' && v.length > 0) {
      v1Sigs.push(v);
    }
  }

  if (timestamp === null || v1Sigs.length === 0) return false;
  if (Math.abs(nowSec - timestamp) > 300) return false;

  const expected = await computeHmacSha256Hex(trimmedSecret, `${timestamp}.${rawBody}`);
  return v1Sigs.some((candidate) => constantTimeEquals(candidate, expected));
}

export async function createStripeSignatureHeader(
  rawBody: string,
  webhookSecret: string,
  timestampSec: number = Math.floor(Date.now() / 1000)
): Promise<string> {
  const v1 = await computeHmacSha256Hex(webhookSecret, `${timestampSec}.${rawBody}`);
  return `t=${timestampSec},v1=${v1}`;
}

function extractStripeHttpsUrl(data: unknown, label: string): string {
  const url =
    data !== null && typeof data === 'object' && !Array.isArray(data)
      ? (data as { url?: unknown }).url
      : undefined;
  if (typeof url !== 'string' || !url || url.trim() !== url) {
    throw new Error(`${label} did not return a valid HTTPS URL`);
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${label} did not return a valid HTTPS URL`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`${label} did not return a valid HTTPS URL`);
  }
  return url;
}

async function buildSanitizedStripeError(label: string, res: Response): Promise<Error> {
  const errText = await res.text().catch(() => '');
  const details: string[] = [];
  try {
    const parsed = JSON.parse(errText) as { error?: { type?: unknown; code?: unknown } } | null;
    if (parsed && typeof parsed === 'object' && parsed.error && typeof parsed.error === 'object') {
      if (typeof parsed.error.type === 'string' && parsed.error.type.trim()) {
        details.push(`type=${parsed.error.type.trim().slice(0, 64)}`);
      }
      if (typeof parsed.error.code === 'string' && parsed.error.code.trim()) {
        details.push(`code=${parsed.error.code.trim().slice(0, 64)}`);
      }
    }
  } catch {
    // Do not include raw upstream response bodies in errors/logs.
  }
  const suffix = details.length > 0 ? `: ${details.join(', ')}` : '';
  return new Error(`${label} failed (${res.status})${suffix}`);
}

export async function createStripeCheckoutSession(params: {
  stripeSecretKey: string;
  priceId: string;
  userId: string;
  email: string;
  customerId?: string | null;
  successUrl: string;
  cancelUrl: string;
}): Promise<{ checkoutUrl: string }> {
  const stripeSecretKey = params.stripeSecretKey.trim();
  const priceId = params.priceId.trim();
  const customerId = params.customerId?.trim();
  if (!stripeSecretKey) throw new Error('Stripe secret key is required');
  if (!priceId) throw new Error('Stripe price ID is required');

  const form = new URLSearchParams();
  form.set('mode', 'subscription');
  form.set('line_items[0][price]', priceId);
  form.set('line_items[0][quantity]', '1');
  form.set('client_reference_id', params.userId);
  form.set('metadata[app]', 'yarn');
  form.set('metadata[user_id]', params.userId);
  form.set('subscription_data[metadata][app]', 'yarn');
  form.set('subscription_data[metadata][user_id]', params.userId);
  form.set('success_url', params.successUrl);
  form.set('cancel_url', params.cancelUrl);
  // Stripe Tax: compute sales tax from the customer's billing address
  // (e.g. Washington taxes digital automated services / SaaS).
  form.set('automatic_tax[enabled]', 'true');
  form.set('billing_address_collection', 'required');
  if (customerId) {
    form.set('customer', customerId);
    form.set('customer_update[address]', 'auto');
    form.set('customer_update[name]', 'auto');
  } else {
    form.set('customer_email', params.email);
  }

  const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${stripeSecretKey}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
    signal: AbortSignal.timeout(10_000),
  });

  if (!res.ok) {
    throw await buildSanitizedStripeError('Stripe Checkout', res);
  }

  const data: unknown = await res.json();
  return { checkoutUrl: extractStripeHttpsUrl(data, 'Stripe Checkout') };
}

export async function createStripePortalSession(params: {
  stripeSecretKey: string;
  customerId: string;
  returnUrl: string;
  configurationId?: string;
}): Promise<{ portalUrl: string }> {
  const stripeSecretKey = params.stripeSecretKey.trim();
  const customerId = params.customerId.trim();
  const trimmedConfigId = params.configurationId?.trim();
  if (!stripeSecretKey) throw new Error('Stripe secret key is required');
  if (!customerId) throw new Error('Stripe customer ID is required');

  const form = new URLSearchParams();
  form.set('customer', customerId);
  form.set('return_url', params.returnUrl);
  if (trimmedConfigId) {
    form.set('configuration', trimmedConfigId);
  }

  const res = await fetch('https://api.stripe.com/v1/billing_portal/sessions', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${stripeSecretKey}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
    signal: AbortSignal.timeout(10_000),
  });

  if (!res.ok) {
    throw await buildSanitizedStripeError('Stripe Billing Portal', res);
  }

  const data: unknown = await res.json();
  return { portalUrl: extractStripeHttpsUrl(data, 'Stripe Billing Portal') };
}
