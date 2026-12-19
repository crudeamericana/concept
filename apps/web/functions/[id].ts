import { injectOgMeta } from '../src/og.js';

interface PagesContext {
  request: Request;
  params: { id?: string };
  env: {
    API_BASE_URL?: string;
    ASSETS: { fetch: (request: Request) => Promise<Response> };
  };
}

export async function onRequestGet(context: PagesContext): Promise<Response> {
  const id = context.params.id;
  const assetUrl = new URL('/index.html', context.request.url);
  const baseResponse = await context.env.ASSETS.fetch(new Request(assetUrl.toString()));

  const headers = new Headers(baseResponse.headers);
  headers.set('X-Robots-Tag', 'noindex, nofollow');
  headers.set(
    'Content-Security-Policy',
    "default-src 'self'; media-src https: blob:; img-src 'self' https: data: blob:; connect-src 'self' https:; frame-ancestors 'self'"
  );

  if (!id || !context.env.API_BASE_URL) {
    return new Response(baseResponse.body, { status: baseResponse.status, headers });
  }

  let html = await baseResponse.text();
  try {
    const apiBase = context.env.API_BASE_URL.replace(/\/$/, '');
    const metaRes = await fetch(`${apiBase}/api/v1/videos/${encodeURIComponent(id)}`);
    if (metaRes.ok) {
      const video = (await metaRes.json()) as {
        title?: string;
        thumbnailUrl?: string | null;
        status?: string;
      };
      if (video.title) {
        html = injectOgMeta(html, {
          title: video.title,
          description:
            video.status === 'expired'
              ? 'This free-tier recording has expired.'
              : 'Watch and comment on this recording — no account required.',
          thumbnailUrl: video.thumbnailUrl ?? null,
          url: context.request.url,
        });
      }
    }
  } catch {
    // Gracefully fall back to static HTML shell if metadata fetch fails
  }

  return new Response(html, { status: baseResponse.status, headers });
}
