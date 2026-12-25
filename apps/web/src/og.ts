export interface OgVideoMeta {
  title: string;
  description: string;
  thumbnailUrl?: string | null;
  url: string;
  ogType?: 'video.other' | 'article';
}

export function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function isSafeHttpsUrl(value: string | null | undefined): value is string {
  if (!value) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function buildOgMetaTags(meta: OgVideoMeta): string {
  const safeThumb = isSafeHttpsUrl(meta.thumbnailUrl) ? meta.thumbnailUrl : null;
  const lines = [
    `<meta property="og:type" content="${meta.ogType ?? 'video.other'}" />`,
    `<meta property="og:title" content="${escapeHtmlAttr(meta.title)}" />`,
    `<meta property="og:description" content="${escapeHtmlAttr(meta.description)}" />`,
    `<meta property="og:url" content="${escapeHtmlAttr(meta.url)}" />`,
    `<meta name="twitter:card" content="${safeThumb ? 'summary_large_image' : 'summary'}" />`,
    `<meta name="twitter:title" content="${escapeHtmlAttr(meta.title)}" />`,
    `<meta name="twitter:description" content="${escapeHtmlAttr(meta.description)}" />`,
  ];

  if (safeThumb) {
    lines.push(`<meta property="og:image" content="${escapeHtmlAttr(safeThumb)}" />`);
    lines.push(`<meta name="twitter:image" content="${escapeHtmlAttr(safeThumb)}" />`);
  }

  return lines.join('\n    ');
}

export function injectOgMeta(html: string, meta: OgVideoMeta): string {
  const safeTitleTag = `<title>${escapeHtmlAttr(meta.title)}</title>`;
  const ogTags = buildOgMetaTags(meta);

  // Use callback replacers so `$` patterns in video titles (`$$`, `$'`, `` $` ``) are never interpreted
  let out = html.replace(/<title>[\s\S]*?<\/title>/i, () => safeTitleTag);
  if (out.includes('<!-- OG_META_PLACEHOLDER -->')) {
    out = out.replace('<!-- OG_META_PLACEHOLDER -->', () => ogTags);
  } else {
    out = out.replace(/<\/head>/i, () => `    ${ogTags}\n  </head>`);
  }
  return out;
}
