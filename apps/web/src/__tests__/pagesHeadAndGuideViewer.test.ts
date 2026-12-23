import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { onRequestHead as videoOnRequestHead } from '../../functions/[id].js';
import { onRequestHead as guideOnRequestHead } from '../../functions/g/[id].js';
import {
  formatGuideDocumentTitle,
  getUploadPollDelayMs,
  GuideViewer,
  MAX_UPLOAD_POLL_RETRIES,
  parseCommentErrorMessage,
  shouldRetryUploadPoll,
} from '../GuideViewer.js';

function makePagesContext(pathname: string, id: string) {
  const next = vi.fn(async () => new Response('static-pass-through', { status: 200 }));
  const assetsFetch = vi.fn(
    async () =>
      new Response('<!doctype html><html><head></head><body>app</body></html>', {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'public, max-age=0, must-revalidate',
          etag: '"abc123"',
          'content-length': '60',
        },
      })
  );
  return {
    ctx: {
      request: new Request(`https://yarn-web-eu6.pages.dev${pathname}`, { method: 'HEAD' }),
      params: { id },
      next,
      env: {
        API_BASE_URL: 'https://yarn-api.example.com',
        ASSETS: { fetch: assetsFetch },
      },
    },
    next,
    assetsFetch,
  };
}

describe('Pages Functions HEAD handlers', () => {
  it('returns noindex/CSP headers and empty body for video HEAD requests', async () => {
    const { ctx, assetsFetch, next } = makePagesContext('/AbCdEf1234', 'AbCdEf1234');
    const res = await videoOnRequestHead(ctx);

    expect(next).not.toHaveBeenCalled();
    expect(assetsFetch).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(res.headers.get('cache-control')).toBe('private, no-cache');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(res.headers.get('etag')).toBeNull();
    expect(await res.text()).toBe('');
  });

  it('returns noindex/CSP headers and empty body for guide HEAD requests', async () => {
    const { ctx, assetsFetch, next } = makePagesContext('/g/GuideId123', 'GuideId123');
    const res = await guideOnRequestHead(ctx);

    expect(next).not.toHaveBeenCalled();
    expect(assetsFetch).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(res.headers.get('cache-control')).toBe('private, no-cache');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(res.headers.get('etag')).toBeNull();
    expect(await res.text()).toBe('');
  });

  it('passes through non-share static paths on HEAD', async () => {
    const videoStatic = makePagesContext('/robots.txt', 'robots.txt');
    const res1 = await videoOnRequestHead(videoStatic.ctx);
    expect(videoStatic.next).toHaveBeenCalledTimes(1);
    expect(res1.status).toBe(200);

    const guideStatic = makePagesContext('/g/bad', 'bad');
    const res2 = await guideOnRequestHead(guideStatic.ctx);
    expect(guideStatic.next).toHaveBeenCalledTimes(1);
    expect(res2.status).toBe(200);
  });
});

describe('GuideViewer helpers and initial render', () => {
  it('formats guide document titles cleanly', () => {
    expect(formatGuideDocumentTitle('Ship Release')).toBe('Ship Release — Yarn');
    expect(formatGuideDocumentTitle('  Deploy Checklist  ')).toBe('Deploy Checklist — Yarn');
    expect(formatGuideDocumentTitle('   ')).toBe('Yarn Guide');
  });

  it('renders loading state safely during SSR', () => {
    const html = renderToStaticMarkup(
      createElement(GuideViewer, { guideId: 'GuideId123', apiBase: 'https://api.yarn.test' })
    );
    expect(html).toContain('Yarn Guide');
    expect(html).toContain('Loading guide…');
  });

  it('computes bounded exponential upload poll delays', () => {
    expect(getUploadPollDelayMs(0)).toBe(3500);
    expect(getUploadPollDelayMs(-2)).toBe(3500);
    expect(getUploadPollDelayMs(Number.NaN)).toBe(3500);
    expect(getUploadPollDelayMs(1)).toBe(5250);
    expect(getUploadPollDelayMs(2)).toBe(7875);
    expect(getUploadPollDelayMs(3)).toBe(11813);
    expect(getUploadPollDelayMs(4)).toBe(15000);
    expect(getUploadPollDelayMs(10)).toBe(15000);
  });

  it('retries upload polls only on transient errors within the retry cap', () => {
    expect(shouldRetryUploadPoll(null, 0)).toBe(true);
    expect(shouldRetryUploadPoll(429, 0)).toBe(true);
    expect(shouldRetryUploadPoll(500, MAX_UPLOAD_POLL_RETRIES - 1)).toBe(true);
    expect(shouldRetryUploadPoll(503, MAX_UPLOAD_POLL_RETRIES)).toBe(false);
    expect(shouldRetryUploadPoll(null, MAX_UPLOAD_POLL_RETRIES)).toBe(false);
    expect(shouldRetryUploadPoll(404, 0)).toBe(false);
    expect(shouldRetryUploadPoll(410, 0)).toBe(false);
    expect(shouldRetryUploadPoll(422, 0)).toBe(false);
  });

  it('extracts trimmed server comment error messages with safe fallback', () => {
    expect(parseCommentErrorMessage({ error: 'Too many comments. Please wait a moment.' })).toBe(
      'Too many comments. Please wait a moment.'
    );
    expect(parseCommentErrorMessage({ error: '  Cannot comment on an expired guide.  ' })).toBe(
      'Cannot comment on an expired guide.'
    );
    expect(parseCommentErrorMessage({ error: '   ' })).toBe('Could not post comment.');
    expect(parseCommentErrorMessage({ error: 123 })).toBe('Could not post comment.');
    expect(parseCommentErrorMessage(null)).toBe('Could not post comment.');
    expect(parseCommentErrorMessage('plain text')).toBe('Could not post comment.');
  });
});
