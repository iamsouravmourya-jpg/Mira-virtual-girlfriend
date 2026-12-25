import type { KnowledgeGraph } from '../memory/knowledge-graph';
import { decodeHtmlEntities, htmlToCleanMarkdown, wrapUntrustedWebData } from './markdown';
import { safeHttpGet, resolveAndVerifyPublicUrl } from './net-guard';

export type KnowledgeVolatility = 'static' | 'live';
export type SearchAdapterName = 'tavily' | 'brave' | 'google_cse' | 'searxng' | 'duckduckgo' | 'kg_cache';

export interface KnowledgeSearchHit {
  title: string;
  url: string;
  snippet: string;
  source: SearchAdapterName;
}

export interface KnowledgeSearchResult {
  query: string;
  volatility: KnowledgeVolatility;
  adapter: SearchAdapterName;
  cached: boolean;
  fetchedAt: number;
  ttlMs: number;
  hits: KnowledgeSearchHit[];
  fencedMarkdown: string;
}

export interface CleanPageResult {
  url: string;
  title: string;
  description: string;
  volatility: KnowledgeVolatility;
  cached: boolean;
  fetchedAt: number;
  ttlMs: number;
  markdown: string;
  fencedMarkdown: string;
}

export interface HeadlessKnowledgeConfig {
  tavilyApiKey?: string;
  braveApiKey?: string;
  googleCseApiKey?: string;
  googleCseCx?: string;
  searxngUrl?: string;
  kg?: KnowledgeGraph;
  log?: (msg: string) => void;
}

const LIVE_TTL_MS = 20 * 60_000; // 20 min for current/ongoing facts (news, CVEs, prices, releases)
const STATIC_TTL_MS = 30 * 24 * 60 * 60_000; // 30 days for evergreen docs/historical facts

const LIVE_QUERY_RE =
  /\b(today|tonight|latest|current|currently|now|live|news|breaking|price|stock|market|weather|score|cve|vulnerability|advisory|outage|release|version|update|updated|2025|2026|2027|aaj|abhi|taza|taaza|recent)\b/i;

export function classifyVolatility(queryOrText: string): KnowledgeVolatility {
  return LIVE_QUERY_RE.test(queryOrText) ? 'live' : 'static';
}

export function ttlForVolatility(v: KnowledgeVolatility): number {
  return v === 'live' ? LIVE_TTL_MS : STATIC_TTL_MS;
}

function canonicalSearchKey(query: string): string {
  return `web_search:${query.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 140)}`;
}

