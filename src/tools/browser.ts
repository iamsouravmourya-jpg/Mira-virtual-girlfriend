import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import type { FailureMemory } from '../core/memory/failure-memory';
import { htmlToCleanMarkdown, wrapUntrustedWebData } from '../core/www/markdown';
import { safeHttpGet } from '../core/www/net-guard';
import type { CivicFirewall } from '../main/security/firewall';
import { isBlockedInternalHost, validateWebUrl } from './desktop';

const CDP_ENDPOINT = 'http://127.0.0.1:9222';
const MAX_TEXT = 4000;

export interface BrowserTabInfo {
  id: string;
  title: string;
  url: string;
  type: string;
}

export interface WhatsAppChatSnippet {
  chat: string;
  preview: string;
  unread: boolean;
}

interface CdpTarget {
  id?: string;
  title?: string;
  url?: string;
  type?: string;
}

/**
 * Pooled browser assistant:
 * - Reuses a persistent CDP connection (`connectOverCDP`) without closing the user's browser.
 * - Pools a single headless Chromium context for JS-rendered sites after attempting fast SSRF-checked fetch.
 * - Consults FailureMemory (`selector_memory`) and records working selectors/failures automatically.
 */
export class BrowserAssistant {
  private cdpBrowser: Browser | null = null;
  private headlessBrowser: Browser | null = null;

  constructor(
    private readonly deps: {
      firewall?: CivicFirewall;
      failureMemory?: FailureMemory;
    } = {},
  ) {}

