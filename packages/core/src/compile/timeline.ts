// Timeline: drop noise (analytics, fonts, third-party), and link each call
// to the action that came just before it (within about 2 seconds).
import { getDomain } from 'tldts';
import type { Capture, CapturedAction, CapturedCall } from '../capture/types.ts';

export interface TimelineCall {
  call: CapturedCall;
  action: CapturedAction | null;
}

export interface Timeline {
  kept: TimelineCall[];
  dropped: { call: CapturedCall; reason: string }[];
}

const ANALYTICS = [
  /google-analytics\.com/,
  /googletagmanager\.com/,
  /doubleclick\.net/,
  /segment\.(io|com)/,
  /mixpanel\.com/,
  /hotjar\.com/,
  /sentry\.io/,
  /amplitude\.com/,
  /intercom\.io/,
  /fullstory\.com/,
  /newrelic\.com|nr-data\.net/,
  /\/(collect|track|tracking|analytics|telemetry|beacon|pixel|metrics|log|events?)(\/|\?|$)/i,
];
const FONT = /\.(woff2?|ttf|otf|eot)(\?|$)/i;

export const LINK_WINDOW_MS = 2000;

function sameSite(a: string, b: string): boolean {
  const ha = new URL(a).hostname;
  const hb = new URL(b).hostname;
  if (ha === hb) return true;
  const da = getDomain(ha);
  const db = getDomain(hb);
  return !!da && da === db;
}

export function dropReason(call: CapturedCall, site: string): string | null {
  if (call.resourceType !== 'fetch' && call.resourceType !== 'xhr') return 'not fetch/xhr';
  if (FONT.test(call.url) || /font/.test(call.responseHeaders['content-type'] ?? '')) return 'font';
  if (ANALYTICS.some((re) => re.test(call.url))) return 'analytics';
  if (!sameSite(call.url, site)) return 'third-party';
  if (call.status === 0) return 'failed';
  return null;
}

export function linkAction(call: CapturedCall, actions: CapturedAction[], windowMs = LINK_WINDOW_MS): CapturedAction | null {
  let best: CapturedAction | null = null;
  for (const a of actions) {
    if (a.ts <= call.ts && call.ts - a.ts <= windowMs) best = a;
    if (a.ts > call.ts) break;
  }
  return best;
}

export function buildTimeline(capture: Capture): Timeline {
  const kept: TimelineCall[] = [];
  const dropped: Timeline['dropped'] = [];
  for (const call of capture.calls) {
    const reason = dropReason(call, capture.site);
    if (reason) dropped.push({ call, reason });
    else kept.push({ call, action: linkAction(call, capture.actions) });
  }
  return { kept, dropped };
}
