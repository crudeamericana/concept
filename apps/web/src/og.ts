export interface OgVideoMeta {
  title: string;
  description: string;
  thumbnailUrl?: string | null;
  url: string;
}

export function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

export function buildOgMetaTags(meta: OgVideoMeta): string {
  const lines = [
    `<meta property="og:type" content="video.other" />`,
    `<meta property="og:title" content="${escapeHtmlAttr(meta.title)}" />`,
    `<meta property="og:description" content="${escapeHtmlAttr(meta.description)}" />`,
    `<meta property="og:url" content="${escapeHtmlAttr(meta.url)}" />`,
    `<meta name="twitter:card" content="${meta.thumbnailUrl ? 'summary_large_image' : 'summary'}" />`,
    `<meta name="twitter:title" content="${escapeHtmlAttr(meta.title)}" />`,
  ];

  if (meta.thumbnailUrl) {
    lines.push(`<meta property="og:image" content="${escapeHtmlAttr(meta.thumbnailUrl)}" />`);
    lines.push(`<meta name="twitter:image" content="${escapeHtmlAttr(meta.thumbnailUrl)}" />`);
  }

  return lines.join('\n    ');
}

export function injectOgMeta(html: string, meta: OgVideoMeta): string {
  return html
    .replace('<title>Free Loom Viewer</title>', `<title>${escapeHtmlAttr(meta.title)}</title>`)
    .replace('<!-- OG_META_PLACEHOLDER -->', buildOgMetaTags(meta));
}
