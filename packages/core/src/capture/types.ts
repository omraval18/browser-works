import type { CapturedBody } from '../redact/redact.ts';
import type { Locator, SessionSource } from '../recipe/schema.ts';

/** One action by the driver (AI, script or person). Values of sensitive fields are never stored. */
export interface CapturedAction {
  id: string;
  ts: number;
  type: 'goto' | 'click' | 'fill' | 'press' | 'select' | 'check';
  pageUrl: string;
  url?: string;
  locators: Locator[];
  field?: string;
  label?: string;
  value?: string;
  key?: string;
  sensitive: boolean;
  source: 'driver' | 'dom';
  intent?: string;
}

/** One fetch/XHR call, already redacted. */
export interface CapturedCall {
  id: string;
  ts: number;
  endTs: number;
  method: string;
  url: string;
  origin: string;
  resourceType: string;
  pageUrl: string;
  requestHeaders: Record<string, string>;
  requestBody: CapturedBody;
  status: number;
  responseHeaders: Record<string, string>;
  responseBody: CapturedBody;
  /** Schema inferred from the redacted, untruncated answer. */
  responseSchema?: Record<string, unknown>;
}

export interface Capture {
  id: string;
  task: string;
  site: string;
  startUrl: string;
  driver: 'ai' | 'scripted' | 'person';
  createdAt: string;
  actions: CapturedAction[];
  calls: CapturedCall[];
  /** Where each session header comes from. Names only, never values. */
  sessionSources: Record<string, SessionSource>;
  /** Example input values the driver used (non-sensitive). */
  example: Record<string, unknown>;
}
