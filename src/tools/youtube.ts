import { chromium, type BrowserContext, type Locator, type Page } from 'playwright-core';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const AD_ANCESTORS =
  'ytd-ad-slot-renderer, ytd-promoted-sparkles-web-renderer, ytd-display-ad-renderer, ytd-in-feed-ad-layout-renderer';
// Selector ladder: most specific -> most generic. YouTube drift is absorbed by the last rung.
const RESULT_SELECTORS = [
  'ytd-video-renderer a#video-title',
  'ytd-video-renderer h3 a[href^="/watch"]',
  'a[href^="/watch?v="]',
] as const;
const SKIP_AD = '.ytp-skip-ad-button, .ytp-ad-skip-button-modern, .ytp-ad-skip-button';

export class YouTubeController {
  private ctx: BrowserContext | null = null;
  private launching: Promise<Page> | null = null;

  constructor(
    private readonly profileDir: string,
    private readonly channel: 'msedge' | 'chrome',
    private readonly debugDir: string,
  ) {}

  async play(query: string, signal: AbortSignal): Promise<void> {
    const page = await this.getPage();
    await page.bringToFront();
    await page.goto(`https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`, {
      waitUntil: 'domcontentloaded',
    });
    await this.dismissConsent(page);
    const { loc, href } = await this.firstVideoLink(page);
    if (signal.aborted) return;
    await loc.click({ timeout: 5000 }).catch(() =>
      page.goto(new URL(href, 'https://www.youtube.com').toString(), {
        waitUntil: 'domcontentloaded',
      }),
    );
    await page.waitForURL(/youtube\.com\/watch/, { timeout: 10_000 });
    await page.waitForSelector('video', { state: 'attached', timeout: 10_000 });
    await this.skipAds(page, signal);
    await page.evaluate(() => {
      const v = document.querySelector('video');
      if (v && v.paused) void v.play();
    });
  }

  async control(action: 'play' | 'pause' | 'toggle'): Promise<'playing' | 'paused' | 'no_player'> {
    const page = this.activePage();
    if (!page) return 'no_player';
    return page.evaluate((a) => {
      const v = document.querySelector('video');
      if (!v) return 'no_player' as const;
      const wantPlay = a === 'play' || (a === 'toggle' && v.paused);
      if (wantPlay) void v.play();
      else v.pause();
      return wantPlay ? ('playing' as const) : ('paused' as const);
    }, action);
  }

  isActive(): boolean {
    const p = this.activePage();
    return !!p && /youtube\.com\/watch/.test(p.url());
  }

  async close(): Promise<void> {
    await this.ctx?.close().catch(() => undefined);
    this.ctx = null;
  }

  private activePage(): Page | null {
    return this.ctx?.pages().find((p) => !p.isClosed() && /youtube\.com/.test(p.url())) ?? null;
  }

  private getPage(): Promise<Page> {
    this.launching ??= this.launch().finally(() => {
      this.launching = null;
    });
    return this.launching;
  }

  private async launch(): Promise<Page> {
    if (!this.ctx) {
      const ctx = await chromium.launchPersistentContext(this.profileDir, {
        channel: this.channel,
        headless: false,
        viewport: null,
        ignoreDefaultArgs: ['--enable-automation'],
        args: ['--autoplay-policy=no-user-gesture-required', '--disable-blink-features=AutomationControlled'],
      });
      ctx.on('close', () => {
        this.ctx = null;
      });
      this.ctx = ctx;
    }
    return this.ctx.pages()[0] ?? this.ctx.newPage();
  }

  private async dismissConsent(page: Page): Promise<void> {
    const btn = page.getByRole('button', { name: /^(reject all|accept all|i agree)/i }).first();
    const visible = await btn
      .waitFor({ state: 'visible', timeout: 800 })
      .then(() => true)
      .catch(() => false);
    if (visible) await btn.click().catch(() => undefined);
  }

  private async firstVideoLink(page: Page): Promise<{ loc: Locator; href: string }> {
    for (const sel of RESULT_SELECTORS) {
      const all = page.locator(sel);
      try {
        await all.first().waitFor({ state: 'attached', timeout: 5000 });
      } catch {
        continue;
      }
      const n = Math.min(await all.count(), 10);
      for (let i = 0; i < n; i++) {
        const el = all.nth(i);
        const href = await el.getAttribute('href');
        if (!href?.startsWith('/watch')) continue; // skips /shorts/, channels, playlists
        const isAd = await el.evaluate((e, s) => !!e.closest(s), AD_ANCESTORS);
        if (!isAd) return { loc: el, href };
      }
    }
    mkdirSync(this.debugDir, { recursive: true });
    await page.screenshot({ path: path.join(this.debugDir, `youtube-${Date.now()}.png`) }).catch(() => undefined);
    throw new Error('YouTube layout changed: no playable result found (debug screenshot saved).');
  }

  private async skipAds(page: Page, signal: AbortSignal): Promise<void> {
    const until = Date.now() + 8000;
    while (Date.now() < until && !signal.aborted) {
      const btn = page.locator(SKIP_AD).first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click({ timeout: 1000 }).catch(() => undefined);
        return;
      }
      if ((await page.locator('.ad-showing').count().catch(() => 0)) === 0) return;
      await page.waitForTimeout(500);
    }
  }
}