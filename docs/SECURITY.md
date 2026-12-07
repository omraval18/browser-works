# Security

This file explains how browser-works keeps secrets out of the AI, logs, traces, recipes, captures and the database. It also lists the known gaps.

## Rule

A secret (password, OTP, session token, API key, cookie) never goes to:

* the model (AI explorer or compiler),
* logs and run events,
* traces (Playwright tracing is off),
* recipe files,
* captures (network calls and actions),
* the database.

The one exception: the owner can save a credential on purpose (`bw credential ... --save-secret` or `POST /credentials`). It is encrypted at rest with AES-256-GCM. The key comes from `BW_SECRET_KEY` (32 bytes, hex or base64). Without that env var, saving a credential fails. The key is never stored.

## Secret flow

```mermaid
sequenceDiagram
  participant H as Human
  participant API as HTTP API (secure-input)
  participant HS as HumanService
  participant P as Page (Chrome)
  participant R as Redactor
  participant AI as Model
  participant DB as DB / logs

  Note over HS: Run reaches a human step (secret_input, otp, login_assist, captcha)
  HS->>DB: human_step row (kind, selector, no value)
  H->>API: POST /runs/:id/human-steps/:stepId/secret {value} (viewer token)
  API->>HS: submitSecret(id, value)
  HS->>R: addSecret(value) (all encodings)
  HS->>P: set autocomplete=off, fill(value) via element handle
  Note over HS,P: value lives only in memory and in the page
  P-->>R: later requests and responses
  R->>DB: only [REDACTED:type] reaches logs and captures
  R->>AI: model sees refs and redacted text only
```

## Redaction rules

All rules are in `packages/core/src/redact/redact.ts`. Unit tests are in `packages/core/test/unit/redact.test.ts`.

Placeholders are typed: `[REDACTED:password]`, `[REDACTED:token]`, `[REDACTED:jwt]`, `[REDACTED:cookie]`, `[REDACTED:authorization]`, `[REDACTED:csrf]`, `[REDACTED:session]`, `[REDACTED:otp]`, `[REDACTED:key]`, `[REDACTED:secret]`, `[REDACTED:value]`.

| Where | Rule | Placeholder |
|---|---|---|
| Header name `cookie`, `set-cookie` | always redacted | cookie |
| Header `authorization`, `proxy-authorization`, any name with `auth` | always redacted | authorization |
| Header starting with `x-csrf`, `x-xsrf` | always redacted | csrf |
| Header name with `token`, `session`, `key` | always redacted | token / session / key |
| JSON, form or query key matching `password, passwd, pwd, pass, pw, token, access, refresh, secret, session, sid, csrf, xsrf, key, ticket, otp` | value redacted (whole subtree if it is an object) | by key |
| Any string that looks like a JWT (three base64url parts) | redacted | jwt |
| Any 24+ char token with high entropy (UUIDs are exempt) | redacted | token |
| Known secret values (from `addSecret`) | redacted in every encoding: raw, URL encoded (also `!'()~`), form encoded, JSON escaped (`"` and `\`), `\u` escaped, base64 | by source |
| URL path | each path segment is redacted on its own, so ids stay readable | by match |
| Large values | redacted first, then truncated (never the other way) | n/a |

Required test cases (all pass):

* A Django style JWT in a JSON body, a header and a query string.
* `pass=Summer2024%21` in a form body (key rule plus percent encoded `!`).
* A JSON password that holds `"` and `\` (escaped form is matched).

## In-page headers and the exact-origin rule

Recipes replay API calls with `fetch` inside the page, so the browser adds its own cookies. Session values (CSRF tokens, bearer tokens) are written in the recipe as markers (`{{session.csrf}}`), never as values. At run time the page resolves each marker from a meta tag, cookie or storage key.

A session header is only sent when the request URL has the exact same origin (scheme, host and port) as the page the session came from. A call to any other origin gets no session headers. See `packages/core/src/replay/origin.ts`.

## What the AI sees

* The accessibility snapshot of the page, with `[ref=eN]` refs. Values of password fields are not in the snapshot. All text goes through the Redactor first.
* Redacted, truncated network summaries when it compiles a recipe.
* Never the value of a human step. When a field needs a secret, the AI calls `request_human` and the run waits.

## Storage

| Data | Where | Protection |
|---|---|---|
| Saved credentials | `credentials` table | AES-256-GCM, key from `BW_SECRET_KEY` |
| Cookies and local storage | Chrome profile dir per credential under `BW_DATA_DIR` | file system only; keep the dir private |
| `sessions` table | in schema, not used in v1 | would be encrypted the same way |
| Recipes, captures, run logs | DB | redacted before write |
| Chrome "Session" / "Current Session" files | deleted on profile open and close | stops form state (OTP) from being kept |

## Browser hardening

* Playwright tracing and video are off.
* The password manager and autofill are off by Chrome prefs.
* Before a secret is filled, the field gets `autocomplete=off`.
* The secret is filled through an element handle, so no selector or value is logged by the locator.

## Live view

* The viewer gets a CDP screencast over a WebSocket.
* Input (mouse, keys) is forwarded only with the viewer token, and only while a human step is open for that run.
* Secrets should go through the separate secure-input endpoint, not through keys in the live view.

## API auth

When `BW_API_TOKEN` is set, every API route needs `Authorization: Bearer <token>`. The server binds to `127.0.0.1` by default (`HOST` to change it).

## Blocks and rate limits

browser-works does not try to evade bot checks. It does not spoof fingerprints, rotate IPs or solve CAPTCHAs. When a site blocks or rate limits:

* It honors `Retry-After` and pauses the whole site.
* It applies a per-site token bucket limit.
* It retries with backoff only for retryable classes.
* A CAPTCHA or bot wall becomes a human step, or the item is marked `blocked` and the site cools down (`BW_BLOCK_COOLDOWN_MS`).

## Known gaps

* Keys typed into the live view are not known by value, so they are only caught by key rules and pattern rules. Use the secure-input endpoint.
* Key based redaction can miss a secret under a neutral key name (for example `{"value": "..."}`) if it is short and low entropy and was not submitted through a human step.
* The Chrome profile dir holds live cookies in plain files. A real deployment should put it on an encrypted volume.
* `BW_SECRET_KEY` rotation is not built yet.
