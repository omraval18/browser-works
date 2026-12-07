// Browser tools for the explorer. The driver (AI or script) acts on element
// references from an accessibility snapshot ("[ref=e12]"), never on screen
// coordinates. Each action is logged with stable locators for replay.
import type { Page } from 'playwright';
import type { Locator } from '../recipe/schema.ts';
import { describe, fieldName, locatorsFor } from '../browser/locators.ts';
import type { Recorder } from '../capture/recorder.ts';
import type { HumanGate } from '../replay/runner.ts';
import type { Redactor } from '../redact/redact.ts';

/** Parse Playwright locator code like getByRole('button', { name: 'Save' }) into a Locator. */
export function parseLocatorCode(code: string): Locator | null {
  const str = `'((?:[^'\\\\]|\\\\.)*)'`;
  const unq = (s: string) => s.replace(/\\'/g, "'").replace(/\\\\/g, '\\');
  let m = new RegExp(`^getByRole\\(${str}(?:, \\{ name: ${str}(, exact: true)? \\})?\\)$`).exec(code);
  if (m) return { kind: 'role', role: m[1], name: m[2] !== undefined ? unq(m[2]) : undefined, exact: m[3] ? true : undefined };
  m = new RegExp(`^getByLabel\\(${str}(?:, \\{ exact: true \\})?\\)$`).exec(code);
  if (m) return { kind: 'label', text: unq(m[1]), exact: code.includes('exact: true') || undefined };
  m = new RegExp(`^getByPlaceholder\\(${str}`).exec(code);
  if (m) return { kind: 'placeholder', text: unq(m[1]) };
  m = new RegExp(`^getByTestId\\(${str}\\)$`).exec(code);
  if (m) return { kind: 'testid', id: unq(m[1]) };
  m = new RegExp(`^getByText\\(${str}`).exec(code);
  if (m) return { kind: 'text', text: unq(m[1]) };
  m = new RegExp(`^locator\\(${str}\\)$`).exec(code);
  if (m) return { kind: 'css', selector: unq(m[1]) };
  return null;
}

export class BrowserTools {
  private snap = '';
  constructor(
    readonly page: Page,
    private recorder: Recorder,
    private human: HumanGate,
    private redactor: Redactor,
    private site: string,
  ) {}

  /** Accessibility snapshot with refs, redacted. This is all the AI sees of the page. */
  async snapshot(): Promise<string> {
    const raw = await this.page.ariaSnapshot({ mode: 'ai' });
    this.snap = raw;
    return `URL: ${this.redactor.url(this.page.url())}\n${this.redactor.string(raw)}`;
  }

  /** Find a ref by role and accessible name in the latest snapshot (for scripted drivers). */
  async ref(role: string, name: string): Promise<string> {
    await this.snapshot();
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = new RegExp(`- ${role} "${esc}"[^\\n]*\\[ref=(\\w+)\\]`).exec(this.snap);
    if (!m) throw new Error(`no ${role} "${name}" in snapshot`);
    return m[1];
  }

  private async locate(ref: string) {
    const loc = this.page.getByRef(ref);
    const info = await describe(loc);
    const locators = locatorsFor(info);
    try {
      const code = (await loc.normalize()).toString().replace(/^page\./, '');
      const parsed = parseLocatorCode(code);
      if (parsed && !locators.some((l) => JSON.stringify(l) === JSON.stringify(parsed))) locators.unshift(parsed);
    } catch {
      /* normalize is best effort */
    }
    return { loc, info, locators };
  }

  async goto(url: string, intent?: string) {
    const target = new URL(url, this.site).toString();
    this.recorder.logAction({ type: 'goto', url: target, locators: [], sensitive: false, intent });
    await this.page.goto(target, { waitUntil: 'domcontentloaded' });
    await this.settle();
  }

  async click(ref: string, intent?: string) {
    const { loc, info, locators } = await this.locate(ref);
    this.recorder.logAction({ type: 'click', locators, label: info.name || info.label || undefined, sensitive: false, intent });
    await loc.click();
    await this.settle();
  }

  async fill(ref: string, value: string, intent?: string) {
    const { loc, info, locators } = await this.locate(ref);
    if (info.sensitive) throw new Error('this is a secret field; use request_secret so a person types it');
    this.recorder.logAction({ type: 'fill', locators, field: fieldName(info), label: info.label ?? info.name, value, sensitive: false, intent });
    await loc.fill(value);
  }

  async press(ref: string, key: string, intent?: string) {
    const { loc, info, locators } = await this.locate(ref);
    this.recorder.logAction({ type: 'press', locators, label: info.label ?? info.name, key, sensitive: false, intent });
    await loc.press(key);
    await this.settle();
  }

  async select(ref: string, value: string, intent?: string) {
    const { loc, info, locators } = await this.locate(ref);
    this.recorder.logAction({ type: 'select', locators, field: fieldName(info), label: info.label ?? info.name, value, sensitive: info.sensitive, intent });
    await loc.selectOption(value);
  }

  /** A person types a secret into this field through the secure input. */
  async requestSecret(ref: string, label: string) {
    const { locators } = await this.locate(ref);
    this.recorder.logAction({ type: 'fill', locators, label, sensitive: true, intent: `secret: ${label}` });
    await this.human.request(this.page, { kind: 'secret_input', label, intent: `Type ${label}`, field: { locators, label } });
    await this.settle();
  }

  async requestHuman(kind: 'captcha' | 'login_assist', label: string) {
    await this.human.request(this.page, { kind, label, intent: label });
    await this.settle();
  }

  async settle() {
    await this.page.waitForLoadState('domcontentloaded').catch(() => {});
    await this.page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});
  }
}
