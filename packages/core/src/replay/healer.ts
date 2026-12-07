// Healer: one model call to repair a failed UI locator.
// Never used for sensitive steps. The new locator is added, never replaces.
import type { Page } from 'playwright';
import { z } from 'zod';
import { Locator, type UiStep } from '../recipe/schema.ts';
import type { Model } from '../model/types.ts';
import type { Redactor } from '../redact/redact.ts';
import { truncate } from '../redact/redact.ts';
import { describeLocator } from '../browser/locators.ts';

const Answer = z.object({ locator: Locator.nullable() });

export async function heal(model: Model, page: Page, step: UiStep, redactor: Redactor): Promise<Locator | null> {
  if (step.sensitive) return null;
  const snapshot = truncate(redactor.string(await page.ariaSnapshot().catch(() => '')), 12000) as string;
  try {
    const a = await model.json({
      system: 'You repair a broken Playwright locator. Answer with one locator for the element, or null if it is not on the page.',
      prompt: [
        `Step intent: ${step.intent}`,
        `Action: ${step.action}`,
        `Locators that no longer match: ${step.locators.map(describeLocator).join('; ')}`,
        'Accessibility snapshot of the page:',
        snapshot,
        'Return JSON: {"locator": {"kind":"role","role":"button","name":"Save","exact":true}} or {"kind":"label","text":"..."} or {"kind":"css","selector":"..."} or {"locator": null}.',
      ].join('\n'),
      schema: Answer,
      maxTokens: 2000,
    });
    return a.locator;
  } catch {
    return null;
  }
}
