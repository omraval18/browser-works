// Locators: build ordered locator lists from an element, and resolve them.
import type { Locator as PwLocator, Page } from 'playwright';
import type { Locator } from '../recipe/schema.ts';

export interface ElementInfo {
  tag: string;
  role: string | null;
  name: string;
  label: string | null;
  placeholder: string | null;
  testid: string | null;
  id: string | null;
  nameAttr: string | null;
  type: string | null;
  autocomplete: string | null;
  sensitive: boolean;
}

/** Runs in the page. Keep it self-contained. */
export const DESCRIBE_ELEMENT_FN = `(el) => {
  const tag = el.tagName.toLowerCase();
  const type = (el.getAttribute('type') || '').toLowerCase() || null;
  const implicit = () => {
    if (tag === 'button') return 'button';
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      if (['button','submit','reset'].includes(type)) return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'search') return 'searchbox';
      if (!type || ['text','email','tel','url','number','password','date'].includes(type)) return type === 'password' ? null : 'textbox';
    }
    if (/^h[1-6]$/.test(tag)) return 'heading';
    return null;
  };
  let label = null;
  if (el.id) { const l = document.querySelector('label[for="' + CSS.escape(el.id) + '"]'); if (l) label = l.textContent.trim(); }
  if (!label && el.closest('label')) {
    const l = el.closest('label').cloneNode(true);
    l.querySelectorAll('input,select,textarea').forEach(x => x.remove());
    label = l.textContent.trim();
  }
  const aria = el.getAttribute('aria-label');
  const text = (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 80);
  const name = aria || label || (['button','a'].includes(tag) ? text : '') || (tag === 'input' && ['submit','button'].includes(type) ? el.value : '') || el.getAttribute('placeholder') || el.getAttribute('title') || '';
  const ac = (el.getAttribute('autocomplete') || '').toLowerCase() || null;
  return {
    tag, role: el.getAttribute('role') || implicit(), name, label, placeholder: el.getAttribute('placeholder'),
    testid: el.getAttribute('data-testid'), id: el.id || null, nameAttr: el.getAttribute('name'), type, autocomplete: ac,
    sensitive: type === 'password' || ac === 'current-password' || ac === 'new-password' || ac === 'one-time-code',
  };
}`;

export async function describe(loc: PwLocator): Promise<ElementInfo> {
  return loc.evaluate(new Function(`return ${DESCRIBE_ELEMENT_FN}`)() as (el: Element) => ElementInfo);
}

/** Ordered: test id, role + name, label, placeholder, css. Most stable first. */
export function locatorsFor(info: ElementInfo): Locator[] {
  const out: Locator[] = [];
  if (info.testid) out.push({ kind: 'testid', id: info.testid });
  if (info.role && info.name) out.push({ kind: 'role', role: info.role, name: info.name, exact: true });
  if (info.label) out.push({ kind: 'label', text: info.label, exact: true });
  if (info.placeholder) out.push({ kind: 'placeholder', text: info.placeholder });
  if (info.id && /^[A-Za-z][\w-]*$/.test(info.id)) out.push({ kind: 'css', selector: `#${info.id}` });
  else if (info.nameAttr) out.push({ kind: 'css', selector: `${info.tag}[name="${info.nameAttr}"]` });
  return out;
}

/** Field name for inputs: used to name recipe inputs. */
export function fieldName(info: ElementInfo): string {
  const raw = info.nameAttr || info.label || info.placeholder || info.id || info.name || 'value';
  return toIdent(raw);
}

export function toIdent(raw: string): string {
  const words = raw
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length) return 'value';
  const s = words.map((w, i) => (i === 0 ? w : w[0].toUpperCase() + w.slice(1))).join('');
  return /^[a-zA-Z]/.test(s) ? s : 'v' + s;
}

export function toPw(page: Page, l: Locator): PwLocator {
  switch (l.kind) {
    case 'role':
      return page.getByRole(l.role as Parameters<Page['getByRole']>[0], { name: l.name, exact: l.exact });
    case 'label':
      return page.getByLabel(l.text, { exact: l.exact });
    case 'placeholder':
      return page.getByPlaceholder(l.text);
    case 'testid':
      return page.getByTestId(l.id);
    case 'text':
      return page.getByText(l.text);
    case 'css':
      return page.locator(l.selector);
  }
}

/** Try locators in order. Return the first that matches exactly one visible element. */
export async function resolve(page: Page, list: Locator[], timeoutMs = 5000): Promise<{ loc: PwLocator; index: number } | null> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    for (let i = 0; i < list.length; i++) {
      const loc = toPw(page, list[i]);
      try {
        if ((await loc.count()) === 1 && (await loc.isVisible())) return { loc, index: i };
      } catch {
        /* try next */
      }
    }
    if (Date.now() > deadline) return null;
    await page.waitForTimeout(150);
  }
}

export function describeLocator(l: Locator): string {
  switch (l.kind) {
    case 'role':
      return `role=${l.role}[name="${l.name ?? ''}"]`;
    case 'label':
      return `label="${l.text}"`;
    case 'placeholder':
      return `placeholder="${l.text}"`;
    case 'testid':
      return `testid=${l.id}`;
    case 'text':
      return `text="${l.text}"`;
    case 'css':
      return `css=${l.selector}`;
  }
}
