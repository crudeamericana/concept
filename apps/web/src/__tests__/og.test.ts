import { describe, expect, it } from 'vitest';
import { injectOgMeta } from '../og.js';

describe('OpenGraph edge injector', () => {
  it('injects escaped OG title, description, and thumbnail meta tags', () => {
    const template = `<!doctype html><html><head><title>Yarn Viewer</title><!-- OG_META_PLACEHOLDER --></head><body></body></html>`;
    const rendered = injectOgMeta(template, {
      title: 'Fix "login" & <auth> flow',
      description: 'Watch and comment',
      thumbnailUrl: 'https://free-media.yarn.example/v/abc/thumb.jpg',
      url: 'https://v.yarn.example/abc1234567',
    });

    expect(rendered).toContain('<title>Fix &quot;login&quot; &amp; &lt;auth&gt; flow</title>');
    expect(rendered).toContain('property="og:type" content="video.other"');
    expect(rendered).toContain('name="twitter:description" content="Watch and comment"');
    expect(rendered).toContain('property="og:image" content="https://free-media.yarn.example/v/abc/thumb.jpg"');
    expect(rendered).toContain('name="twitter:card" content="summary_large_image"');
  });

  it('supports ogType="article" for guides', () => {
    const template = `<!doctype html><html><head><title>Yarn Viewer</title><!-- OG_META_PLACEHOLDER --></head><body></body></html>`;
    const rendered = injectOgMeta(template, {
      title: 'Deploy Runbook',
      description: '5-step guide',
      url: 'https://v.yarn.example/g/guide12345',
      ogType: 'article',
    });

    expect(rendered).toContain('property="og:type" content="article"');
    expect(rendered).toContain('name="twitter:description" content="5-step guide"');
    expect(rendered).toContain('name="twitter:card" content="summary"');
  });

  it('prevents String.prototype.replace $&/$`/$\' injection and rejects non-HTTPS thumbnail URLs', () => {
    const template = `<!doctype html><html><head><title>Yarn Viewer</title><!-- OG_META_PLACEHOLDER --></head><body>OK</body></html>`;
    const rendered = injectOgMeta(template, {
      title: "Price $100 $& $' $$ test",
      description: "Desc $' $`",
      thumbnailUrl: 'javascript:alert(1)',
      url: 'https://v.yarn.example/abc1234567',
    });

    expect(rendered).toContain('<title>Price $100 $&amp; $&#39; $$ test</title>');
    expect(rendered).toContain('content="Desc $&#39; $`"');
    expect(rendered).not.toContain('OG_META_PLACEHOLDER');
    expect(rendered).not.toContain('javascript:');
    expect(rendered).not.toContain('property="og:image"');
    expect(rendered).toContain('<body>OK</body>');
  });
});

