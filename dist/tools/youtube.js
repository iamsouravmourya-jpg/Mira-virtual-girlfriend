"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.YouTubeController = void 0;
const playwright_core_1 = require("playwright-core");
const node_fs_1 = require("node:fs");
const node_path_1 = __importDefault(require("node:path"));
const AD_ANCESTORS = 'ytd-ad-slot-renderer, ytd-promoted-sparkles-web-renderer, ytd-display-ad-renderer, ytd-in-feed-ad-layout-renderer';
// Selector ladder: most specific -> most generic. YouTube drift is absorbed by the last rung.
const RESULT_SELECTORS = [
    'ytd-video-renderer a#video-title',
    'ytd-video-renderer h3 a[href^="/watch"]',
    'a[href^="/watch?v="]',
];
const SKIP_AD = '.ytp-skip-ad-button, .ytp-ad-skip-button-modern, .ytp-ad-skip-button';
class YouTubeController {
    profileDir;
    channel;
    debugDir;
    ctx = null;
    launching = null;
    constructor(profileDir, channel, debugDir) {
        this.profileDir = profileDir;
        this.channel = channel;
        this.debugDir = debugDir;
    }
    async play(query, signal) {
        const page = await this.getPage();
        await page.bringToFront();
        await page.goto(`https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`, {
            waitUntil: 'domcontentloaded',
        });
        await this.dismissConsent(page);
        const { loc, href } = await this.firstVideoLink(page);
        if (signal.aborted)
            return;
        await loc.click({ timeout: 5000 }).catch(() => page.goto(new URL(href, 'https://www.youtube.com').toString(), {
            waitUntil: 'domcontentloaded',
        }));
        await page.waitForURL(/youtube\.com\/watch/, { timeout: 10_000 });
        await page.waitForSelector('video', { state: 'attached', timeout: 10_000 });
        await this.skipAds(page, signal);
        await page.evaluate(() => {
            const v = document.querySelector('video');
            if (v && v.paused)
                void v.play();
        });
    }
    async control(action) {
        const page = this.activePage();
        if (!page)
            return 'no_player';
        return page.evaluate((a) => {
            const v = document.querySelector('video');
            if (!v)
                return 'no_player';
            const wantPlay = a === 'play' || (a === 'toggle' && v.paused);
            if (wantPlay)
                void v.play();
            else
                v.pause();
            return wantPlay ? 'playing' : 'paused';
        }, action);
    }
    isActive() {
        const p = this.activePage();
        return !!p && /youtube\.com\/watch/.test(p.url());
    }
    async close() {
        await this.ctx?.close().catch(() => undefined);
        this.ctx = null;
    }
    activePage() {
        return this.ctx?.pages().find((p) => !p.isClosed() && /youtube\.com/.test(p.url())) ?? null;
    }
    getPage() {
        this.launching ??= this.launch().finally(() => {
            this.launching = null;
        });
        return this.launching;
    }
    async launch() {
        if (!this.ctx) {
            const ctx = await playwright_core_1.chromium.launchPersistentContext(this.profileDir, {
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
    async dismissConsent(page) {
        const btn = page.getByRole('button', { name: /^(reject all|accept all|i agree)/i }).first();
        const visible = await btn
            .waitFor({ state: 'visible', timeout: 800 })
            .then(() => true)
            .catch(() => false);
        if (visible)
            await btn.click().catch(() => undefined);
    }
    async firstVideoLink(page) {
        for (const sel of RESULT_SELECTORS) {
            const all = page.locator(sel);
            try {
                await all.first().waitFor({ state: 'attached', timeout: 5000 });
            }
            catch {
                continue;
            }
            const n = Math.min(await all.count(), 10);
            for (let i = 0; i < n; i++) {
                const el = all.nth(i);
                const href = await el.getAttribute('href');
                if (!href?.startsWith('/watch'))
                    continue; // skips /shorts/, channels, playlists
                const isAd = await el.evaluate((e, s) => !!e.closest(s), AD_ANCESTORS);
                if (!isAd)
                    return { loc: el, href };
            }
        }
        (0, node_fs_1.mkdirSync)(this.debugDir, { recursive: true });
        await page.screenshot({ path: node_path_1.default.join(this.debugDir, `youtube-${Date.now()}.png`) }).catch(() => undefined);
        throw new Error('YouTube layout changed: no playable result found (debug screenshot saved).');
    }
    async skipAds(page, signal) {
        const until = Date.now() + 8000;
        while (Date.now() < until && !signal.aborted) {
            const btn = page.locator(SKIP_AD).first();
            if (await btn.isVisible().catch(() => false)) {
                await btn.click({ timeout: 1000 }).catch(() => undefined);
                return;
            }
            if ((await page.locator('.ad-showing').count().catch(() => 0)) === 0)
                return;
            await page.waitForTimeout(500);
        }
    }
}
exports.YouTubeController = YouTubeController;
