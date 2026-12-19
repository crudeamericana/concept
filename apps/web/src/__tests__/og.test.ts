import { describe, expect, it } from 'vitest';
import { injectOgMeta } from '../og.js';

describe('OpenGraph edge injector', () => {
  it('injects escaped OG title, description, and thumbnail meta tags', () => {
    const template = `<!doctype html><html><head><title>Free Loom Viewer</title><!-- OG_META_PLACEHOLDER --></head><body></body></html>`;
    const rendered = injectOgMeta(template, {
      title: 'Fix "login" & <auth> flow',
      description: 'Watch and comment',
      thumbnailUrl: 'https://free-media.freeloom.example/v/abc/thumb.jpg',
      url: 'https://v.freeloom.example/abc1234567',
    });

    expect(rendered).toContain('<title>Fix &quot;login&quot; &amp; &lt;auth&gt; flow</title>');
    expect(rendered).toContain('property="og:image" content="https://free-media.freeloom.example/v/abc/thumb.jpg"');
    expect(rendered).toContain('name="twitter:card" content="summary_large_image"');
  });
});
