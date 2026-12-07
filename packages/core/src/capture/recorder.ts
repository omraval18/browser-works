// Capture: fetch/XHR calls through CDP Network, and actions through the driver
// (or an init script in "person drives" mode). Raw values exist only in this
// process memory. Everything is redacted before it is kept.
import type { CDPSession, Page } from 'playwright';
import { Redactor, headerType, SENSITIVE_KEY_RE, keyType } from '../redact/redact.ts';
import { inferSchema } from '../recipe/jsonschema.ts';
import type { SessionSource } from '../recipe/schema.ts';
import type { Capture, CapturedAction, CapturedCall } from './types.ts';
import { DESCRIBE_ELEMENT_FN, fieldName, locatorsFor, type ElementInfo } from '../browser/locators.ts';
import { newId } from '../util/crypto.ts';

interface Pending {
  id: string;
  ts: number;
  method: string;
  url: string;
  type: string;
  pageUrl: string;
  headers: Record<string, string>;
  postData?: string;
  status?: number;
  responseHeaders?: Record<string, string>;
  mime?: string;
}

const KEEP_TYPES = new Set(['Fetch', 'XHR']);

export interface RecorderOptions {
  task: string;
  site: string;
  startUrl: string;
  driver: Capture['driver'];
  redactor: Redactor;
  /** Record DOM events through an init script (person drives mode). */
  domActions?: boolean;
}

export class Recorder {
  private cdp!: CDPSession;
  private pending = new Map<string, Pending>();
  private calls: CapturedCall[] = [];
  private actions: CapturedAction[] = [];
  private sessionSources: Record<string, SessionSource> = {};
  private work: Promise<unknown>[] = [];
  private stopped = false;
  readonly example: Record<string, unknown> = {};

  constructor(
    private page: Page,
    private opts: RecorderOptions,
  ) {}

  async start() {
    this.cdp = await this.page.context().newCDPSession(this.page);
    await this.cdp.send('Network.enable', { maxPostDataSize: 1024 * 1024 });
    this.cdp.on('Network.requestWillBeSent', (e: any) => {
      if (this.stopped || !KEEP_TYPES.has(e.type)) return;
      this.pending.set(e.requestId, {
        id: newId('call'),
        ts: Date.now(),
        method: e.request.method,
        url: e.request.url,
        type: e.type,
        pageUrl: this.page.url(),
        headers: e.request.headers ?? {},
        postData: e.request.postData,
      });
      this.work.push(this.probeSession(e.request.headers ?? {}, e.request.postData).catch(() => {}));
    });
    this.cdp.on('Network.responseReceived', (e: any) => {
      const p = this.pending.get(e.requestId);
      if (!p) return;
      p.status = e.response.status;
      p.responseHeaders = e.response.headers ?? {};
      p.mime = e.response.mimeType;
    });
    this.cdp.on('Network.loadingFinished', (e: any) => {
      const p = this.pending.get(e.requestId);
      if (!p) return;
      this.pending.delete(e.requestId);
      this.work.push(this.finish(e.requestId, p));
    });
    this.cdp.on('Network.loadingFailed', (e: any) => {
      const p = this.pending.get(e.requestId);
      if (!p) return;
      this.pending.delete(e.requestId);
      p.status = 0;
      this.work.push(this.finish(null, p));
    });
    if (this.opts.domActions) await this.installDomCapture();
  }

  private async finish(requestId: string | null, p: Pending) {
    let body: string | undefined;
    if (requestId) {
      try {
        const r: any = await this.cdp.send('Network.getResponseBody', { requestId });
        body = r.base64Encoded ? Buffer.from(r.body, 'base64').toString('utf8') : r.body;
      } catch {
        body = undefined;
      }
    }
    const R = this.opts.redactor;
    const ct = p.responseHeaders?.['content-type'] ?? p.responseHeaders?.['Content-Type'] ?? p.mime ?? '';
    const reqCt = p.headers['content-type'] ?? p.headers['Content-Type'] ?? '';
    // Redact FIRST. Schema is inferred from the redacted answer, before truncation.
    const responseBody = R.body(body, ct);
    const url = R.url(p.url);
    this.calls.push({
      id: p.id,
      ts: p.ts,
      endTs: Date.now(),
      method: p.method,
      url,
      origin: new URL(p.url).origin,
      resourceType: p.type.toLowerCase(),
      pageUrl: R.url(p.pageUrl),
      requestHeaders: R.headers(p.headers),
      requestBody: R.body(p.postData, reqCt),
      status: p.status ?? 0,
      responseHeaders: R.headers(p.responseHeaders ?? {}),
      responseBody,
      responseSchema: responseBody.type === 'json' ? inferSchema(responseBody.value) : undefined,
    });
  }

