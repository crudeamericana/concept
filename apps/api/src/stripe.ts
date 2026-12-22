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
  if (!signatureHeader || !webhookSecret) return false;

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

  const expected = await computeHmacSha256Hex(webhookSecret, `${timestamp}.${rawBody}`);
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

export async function createStripeCheckoutSession(params: {
  stripeSecretKey: string;
  priceId: string;
  userId: string;
  email: string;
  customerId?: string | null;
  successUrl: string;
  cancelUrl: string;
}): Promise<{ checkoutUrl: string }> {
  const form = new URLSearchParams();
  form.set('mode', 'subscription');
  form.set('line_items[0][price]', params.priceId);
  form.set('line_items[0][quantity]', '1');
  form.set('client_reference_id', params.userId);
  form.set('metadata[user_id]', params.userId);
  form.set('success_url', params.successUrl);
  form.set('cancel_url', params.cancelUrl);
  if (params.customerId) {
    form.set('customer', params.customerId);
  } else {
    form.set('customer_email', params.email);
  }

  const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${params.stripeSecretKey}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
    signal: AbortSignal.timeout(10_000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => res.statusText);
    throw new Error(`Stripe Checkout failed (${res.status}): ${errText}`);
  }

  const data = (await res.json()) as { url?: string };
  if (!data.url) throw new Error('Stripe Checkout did not return a session URL');
  return { checkoutUrl: data.url };
}

export async function createStripePortalSession(params: {
  stripeSecretKey: string;
  customerId: string;
  returnUrl: string;
}): Promise<{ portalUrl: string }> {
  const form = new URLSearchParams();
  form.set('customer', params.customerId);
  form.set('return_url', params.returnUrl);

  const res = await fetch('https://api.stripe.com/v1/billing_portal/sessions', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${params.stripeSecretKey}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
    signal: AbortSignal.timeout(10_000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => res.statusText);
    throw new Error(`Stripe Billing Portal failed (${res.status}): ${errText}`);
  }

  const data = (await res.json()) as { url?: string };
  if (!data.url) throw new Error('Stripe Billing Portal did not return a URL');
  return { portalUrl: data.url };
}