  private async fetchCdpTargets(): Promise<BrowserTabInfo[]> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1800);
    try {
      const res = await fetch(`${CDP_ENDPOINT}/json/list`, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`CDP HTTP ${res.status}`);
      const raw = (await res.json()) as CdpTarget[];
      return raw
        .filter((t) => t.type === 'page' && typeof t.url === 'string' && /^https?:/i.test(t.url))
        .slice(0, 30)
        .map((t) => ({
          id: String(t.id ?? ''),
          title: String(t.title ?? '').slice(0, 140),
          url: String(t.url ?? '').slice(0, 300),
          type: String(t.type ?? 'page'),
        }));
    } finally {
      clearTimeout(timer);
    }
  }

  private async getCdpBrowser(): Promise<Browser> {
    if (this.cdpBrowser && this.cdpBrowser.isConnected()) {
      return this.cdpBrowser;
    }
    this.cdpBrowser = null;
    try {
      const browser = await chromium.connectOverCDP(CDP_ENDPOINT, { timeout: 3000 });
      browser.on('disconnected', () => {
        if (this.cdpBrowser === browser) this.cdpBrowser = null;
      });
      this.cdpBrowser = browser;
      return browser;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/ECONNREFUSED|timeout|connect/i.test(msg)) {
        throw new Error(
          'Chrome remote debugging is not active on port 9222. Use uia_inspect / capture_and_inspect_screen, or launch Chrome with --remote-debugging-port=9222.',
        );
      }
      throw err;
    }
  }

  private async getHeadlessBrowser(): Promise<Browser> {
    if (this.headlessBrowser && this.headlessBrowser.isConnected()) {
      return this.headlessBrowser;
    }
    let lastErr: unknown = null;
    for (const opts of [
      { headless: true, channel: 'msedge' as const },
      { headless: true, channel: 'chrome' as const },
      { headless: true },
    ]) {
      try {
        const b = await chromium.launch(opts);
        b.on('disconnected', () => {
          if (this.headlessBrowser === b) this.headlessBrowser = null;
        });
        this.headlessBrowser = b;
        return b;
      } catch (err) {
        lastErr = err;
      }
    }
    throw new Error(
      `Could not launch headless browser: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
    );
  }

  async close(): Promise<void> {
    if (this.cdpBrowser) {
      await this.cdpBrowser.close().catch(() => undefined);
      this.cdpBrowser = null;
    }
    if (this.headlessBrowser) {
      await this.headlessBrowser.close().catch(() => undefined);
      this.headlessBrowser = null;
    }
  }

  async listTabs(): Promise<BrowserTabInfo[]> {
    try {
      return await this.fetchCdpTargets();
    } catch {
      throw new Error(
        'Chrome remote debugging is not active on port 9222. Launch Chrome with --remote-debugging-port=9222 to list live tabs, or use list_open_windows + uia_inspect.',
      );
    }
  }

  private pickPage(browser: Browser, query?: string): Page | null {
    const pages = browser.contexts().flatMap((c) => c.pages());
    if (!pages.length) return null;
    const q = query?.trim().toLowerCase();
    if (!q) return pages[0] ?? null;
    return (
      pages.find((p) => p.url().toLowerCase().includes(q)) ??
      pages.find((p) => p.url().toLowerCase().includes('whatsapp') && q.includes('whatsapp')) ??
      null
    );
  }

  async readTab(query?: string): Promise<{
    title: string;
    url: string;
    text: string;
    whatsappChats?: WhatsAppChatSnippet[];
    whatsappMessages?: string[];
  }> {
    const browser = await this.getCdpBrowser();
    let page = this.pickPage(browser, query);
    if (!page && query) {
      const q = query.trim().toLowerCase();
      for (const p of browser.contexts().flatMap((c) => c.pages())) {
        const title = (await p.title().catch(() => '')).toLowerCase();
        if (title.includes(q)) {
          page = p;
          break;
        }
      }
    }
    if (!page) {
      throw new Error(query ? `No open browser tab matched "${query}".` : 'No open browser tab found.');
    }

    const title = (await page.title().catch(() => '')).slice(0, 140);
    const url = page.url().slice(0, 300);

    if (/web\.whatsapp\.com/i.test(url)) {
      const wa = await page.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('#pane-side [role="listitem"]')).slice(0, 12);
        const chats = rows
          .map((row) => {
            const raw = (row as HTMLElement).innerText.replace(/\s+/g, ' ').trim();
            const unread = Boolean(
              row.querySelector('[aria-label*="unread" i], [data-testid="icon-unread-count"]'),
            );
            return { chat: raw.slice(0, 60), preview: raw.slice(0, 180), unread };
          })
          .filter((c) => c.preview.length > 0);
        const msgNodes = Array.from(document.querySelectorAll('#main [data-pre-plain-text], #main .copyable-text')).slice(-14);
        const messages = msgNodes
          .map((n) => {
            const meta = n.getAttribute('data-pre-plain-text') ?? '';
            const body = ((n as HTMLElement).innerText ?? '').replace(/\s+/g, ' ').trim();
            return `${meta}${body}`.slice(0, 260);
          })
          .filter(Boolean);
        const fallbackText = (document.body?.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 3200);
        return { chats, messages, fallbackText };
      });
      return {
        title,
        url,
        text: wa.fallbackText,
        whatsappChats: wa.chats,
        whatsappMessages: wa.messages,
      };
    }

    const text = await page.evaluate(() => (document.body?.innerText ?? '').replace(/\s+/g, ' ').trim());
    return { title, url, text: text.slice(0, MAX_TEXT) };
  }

  private async locateWithMemory(page: Page, origin: string, intentKey: string, fallbacks: string[]) {
    const remembered = this.deps.failureMemory?.bestSelectors(origin, intentKey, 3).map((s) => s.selectorValue) ?? [];
    const candidates = [...new Set([...remembered, ...fallbacks])];
    for (const sel of candidates) {
      const loc = page.locator(sel).first();
      if ((await loc.count().catch(() => 0)) > 0) {
        return { loc, sel };
      }
    }
    return null;
  }

  async replyInWhatsApp(contact: string | undefined, message: string): Promise<string> {
    const cleanMsg = message.trim();
    if (!cleanMsg) throw new Error('Message text is empty.');
    const browser = await this.getCdpBrowser();
    const page = this.pickPage(browser, 'whatsapp');
    if (!page) throw new Error('WhatsApp Web tab is not open in Chrome.');
    await page.bringToFront();

    if (contact?.trim()) {
      const needle = contact.trim();
      const item = page.locator('#pane-side [role="listitem"]').filter({ hasText: needle }).first();
      if ((await item.count()) > 0) {
        await item.click({ timeout: 4000 });
        await page.waitForTimeout(350);
      } else {
        const searchHit = await this.locateWithMemory(page, 'web.whatsapp.com', 'search_input', [
          '#side div[contenteditable="true"]',
          'div[aria-label="Search input textbox"][contenteditable="true"]',
        ]);
        if (searchHit) {
          await searchHit.loc.click({ timeout: 3000 });
          await page.keyboard.insertText(needle);
          await page.waitForTimeout(500);
          const firstHit = page.locator('#pane-side [role="listitem"]').first();
          if ((await firstHit.count()) > 0) {
            await firstHit.click({ timeout: 4000 });
            await page.waitForTimeout(350);
            this.deps.failureMemory?.recordSelectorOutcome({
              appOrOrigin: 'web.whatsapp.com',
              intentKey: 'search_input',
              strategy: 'css',
              selectorValue: searchHit.sel,
              success: true,
            });
          } else {
            this.deps.failureMemory?.recordSelectorOutcome({
              appOrOrigin: 'web.whatsapp.com',
              intentKey: 'search_input',
              strategy: 'css',
              selectorValue: searchHit.sel,
              success: false,
            });
            throw new Error(`Could not find WhatsApp chat matching "${needle}".`);
          }
        } else {
          throw new Error(`Could not find WhatsApp chat matching "${needle}".`);
        }
      }
    }

    const composerHit = await this.locateWithMemory(page, 'web.whatsapp.com', 'message_composer', [
      '#main footer div[contenteditable="true"]',
      'div[contenteditable="true"][data-tab="10"]',
      'div[aria-label="Type a message"][contenteditable="true"]',
    ]);
    if (!composerHit) {
      this.deps.failureMemory?.recordLesson({
        domain: 'browser',
        targetKey: 'web.whatsapp.com#message_composer',
        errorSignature: 'composer_not_found',
        remediation: 'Verify a chat thread is open before sending or inspect DOM.',
      });
      throw new Error('Could not locate WhatsApp message composer box.');
    }

    await composerHit.loc.waitFor({ state: 'visible', timeout: 5000 });
    await composerHit.loc.click();
    await page.keyboard.insertText(cleanMsg);
    await page.keyboard.press('Enter');
    this.deps.failureMemory?.recordSelectorOutcome({
      appOrOrigin: 'web.whatsapp.com',
      intentKey: 'message_composer',
      strategy: 'css',
      selectorValue: composerHit.sel,
      success: true,
    });
    return contact?.trim()
      ? `Sent WhatsApp reply to "${contact.trim()}".`
      : 'Sent WhatsApp reply in the open chat.';
  }

  async readSite(rawUrl: string): Promise<{ title: string; url: string; text: string }> {
    const url = validateWebUrl(rawUrl);
    if (this.deps.firewall) {
      await this.deps.firewall.assertSafePublicUrl(url);
    } else {
      const parsed = new URL(url);
      if (isBlockedInternalHost(parsed.hostname)) {
        throw new Error('Refusing to fetch internal/local network addresses.');
      }
    }

    // Fast path: DNS-pinned HTTP fetch + clean Markdown extraction (zero DNS rebinding TOCTOU)
    try {
      const res = await safeHttpGet(url, { timeoutMs: 7500, maxBytes: 2 * 1024 * 1024 });
      const ct = res.contentType.toLowerCase();
      if (res.status >= 200 && res.status < 300 && (ct.includes('text/html') || ct.includes('text/plain'))) {
        const extracted = ct.includes('text/html')
          ? htmlToCleanMarkdown(res.body, MAX_TEXT)
          : { title: res.url, description: '', markdown: res.body.slice(0, MAX_TEXT) };
        if (extracted.markdown.length >= 200) {
          return {
            title: extracted.title || url,
            url: res.url.slice(0, 300),
            text: wrapUntrustedWebData(extracted.markdown, { source: 'browser_read_site', url: res.url }),
          };
        }
      }
    } catch {
      /* fall through to pooled headless context for JS-rendered SPAs */
    }

    const browser = await this.getHeadlessBrowser();
    let ctx: BrowserContext | null = null;
    try {
      ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15_000 });
      await page.waitForTimeout(700);
      const title = (await page.title().catch(() => '')).slice(0, 140);
      const text = await page.evaluate(() => (document.body?.innerText ?? '').replace(/\s+/g, ' ').trim());
      return {
        title,
        url: page.url().slice(0, 300),
        text: wrapUntrustedWebData(text.slice(0, MAX_TEXT), { source: 'browser_spa', url: page.url() }),
      };
    } finally {
      await ctx?.close().catch(() => undefined);
    }
  }
}