  /**
   * Find where session headers come from (meta tag, readable cookie, storage).
   * Compares raw values in memory and keeps only the source names.
   */
  private async probeSession(headers: Record<string, string>, postData?: string) {
    const wanted: [string, string][] = [];
    for (const [name, value] of Object.entries(headers)) {
      const t = headerType(name);
      if (!t || t === 'cookie' || this.sessionSources[name.toLowerCase()]) continue;
      wanted.push([name.toLowerCase(), value.replace(/^Bearer\s+/i, '')]);
    }
    if (postData) {
      try {
        const obj = postData.trim().startsWith('{') ? JSON.parse(postData) : Object.fromEntries(new URLSearchParams(postData));
        for (const [k, v] of Object.entries(obj)) {
          if (typeof v === 'string' && SENSITIVE_KEY_RE.test(k) && keyType(k) === 'csrf' && !this.sessionSources[`body:${k}`]) wanted.push([`body:${k}`, v]);
        }
      } catch {
        /* not a structured body */
      }
    }
    if (!wanted.length) return;
    const probes: { kind: string; key: string; value: string }[] = await this.page.evaluate(() => {
      const out: { kind: string; key: string; value: string }[] = [];
      document.querySelectorAll('meta[name]').forEach((m) => out.push({ kind: 'meta', key: m.getAttribute('name')!, value: m.getAttribute('content') ?? '' }));
      for (const part of document.cookie.split(';')) {
        const i = part.indexOf('=');
        if (i > 0) out.push({ kind: 'cookie', key: part.slice(0, i).trim(), value: decodeURIComponent(part.slice(i + 1).trim()) });
      }
      for (let i = 0; i < localStorage.length; i++) out.push({ kind: 'localStorage', key: localStorage.key(i)!, value: localStorage.getItem(localStorage.key(i)!) ?? '' });
      for (let i = 0; i < sessionStorage.length; i++) out.push({ kind: 'sessionStorage', key: sessionStorage.key(i)!, value: sessionStorage.getItem(sessionStorage.key(i)!) ?? '' });
      return out;
    });
    for (const [name, value] of wanted) {
      const hit = probes.find((p) => p.value && p.value === value);
      if (!hit) continue;
      this.sessionSources[name] =
        hit.kind === 'meta' ? { from: 'meta', name: hit.key } : hit.kind === 'cookie' ? { from: 'cookie', name: hit.key } : { from: hit.kind as 'localStorage', key: hit.key };
    }
  }

  /** Called by drivers (AI or script) for each action. */
  logAction(a: Omit<CapturedAction, 'id' | 'ts' | 'pageUrl' | 'source'> & { source?: CapturedAction['source'] }) {
    const R = this.opts.redactor;
    const action: CapturedAction = {
      ...a,
      id: newId('act'),
      ts: Date.now(),
      pageUrl: R.url(this.page.url()),
      source: a.source ?? 'driver',
      value: a.sensitive || a.value === undefined ? undefined : R.string(a.value),
      url: a.url ? R.url(a.url) : undefined,
    };
    if (action.type === 'fill' && action.field && action.value !== undefined && !a.sensitive) this.example[action.field] = action.value;
    this.actions.push(action);
    return action;
  }

  private async installDomCapture() {
    await this.page.exposeBinding('__bwAction', (_src, payload: { type: CapturedAction['type']; info: ElementInfo; value?: string; key?: string }) => {
      this.logAction({
        type: payload.type,
        locators: locatorsFor(payload.info),
        field: fieldName(payload.info),
        label: payload.info.label ?? payload.info.name,
        value: payload.info.sensitive ? undefined : payload.value,
        key: payload.key,
        sensitive: payload.info.sensitive,
        source: 'dom',
      });
    });
    const script = `(() => {
      if (window.__bwInstalled) return; window.__bwInstalled = true;
      const describe = ${DESCRIBE_ELEMENT_FN};
      const send = (type, el, extra) => { try { window.__bwAction({ type, info: describe(el), ...extra }); } catch (e) {} };
      document.addEventListener('click', (e) => {
        const el = e.target.closest('button,a,input[type=submit],input[type=button],input[type=checkbox],[role=button],[role=link]');
        if (el) send(el.type === 'checkbox' ? 'check' : 'click', el, {});
      }, true);
      document.addEventListener('change', (e) => {
        const el = e.target;
        if (!el || !('value' in el) || el.type === 'checkbox') return;
        const info = describe(el);
        send(el.tagName === 'SELECT' ? 'select' : 'fill', el, { value: info.sensitive ? undefined : el.value });
      }, true);
      document.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target && e.target.tagName === 'INPUT') send('press', e.target, { key: 'Enter' }); }, true);
    })();`;
    await this.page.addInitScript(script);
    await this.page.evaluate(script).catch(() => {});
  }

  async stop(): Promise<Capture> {
    // Let in-flight calls finish.
    const deadline = Date.now() + 3000;
    while (this.pending.size && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    this.stopped = true;
    await Promise.allSettled(this.work);
    await this.cdp.detach().catch(() => {});
    return {
      id: newId('cap'),
      task: this.opts.task,
      site: this.opts.site,
      startUrl: this.opts.startUrl,
      driver: this.opts.driver,
      createdAt: new Date().toISOString(),
      actions: this.actions.slice().sort((a, b) => a.ts - b.ts),
      calls: this.calls.slice().sort((a, b) => a.ts - b.ts),
      sessionSources: { ...this.sessionSources },
      example: { ...this.example },
    };
  }
}
