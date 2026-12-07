// Browser host: one persistent Chromium context per login (credential id).
// Headed when a display exists (for example under xvfb-run), else headless.
import { chromium, type BrowserContext, type Page } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

export function resolveExecutable(): string | undefined {
  if (process.env.BW_CHROME_PATH) return process.env.BW_CHROME_PATH;
  try {
    if (fs.existsSync(chromium.executablePath())) return undefined; // bundled Playwright Chromium
  } catch {
    /* not installed */
  }
  for (const p of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

/**
 * Chrome's session-restore files can hold form field values. We do not need
 * session restore (cookies live elsewhere), so delete them on open and close.
 */
export function clearSessionFiles(profileDir: string) {
  for (const p of ['Default/Sessions', 'Default/Current Session', 'Default/Current Tabs', 'Default/Last Session', 'Default/Last Tabs']) {
    fs.rmSync(path.join(profileDir, p), { recursive: true, force: true });
  }
}

export const isHeadless = () => (process.env.BW_HEADLESS ? process.env.BW_HEADLESS === '1' : !process.env.DISPLAY);

export class BrowserHost {
  private contexts = new Map<string, Promise<BrowserContext>>();

  constructor(private profilesDir: string) {}

  /** Open (or reuse) the persistent context for a login. */
  async open(profileId: string): Promise<Page> {
    let ctx = this.contexts.get(profileId);
    if (!ctx) {
      ctx = this.launch(profileId);
      this.contexts.set(profileId, ctx);
      ctx.catch(() => this.contexts.delete(profileId));
    }
    const c = await ctx;
    const page = c.pages()[0] ?? (await c.newPage());
    return page;
  }

  page(profileId: string): Promise<Page> | undefined {
    const ctx = this.contexts.get(profileId);
    return ctx?.then((c) => c.pages()[0]);
  }

  private async launch(profileId: string): Promise<BrowserContext> {
    const dir = path.join(this.profilesDir, profileId.replace(/[^\w-]/g, '_'));
    fs.mkdirSync(path.join(dir, 'Default'), { recursive: true });
    // Turn off the password manager and autofill, so Chrome never stores typed secrets.
    const prefsFile = path.join(dir, 'Default', 'Preferences');
    if (!fs.existsSync(prefsFile)) {
      fs.writeFileSync(
        prefsFile,
        JSON.stringify({ credentials_enable_service: false, profile: { password_manager_enabled: false }, autofill: { profile_enabled: false, credit_card_enabled: false } }),
      );
    }
    clearSessionFiles(dir);
    const ctx = await chromium.launchPersistentContext(dir, {
      headless: isHeadless(),
      executablePath: resolveExecutable(),
      viewport: { width: 1280, height: 800 },
      args: ['--no-first-run', '--no-default-browser-check', '--disable-features=PasswordManagerOnboarding,AutofillServerCommunication', '--password-store=basic', '--disable-session-crashed-bubble'],
    });
    ctx.setDefaultTimeout(15_000);
    // tsx/esbuild "keepNames" wraps functions with __name(); functions we pass to
    // page.evaluate need it to exist in the page.
    await ctx.addInitScript('globalThis.__name = globalThis.__name || ((f) => f);');
    return ctx;
  }

  async close(profileId: string) {
    const ctx = this.contexts.get(profileId);
    this.contexts.delete(profileId);
    if (ctx) await (await ctx).close().catch(() => {});
    clearSessionFiles(path.join(this.profilesDir, profileId.replace(/[^\w-]/g, '_')));
  }

  async closeAll() {
    await Promise.all([...this.contexts.keys()].map((k) => this.close(k)));
  }
}
