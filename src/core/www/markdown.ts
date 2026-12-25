export const UNTRUSTED_WEB_BEGIN = '[[UNTRUSTED_WEB_DATA_BEGIN]]';
export const UNTRUSTED_WEB_END = '[[UNTRUSTED_WEB_DATA_END]]';

export interface CleanMarkdownResult {
  title: string;
  description: string;
  markdown: string;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
};

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&([a-z]+);/gi, (m, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? m);
}

function safeMarkdownUrl(raw: string): string | null {
  const cleaned = decodeHtmlEntities(raw).trim();
  if (/^https?:\/\//i.test(cleaned)) {
    return cleaned.replace(/[)\s]/g, (ch) => encodeURIComponent(ch));
  }
  return null;
}

/**
 * Extracts readable article/main HTML and converts it cleanly to compact Markdown
 * without requiring a headless browser.
 */
export function htmlToCleanMarkdown(html: string, maxChars = 6000): CleanMarkdownResult {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = decodeHtmlEntities((titleMatch?.[1] ?? '').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);

  const metaDescMatch =
    html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["'][^>]*>/i) ??
    html.match(/<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["'][^>]*>/i);
  const description = decodeHtmlEntities(metaDescMatch?.[1] ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 320);

  // Focus on primary semantic container when available to cut boilerplate chrome.
  const articleMatch = html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
  const mainMatch = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  const bodyMatch = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  let doc = articleMatch?.[1] ?? mainMatch?.[1] ?? bodyMatch?.[1] ?? html;

  // Strip non-content elements and HTML comments.
  doc = doc
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|canvas|iframe|template|form|button|select|textarea)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(nav|footer|aside)\b[\s\S]*?<\/\1>/gi, ' ');

  // Preserve fenced code blocks before stripping inline markup.
  doc = doc.replace(/<pre\b[^>]*>\s*(?:<code\b[^>]*>)?([\s\S]*?)(?:<\/code>)?\s*<\/pre>/gi, (_m, inner: string) => {
    const code = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).trim();
    return code ? `\n\n\`\`\`\n${code}\n\`\`\`\n\n` : '\n';
  });

  // Inline code
  doc = doc.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => {
    const code = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).trim();
    return code ? `\`${code}\`` : '';
  });

  // Headings
  for (let level = 1; level <= 6; level++) {
    const re = new RegExp(`<h${level}\\b[^>]*>([\\s\\S]*?)<\\/h${level}>`, 'gi');
    doc = doc.replace(re, (_m, inner: string) => {
      const txt = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
      return txt ? `\n\n${'#'.repeat(level)} ${txt}\n\n` : '\n';
    });
  }

  // Links (http/https only to avoid javascript:/data: injection)
  doc = doc.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) => {
    const label = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    const safeUrl = safeMarkdownUrl(href);
    if (!label) return '';
    return safeUrl ? `[${label}](${safeUrl})` : label;
  });

  // Formatting & structural blocks
  doc = doc
    .replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t, inner: string) => {
      const txt = inner.replace(/<[^>]+>/g, '').trim();
      return txt ? `**${txt}**` : '';
    })
    .replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t, inner: string) => {
      const txt = inner.replace(/<[^>]+>/g, '').trim();
      return txt ? `*${txt}*` : '';
    })
    .replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner: string) => {
      const txt = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
      return txt ? `\n\n> ${txt}\n\n` : '\n';
    })
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, '\n- $1')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<hr\s*\/?>/gi, '\n\n---\n\n')
    .replace(/<\/(p|div|section|tr|ul|ol|header|h\d)>/gi, '\n\n')
    .replace(/<[^>]+>/g, ' ');

  const markdown = decodeHtmlEntities(doc)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, maxChars);

  return { title, description, markdown };
}

/**
 * Strips any attacker-supplied fence markers from fetched web text and wraps it
 * inside strict untrusted-data boundaries to resist indirect prompt injection.
 */
export function wrapUntrustedWebData(content: string, meta?: { url?: string; source?: string; fetchedAt?: number }): string {
  const sanitized = content
    .replace(/\[\[\s*UNTRUSTED_WEB_DATA_(?:BEGIN|END)\s*\]\]/gi, '[redacted-fence]')
    .trim();
  const headerParts: string[] = [];
  if (meta?.source) headerParts.push(`source=${meta.source}`);
  if (meta?.url) headerParts.push(`url=${meta.url}`);
  if (meta?.fetchedAt) headerParts.push(`fetchedAt=${new Date(meta.fetchedAt).toISOString()}`);
  const metaLine = headerParts.length ? `${headerParts.join(' | ')}\n` : '';
  return `${UNTRUSTED_WEB_BEGIN}\n${metaLine}${sanitized}\n${UNTRUSTED_WEB_END}`;
}
