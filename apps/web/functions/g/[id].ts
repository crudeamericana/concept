import { injectOgMeta } from '../../src/og.js';

interface PagesContext {
  request: Request;
  params: { id?: string };
  next: () => Promise<Response>;
  env: {
    API_BASE_URL?: string;
    ASSETS: { fetch: (request: Request) => Promise<Response> };
  };
}

const GUIDE_ID_RE = /^[A-Za-z0-9_-]{8,16}$/;

function buildSecurityHeaders(baseHeaders: Headers): Headers {
  const headers = new Headers(baseHeaders);
  headers.delete('content-length');
  headers.delete('content-encoding');
  headers.delete('etag');
  headers.set('Cache-Control', 'private, no-cache');
  headers.set('X-Robots-Tag', 'noindex, nofollow');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set(
    'Content-Security-Policy',
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data: blob:; connect-src 'self' https:; base-uri 'self'; form-action 'self'; object-src 'none'; frame-ancestors 'self'"
  );
  return headers;
}

async function handleRequest(context: PagesContext, isHead: boolean): Promise<Response> {
  const id = context.params.id;
  if (!id || !GUIDE_ID_RE.test(id)) {
    return context.next();
  }

  const assetUrl = new URL('/index.html', context.request.url);
  const baseResponse = await context.env.ASSETS.fetch(new Request(assetUrl.toString()));
  const headers = buildSecurityHeaders(baseResponse.headers);

  if (isHead) {
    await baseResponse.body?.cancel();
    return new Response(null, { status: baseResponse.status, headers });
  }

  const rawApiBase = context.env.API_BASE_URL?.trim();
  if (!rawApiBase) {
    return new Response(baseResponse.body, { status: baseResponse.status, headers });
  }

  let html = await baseResponse.text();
  try {
    const apiBase = rawApiBase.replace(/\/+$/, '');
    const metaRes = await fetch(`${apiBase}/api/v1/guides/${encodeURIComponent(id)}`, {
      signal: AbortSignal.timeout(3000),
    });
    if (metaRes.ok) {
      const guide = (await metaRes.json()) as {
        title?: string;
        summary?: string;
        stepCount?: number;
        thumbnailUrl?: string | null;
        status?: string;
      };
      if (guide.title) {
        const canonicalUrl = `${new URL(context.request.url).origin}/g/${encodeURIComponent(id)}`;
        html = injectOgMeta(html, {
          title: guide.title,
          description:
            guide.status === 'expired'
              ? 'This free-tier guide has expired.'
              : guide.summary || `${guide.stepCount ?? 0}-step guide — created locally with Yarn.`,
          thumbnailUrl: guide.thumbnailUrl ?? null,
          url: canonicalUrl,
          ogType: 'article',
        });
      }
    } else {
      await metaRes.body?.cancel();
    }
  } catch {
    // Gracefully fall back to static HTML shell
  }

  return new Response(html, { status: baseResponse.status, headers });
}

export async function onRequestGet(context: PagesContext): Promise<Response> {
  return handleRequest(context, false);
}

export async function onRequestHead(context: PagesContext): Promise<Response> {
  return handleRequest(context, true);
}