function canonicalPageKey(url: string): string {
  return `web_page:${url.trim().toLowerCase().slice(0, 240)}`;
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function unwrapDdgRedirect(href: string): string {
  const clean = decodeHtmlEntities(href).trim();
  const absolute = clean.startsWith('//') ? `https:${clean}` : clean;
  try {
    const parsed = new URL(absolute);
    if (parsed.hostname.includes('duckduckgo.com')) {
      const uddg = parsed.searchParams.get('uddg');
      if (uddg && /^https?:\/\//i.test(uddg)) return uddg;
    }
  } catch {
    /* keep raw */
  }
  return absolute;
}

/**
 * Pure-Node headless WWW knowledge pipeline (zero Electron imports, zero visible browser windows).
 * Supports Tavily -> Brave -> Google CSE -> SearXNG -> DuckDuckGo HTML fallback chain,
 * DNS-pinned SSRF protection on every hop, Layer 3 KG TTL auto-caching, and prompt-injection fencing.
 */
export class HeadlessKnowledgeEngine {
  constructor(private readonly cfg: HeadlessKnowledgeConfig = {}) {}

  private log(msg: string): void {
    this.cfg.log?.(`[www] ${msg}`);
  }

  private formatHitsMarkdown(hits: KnowledgeSearchHit[]): string {
    if (!hits.length) return 'No verified public results returned.';
    return hits
      .map((h, i) => `${i + 1}. **${h.title}**\n   Source: ${h.url}\n   ${h.snippet}`)
      .join('\n\n');
  }

  async searchKnowledge(
    rawQuery: string,
    opts: { limit?: number; forceRefresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<KnowledgeSearchResult> {
    const query = rawQuery.trim();
    if (!query) throw new Error('Search query is empty.');
    const limit = Math.min(10, Math.max(1, opts.limit ?? 5));
    const volatility = classifyVolatility(query);
    const ttlMs = ttlForVolatility(volatility);
    const cacheKey = canonicalSearchKey(query);

    // 1. Check Layer 3 Knowledge Graph TTL cache first
    if (!opts.forceRefresh && this.cfg.kg) {
      const cached = this.cfg.kg.findFreshExternalFact(cacheKey);
      if (cached) {
        const storedHits = Array.isArray(cached.attributes.hits)
          ? (cached.attributes.hits as KnowledgeSearchHit[]).slice(0, limit)
          : [];
        if (storedHits.length > 0) {
          const md = this.formatHitsMarkdown(storedHits);
          return {
            query,
            volatility: cached.volatility ?? volatility,
            adapter: 'kg_cache',
            cached: true,
            fetchedAt: cached.fetchedAt ?? cached.updatedAt,
            ttlMs: cached.ttlMs ?? ttlMs,
            hits: storedHits,
            fencedMarkdown: wrapUntrustedWebData(md, {
              source: `kg_cache:${String(cached.attributes.adapter ?? 'web')}`,
              fetchedAt: cached.fetchedAt ?? cached.updatedAt,
            }),
          };
        }
      }
    }

    // 2. Execute multi-adapter fallback chain
    const adapters: Array<{
      name: SearchAdapterName;
      enabled: boolean;
      run: () => Promise<KnowledgeSearchHit[]>;
    }> = [
      {
        name: 'tavily',
        enabled: Boolean(this.cfg.tavilyApiKey),
        run: () => this.searchTavily(query, limit, opts.signal),
      },
      {
        name: 'brave',
        enabled: Boolean(this.cfg.braveApiKey),
        run: () => this.searchBrave(query, limit, opts.signal),
      },
      {
        name: 'google_cse',
        enabled: Boolean(this.cfg.googleCseApiKey && this.cfg.googleCseCx),
        run: () => this.searchGoogleCse(query, limit, opts.signal),
      },
      {
        name: 'searxng',
        enabled: Boolean(this.cfg.searxngUrl),
        run: () => this.searchSearxng(query, limit, opts.signal),
      },
      {
        name: 'duckduckgo',
        enabled: true,
        run: () => this.searchDuckDuckGo(query, limit, opts.signal),
      },
    ];

    let lastErr: unknown = null;
    for (const adapter of adapters) {
      if (!adapter.enabled) continue;
      try {
        const hits = await adapter.run();
        if (hits.length > 0) {
          const now = Date.now();
          this.cfg.kg?.upsertExternalFact({
            canonicalKey: cacheKey,
            type: 'web_search',
            name: query.slice(0, 120),
            sourceUrl: hits[0]!.url,
            volatility,
            ttlMs,
            fetchedAt: now,
            attributes: { query, adapter: adapter.name, hits },
            confidence: volatility === 'live' ? 0.78 : 0.88,
          });
          const md = this.formatHitsMarkdown(hits);
          return {
            query,
            volatility,
            adapter: adapter.name,
            cached: false,
            fetchedAt: now,
            ttlMs,
            hits,
            fencedMarkdown: wrapUntrustedWebData(md, { source: adapter.name, fetchedAt: now }),
          };
        }
      } catch (err) {
        lastErr = err;
        this.log(`adapter ${adapter.name} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    throw new Error(
      `All headless web search adapters failed for "${query}": ${lastErr instanceof Error ? lastErr.message : 'no results'}`,
    );
  }

  async fetchCleanMarkdown(
    rawUrl: string,
    opts: { maxChars?: number; forceRefresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<CleanPageResult> {
    const maxChars = Math.min(12_000, Math.max(400, opts.maxChars ?? 6000));
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Blocked URL scheme: ${parsed.protocol}`);
    }
    const normalizedUrl = parsed.toString();
    const cacheKey = canonicalPageKey(normalizedUrl);

    if (!opts.forceRefresh && this.cfg.kg) {
      const cached = this.cfg.kg.findFreshExternalFact(cacheKey);
      if (cached && typeof cached.attributes.markdown === 'string') {
        const md = cached.attributes.markdown.slice(0, maxChars);
        const fetchedAt = cached.fetchedAt ?? cached.updatedAt;
        return {
          url: cached.sourceUrl ?? normalizedUrl,
          title: cached.name,
          description: String(cached.attributes.description ?? ''),
          volatility: cached.volatility ?? 'static',
          cached: true,
          fetchedAt,
          ttlMs: cached.ttlMs ?? STATIC_TTL_MS,
          markdown: md,
          fencedMarkdown: wrapUntrustedWebData(md, {
            source: 'kg_cache:page',
            url: cached.sourceUrl ?? normalizedUrl,
            fetchedAt,
          }),
        };
      }
    }

    const res = await safeHttpGet(normalizedUrl, {
      timeoutMs: 9000,
      maxBytes: 2 * 1024 * 1024,
      signal: opts.signal,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`HTTP ${res.status} fetching ${res.url}`);
    }

    const ct = res.contentType.toLowerCase();
    const extracted =
      ct.includes('text/html') || ct.includes('application/xhtml')
        ? htmlToCleanMarkdown(res.body, maxChars)
        : {
            title: res.url,
            description: '',
            markdown: res.body.slice(0, maxChars),
          };

    const volatility = classifyVolatility(`${extracted.title} ${res.url}`);
    const ttlMs = ttlForVolatility(volatility);
    const now = Date.now();

    if (extracted.markdown.length >= 40) {
      this.cfg.kg?.upsertExternalFact({
        canonicalKey: cacheKey,
        type: 'web_page',
        name: (extracted.title || res.url).slice(0, 140),
        sourceUrl: res.url,
        volatility,
        ttlMs,
        fetchedAt: now,
        attributes: {
          description: extracted.description,
          markdown: extracted.markdown.slice(0, 6000),
          contentType: res.contentType,
        },
        confidence: volatility === 'live' ? 0.78 : 0.9,
      });
    }

    return {
      url: res.url,
      title: extracted.title || res.url,
      description: extracted.description,
      volatility,
      cached: false,
      fetchedAt: now,
      ttlMs,
      markdown: extracted.markdown,
      fencedMarkdown: wrapUntrustedWebData(extracted.markdown, {
        source: 'http_markdown',
        url: res.url,
        fetchedAt: now,
      }),
    };
  }

  private async searchTavily(query: string, limit: number, signal?: AbortSignal): Promise<KnowledgeSearchHit[]> {
    const { parsed } = await resolveAndVerifyPublicUrl('https://api.tavily.com/search');
    const res = await fetch(parsed.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: this.cfg.tavilyApiKey,
        query,
        max_results: limit,
        search_depth: 'basic',
      }),
      signal: signal ?? AbortSignal.timeout(7000),
    });
    if (!res.ok) throw new Error(`Tavily HTTP ${res.status}`);
    const data = (await res.json()) as { results?: Array<{ title?: string; url?: string; content?: string }> };
    return (data.results ?? [])
      .filter((r) => typeof r.url === 'string' && /^https?:\/\//i.test(r.url))
      .slice(0, limit)
      .map((r) => ({
        title: String(r.title ?? r.url).slice(0, 160),
        url: String(r.url).slice(0, 400),
        snippet: String(r.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 360),
        source: 'tavily' as const,
      }));
  }

  private async searchBrave(query: string, limit: number, signal?: AbortSignal): Promise<KnowledgeSearchHit[]> {
    const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${limit}`;
    const res = await safeHttpGet(url, {
      timeoutMs: 7000,
      headers: {
        Accept: 'application/json',
        'X-Subscription-Token': this.cfg.braveApiKey!,
      },
      signal,
    });
    if (res.status < 200 || res.status >= 300) throw new Error(`Brave HTTP ${res.status}`);
    const data = JSON.parse(res.body) as {
      web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
    };
    return (data.web?.results ?? [])
      .filter((r) => typeof r.url === 'string' && /^https?:\/\//i.test(r.url))
      .slice(0, limit)
      .map((r) => ({
        title: stripTags(String(r.title ?? r.url)).slice(0, 160),
        url: String(r.url).slice(0, 400),
        snippet: stripTags(String(r.description ?? '')).slice(0, 360),
        source: 'brave' as const,
      }));
  }

  private async searchGoogleCse(query: string, limit: number, signal?: AbortSignal): Promise<KnowledgeSearchHit[]> {
    const url =
      `https://www.googleapis.com/customsearch/v1?key=${encodeURIComponent(this.cfg.googleCseApiKey!)}` +
      `&cx=${encodeURIComponent(this.cfg.googleCseCx!)}&num=${limit}&q=${encodeURIComponent(query)}`;
    const res = await safeHttpGet(url, { timeoutMs: 7000, headers: { Accept: 'application/json' }, signal });
    if (res.status < 200 || res.status >= 300) throw new Error(`Google CSE HTTP ${res.status}`);
    const data = JSON.parse(res.body) as {
      items?: Array<{ title?: string; link?: string; snippet?: string }>;
    };
    return (data.items ?? [])
      .filter((r) => typeof r.link === 'string' && /^https?:\/\//i.test(r.link))
      .slice(0, limit)
      .map((r) => ({
        title: String(r.title ?? r.link).slice(0, 160),
        url: String(r.link).slice(0, 400),
        snippet: String(r.snippet ?? '').replace(/\s+/g, ' ').trim().slice(0, 360),
        source: 'google_cse' as const,
      }));
  }

  private async searchSearxng(query: string, limit: number, signal?: AbortSignal): Promise<KnowledgeSearchHit[]> {
    const base = new URL(this.cfg.searxngUrl!);
    const url = `${base.origin}/search?q=${encodeURIComponent(query)}&format=json`;
    const res = await safeHttpGet(url, {
      timeoutMs: 7000,
      headers: { Accept: 'application/json' },
      allowConfiguredHost: base.hostname,
      signal,
    });
    if (res.status < 200 || res.status >= 300) throw new Error(`SearXNG HTTP ${res.status}`);
    const data = JSON.parse(res.body) as {
      results?: Array<{ title?: string; url?: string; content?: string }>;
    };
    return (data.results ?? [])
      .filter((r) => typeof r.url === 'string' && /^https?:\/\//i.test(r.url))
      .slice(0, limit)
      .map((r) => ({
        title: String(r.title ?? r.url).slice(0, 160),
        url: String(r.url).slice(0, 400),
        snippet: String(r.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 360),
        source: 'searxng' as const,
      }));
  }

  private async searchDuckDuckGo(query: string, limit: number, signal?: AbortSignal): Promise<KnowledgeSearchHit[]> {
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const res = await safeHttpGet(url, { timeoutMs: 8000, signal });
    if (res.status < 200 || res.status >= 300) throw new Error(`DuckDuckGo HTTP ${res.status}`);

    const hits: KnowledgeSearchHit[] = [];
    const blockRe = /<a[^>]*class=["'][^"']*result__a[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    const snipRe = /<a[^>]*class=["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\/a>|<div[^>]*class=["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\/div>/gi;

    const links: Array<{ url: string; title: string; index: number }> = [];
    let m: RegExpExecArray | null;
    while ((m = blockRe.exec(res.body)) !== null && links.length < limit) {
      const target = unwrapDdgRedirect(m[1] ?? '');
      if (!/^https?:\/\//i.test(target)) continue;
      links.push({
        url: target.slice(0, 400),
        title: stripTags(m[2] ?? '').slice(0, 160),
        index: m.index,
      });
    }

    const snippets: Array<{ text: string; index: number }> = [];
    while ((m = snipRe.exec(res.body)) !== null) {
      snippets.push({ text: stripTags(m[1] ?? m[2] ?? '').slice(0, 360), index: m.index });
    }

    for (let i = 0; i < links.length; i++) {
      const cur = links[i]!;
      const nextIdx = links[i + 1]?.index ?? Infinity;
      const snip = snippets.find((s) => s.index > cur.index && s.index < nextIdx)?.text ?? '';
      hits.push({ title: cur.title || cur.url, url: cur.url, snippet: snip, source: 'duckduckgo' });
    }
    return hits;
  }
}
