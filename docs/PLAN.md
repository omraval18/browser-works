# Plan: prototype v1

## Product

AI-recorded, replayable browser automation. Two phases:

1. **Build once, with AI.** An AI agent does a task once in a real browser on one example item. While it works, we capture its actions and the site's own network calls (fetch/XHR). Code turns this into a **recipe**: a JSON list of code steps. Recipes prefer the site's own API calls, replayed from inside the signed-in page. UI steps (Playwright locators) are the fallback.
2. **Run many times, no AI.** A workflow engine replays the recipe on many items, on a schedule or on demand, with retries, logs, and one run at a time per login.

## v1 scope

1. **AI to code steps.** The AI explorer acts by element references from an accessibility snapshot, not screen coordinates. Capture actions and network calls. Compile to a recipe.
2. **A workflow engine** that repeats recipes with no AI.
3. **Human steps.** A run in either phase can pause for a person to solve a CAPTCHA, type a password or one-time code in a secure input, or finish a login step. The secret goes straight into the browser. It never goes to the AI, logs, traces, recipes, captures or the database, unless the owner saves a credential. Then it is encrypted at rest with a key from the environment.
4. **No leaks in captured network calls.** Redact before anything is stored or shown to the AI. Redact first, then truncate. In-page replay sends stored headers only to the exact origin of the capture.
5. **Live video** of the browser over a WebSocket to a minimal viewer page. During a human step the viewer can take control (mouse, keyboard), only with the viewer token and only while the step is open. A secure input types a value into the page and drops it.
6. **No product UI.** Only the viewer page. CLI and HTTP API for everything else.

## Tech

TypeScript, Node 22+, pnpm, Playwright (Chromium, headed under xvfb when possible), Hono, Postgres and Drizzle, zod. Engine behind an `Engine` interface with a Hatchet adapter and an in-process adapter. Provider-agnostic `Model` interface with an Anthropic adapter. Without a model key the explorer supports "person drives" and a scripted driver.

## Pipeline parts

Browser host (persistent context per login), capture (CDP Network plus action log), redaction, timeline, field matcher, compiler, prover, replay runner, healer, run API, engine adapters, viewer.

## Recipe

Versioned, defined with zod: `{ schemaVersion, name, site, login, startUrl, inputs, steps, outputs, ui: { fallbacks }, session, checkpoints, rateLimit }`. Steps are `request`, `ui` or `human`. Human step kinds: `captcha`, `secret_input`, `login_assist`, `otp`. Every write is `sensitive` and has a duplicate guard. A schema mismatch stops the item.

## Failure classes

| Failure | Action |
|---|---|
| Session expired (401/403, login page) | Sign in again once |
| 5xx, 429, timeout | Retry with backoff. Never re-run a write blindly |
| Schema change | Stop the item, mark the recipe `needs_rerecord`, try the UI fallback |
| No locator | Healer once (non-sensitive steps only) |
| Bad output | Stop |
| Block page (added) | Stop the item, mark it `blocked`, pause the site, ask a person |

## Acceptance

* `pnpm test` passes: unit tests (redaction especially, field matcher, recipe schema, templates) and e2e tests against the mock CRM.
* e2e: capture scripted runs of "list contacts updated since a date" and "create contact if the email is not present", compile, prove on 2 items, run a 10-item batch with concurrency 1 per login, correct outputs, no duplicates on a re-run.
* e2e: CAPTCHA pauses the run with a human step, the test finishes it through the viewer, the run resumes. A sentinel password never appears in any log, capture, DB row, recipe or trace.
* Screencast: frames arrive; a bad token is rejected; input is refused when no human step is open.
* With `ANTHROPIC_API_KEY`, an e2e where the AI explorer builds the create-contact recipe. Without it, the test is skipped with a message.

## Later asks from Om (added during the build)

* Test against sites that block scrapers or rate-limit, and handle them well.
* Think hard about the architecture and record the reasons ([DECISIONS.md](DECISIONS.md)).
