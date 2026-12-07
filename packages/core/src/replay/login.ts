// Sign-in flow for a login (credential). The password is either decrypted
// from the encrypted store (when the owner saved it) or typed by a person
// through the secure input. It is filled straight into the page.
import type { Page } from 'playwright';
import { z } from 'zod';
import { Locator, Checkpoint } from '../recipe/schema.ts';
import { resolve as resolveLocator } from '../browser/locators.ts';
import { RunError } from './errors.ts';
import type { HumanGate, LoginHandler } from './runner.ts';
import type { Logger } from '../util/log.ts';
import type { Redactor } from '../redact/redact.ts';

export const LoginFlow = z.object({
  username: z.array(Locator).default([
    { kind: 'label', text: 'Username' },
    { kind: 'label', text: 'Email' },
    { kind: 'css', selector: 'input[autocomplete="username"]' },
    { kind: 'css', selector: 'input[name="username"]' },
    { kind: 'css', selector: 'input[type="email"]' },
  ]),
  password: z.array(Locator).default([
    { kind: 'css', selector: 'input[type="password"]' },
    { kind: 'label', text: 'Password' },
  ]),
  submit: z.array(Locator).default([
    { kind: 'role', role: 'button', name: 'Sign in', exact: true },
    { kind: 'role', role: 'button', name: 'Log in', exact: true },
    { kind: 'css', selector: 'button[type="submit"]' },
  ]),
  checkpoints: z.array(Checkpoint).default([]),
});
export type LoginFlow = z.infer<typeof LoginFlow>;

export interface CredentialInfo {
  id: string;
  site: string;
  username: string;
  loginUrl: string;
  loginFlow: LoginFlow;
}

export class Login implements LoginHandler {
  constructor(
    private cred: CredentialInfo,
    private deps: {
      human: HumanGate;
      logger: Logger;
      redactor: Redactor;
      /** Decrypt the saved secret, or null when none is saved. Called only here. */
      secret: () => Promise<string | null>;
      checkPage: (page: Page) => Promise<void>;
    },
  ) {}

  isLoginPage(url: string): boolean {
    try {
      const u = new URL(url);
      const l = new URL(this.cred.loginUrl);
      return u.origin === l.origin && u.pathname === l.pathname;
    } catch {
      return false;
    }
  }

  async signIn(page: Page): Promise<void> {
    if (!this.isLoginPage(page.url())) await page.goto(this.cred.loginUrl, { waitUntil: 'domcontentloaded' });
    const f = this.cred.loginFlow;
    const user = await resolveLocator(page, f.username);
    if (!user) throw new RunError('login_failed', 'username field not found');
    await user.loc.fill(this.cred.username);
    const secret = await this.deps.secret();
    if (secret) {
      this.deps.redactor.addSecret(secret);
      const pw = await resolveLocator(page, f.password);
      if (!pw) throw new RunError('login_failed', 'password field not found');
      await pw.loc.fill(secret); // straight into the page; never logged
      const submit = await resolveLocator(page, f.submit);
      if (!submit) throw new RunError('login_failed', 'sign-in button not found');
      await submit.loc.click();
    } else {
      // No saved secret: a person types it in the viewer's secure input.
      this.deps.logger.log('info', 'password needed; waiting for a person (secure input)');
      await this.deps.human.request(page, {
        kind: 'secret_input',
        label: `Password for ${this.cred.username}`,
        intent: 'Type the password for this login',
        field: { locators: f.password, label: 'Password' },
        submit: f.submit,
      });
    }
    await page.waitForURL((u) => !this.isLoginPage(u.toString()), { timeout: 15_000 }).catch(() => {});
    if (this.isLoginPage(page.url())) throw new RunError('login_failed', 'still on the login page after sign-in');
    await this.deps.checkPage(page);
    this.deps.logger.log('info', 'signed in');
  }
}
