import { chromium, type Browser, type Page } from 'playwright-core';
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
 * Connects to a user's running Chrome/Edge via local DevTools port (9222) when enabled,
 * allowing Ammu to read live logged-in tabs (WhatsApp Web, Gmail, any website) and
 * send replies after Sourav Sir's explicit confirmation.
 */
export class BrowserAssistant {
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

  private async withCdpBrowser<T>(fn: (browser: Browser) => Promise<T>): Promise<T> {
    let browser: Browser | null = null;
    try {
      browser = await chromium.connectOverCDP(CDP_ENDPOINT, { timeout: 3000 });
      return await fn(browser);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/ECONNREFUSED|timeout|connect/i.test(msg)) {
        throw new Error(
          'Chrome remote debugging is not active on port 9222. Use capture_and_inspect_screen to read the screen visually, or launch Chrome with --remote-debugging-port=9222 for direct WhatsApp/tab reading.',
        );
      }
      throw err;
    } finally {
      // Disconnect without closing the user's running browser.
      await browser?.close().catch(() => undefined);
    }
  }

  async listTabs(): Promise<BrowserTabInfo[]> {
    try {
      return await this.fetchCdpTargets();
    } catch {
      throw new Error(
        'Chrome remote debugging is not active on port 9222. Launch Chrome with --remote-debugging-port=9222 to list live tabs, or use list_open_windows + capture_and_inspect_screen.',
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
    return this.withCdpBrowser(async (browser) => {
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
    });
  }

  async replyInWhatsApp(contact: string | undefined, message: string): Promise<string> {
    const cleanMsg = message.trim();
    if (!cleanMsg) throw new Error('Message text is empty.');
    return this.withCdpBrowser(async (browser) => {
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
          // Try WhatsApp search box
          const searchBox = page.locator('#side div[contenteditable="true"]').first();
          if ((await searchBox.count()) > 0) {
            await searchBox.click({ timeout: 3000 });
            await page.keyboard.insertText(needle);
            await page.waitForTimeout(500);
            const firstHit = page.locator('#pane-side [role="listitem"]').first();
            if ((await firstHit.count()) > 0) {
              await firstHit.click({ timeout: 4000 });
              await page.waitForTimeout(350);
            } else {
              throw new Error(`Could not find WhatsApp chat matching "${needle}".`);
            }
          } else {
            throw new Error(`Could not find WhatsApp chat matching "${needle}".`);
          }
        }
      }

      const composer = page
        .locator('#main footer div[contenteditable="true"], div[contenteditable="true"][data-tab="10"]')
        .first();
      await composer.waitFor({ state: 'visible', timeout: 5000 });
      await composer.click();
      await page.keyboard.insertText(cleanMsg);
      await page.keyboard.press('Enter');
      return contact?.trim()
        ? `Sent WhatsApp reply to "${contact.trim()}".`
        : 'Sent WhatsApp reply in the open chat.';
    });
  }

  async readSite(rawUrl: string): Promise<{ title: string; url: string; text: string }> {
    const url = validateWebUrl(rawUrl);
    const parsed = new URL(url);
    if (isBlockedInternalHost(parsed.hostname)) {
      throw new Error('Refusing to fetch internal/local network addresses.');
    }

    let browser: Browser | null = null;
    let lastErr: unknown = null;
    for (const opts of [{ headless: true, channel: 'msedge' as const }, { headless: true, channel: 'chrome' as const }, { headless: true }]) {
      try {
        browser = await chromium.launch(opts);
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (!browser) {
      throw new Error(`Could not launch headless browser: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
    }
    try {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15_000 });
      await page.waitForTimeout(800);
      const title = (await page.title().catch(() => '')).slice(0, 140);
      const text = await page.evaluate(() => (document.body?.innerText ?? '').replace(/\s+/g, ' ').trim());
      return { title, url: page.url().slice(0, 300), text: text.slice(0, MAX_TEXT) };
    } finally {
      await browser.close().catch(() => undefined);
    }
  }
}
