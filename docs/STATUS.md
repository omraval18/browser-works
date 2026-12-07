# Status (prototype v1)

Date: 2026-12-07. Branch: `prototype/v1`.

## What works

* **Phase 1, recording.** The explorer drives Chrome by accessibility refs (`[ref=eN]`), not by coordinates. There are three drivers: scripted, AI (real model) and person (a human uses the live view). The recorder captures actions and fetch/XHR calls through CDP, with redaction applied before anything is stored.
* **Compiling.** The compiler links request fields to inputs, earlier responses, session values and constants. It prefers the site's own API calls and keeps UI locators as the fallback. A model can pick the calls. A safety net adds back a read-check (duplicate guard) when the model leaves it out.
* **Phase 2, replay with no AI.** Each recipe step is a `fetch` inside the page, with session markers resolved in the page. UI locators are the fallback, and the healer repairs a broken locator once and saves the fix.
* **Duplicate safety.** `skipIf` read-checks stop duplicates. Idempotency keys are stored as pending before a write and done after it. If a write answers 2xx with a new shape, the runner reads the record back before it falls back to the UI. A write with an unknown result stops the item with `unknown_write_state`, and it is not retried.
* **Engine (in-process).**
  * Triggers: on-demand (CLI and API) and cron schedules.
  * Fan-out: one job per item.
  * Concurrency key = `credentialId`, max 1.
  * Retries with backoff, only for retryable error classes.
  * Durable waits for human steps.
  * A run log for each run and each item.
* **Human steps.** `captcha`, `secret_input`, `login_assist` and `otp`, with a live CDP screencast viewer. Input is forwarded only with the viewer token and only while a step is open. A separate secure-input endpoint takes secret values.
* **Blocks and rate limits.** There is a per-site token bucket. A 429 with `Retry-After` pauses the whole site, and 5xx errors are retried with backoff. A bot wall becomes a human step or marks the item `blocked`, and the site then cools down. Nothing tries to evade detection.
* **Redaction.** It uses typed placeholders, known-secret variants in every encoding, JWT and entropy rules, and the exact-origin header rule. See [SECURITY.md](SECURITY.md).
* **Interfaces.** A CLI (`pnpm bw ...`) and an HTTP API (Hono). There is no product UI.
* **Database.** Postgres with Drizzle migrations. PGlite is the fallback when `DATABASE_URL` is not set.
* **Model.** A provider-agnostic `Model` interface, an `AnthropicModel` (default `claude-opus-5-5`) and a fake model for tests.

## Stubbed or skipped, and why

| Item | State | Why |
|---|---|---|
| Hatchet adapter (`engine/hatchet.ts`) | Written, type checks, never run | The Hatchet Lite image pull from ghcr.io was blocked by the network proxy in the build sandbox. The test is gated by `HATCHET_IT=1`. |
| `docker-compose.targets.yml` (EspoCRM, Twenty, OpenEMR) | Written, not started | There was not enough time, and the image pulls could also be blocked. All e2e tests use `apps/mock-crm`. |
| Encrypted `sessions` table | In the schema, but not used | v1 keeps sessions in the Chrome profile dir for each credential. |
| API and browser in separate processes | Not supported | The live view and human steps need the API server and the browser host in one process. |
| Real third-party sites | Not tested | By design, v1 is tested against the mock CRM. Its failure modes (429, `Retry-After`, 5xx, bot wall, CAPTCHA, OTP, schema change) stand in for real sites. |

## Test results

| Setup | Result |
|---|---|
| Postgres 16 + `ANTHROPIC_API_KEY` set | 68 passed, 1 skipped (Hatchet) |
| PGlite, no model key | 67 passed, 2 skipped (Hatchet, real-model AI) |
| Unit only | 49 passed |
| Real-model AI explorer test | 3 of 3 passed after the compiler safety net was added |

The e2e suites are `pipeline`, `human`, `failures` (10 cases), `ai` and `hatchet`. They cover:

* the full pipeline from explore to prove;
* CAPTCHA, OTP and secure input;
* proof that a secret does not leak, by scanning the DB, logs, captures and the profile dir;
* 429 with `Retry-After`, 5xx retries, a bot wall becoming `blocked`, and the cooldown;
* a schema change answered by read-back with no duplicate, and the UI fallback;
* locator healing;
* concurrency on one credential.

## Measured numbers (demo, PGlite, local Chrome)

| Recipe | Calls captured | Calls dropped | Steps | Fields linked | Replay |
|---|---|---|---|---|---|
| list-contacts | 11 | 2 | `list` | 100% of non-trivial slots (4 of 4 linked, 2 constants) | prove: 2 of 2 items succeeded, about 165 ms |
| create-contact | 12 | 3 | `find`, `create` | 100% (6 of 6 linked) | prove: 2 of 2 items succeeded |

* A batch of 10 items: 10 created, about 3.5 s in total, about 250 to 260 ms per item.
* Re-running the same batch made 0 duplicates.
* Counted over all kept calls, page noise included, the matcher linked 91.7% of fields for the list recipe.
* The AI explorer with the real model: about 9 actions for the create-contact task. The model compiled `searchContactByEmail` then `createContact` with `skipIf`, and the prove passed.

## Known gaps

* Keys typed into the live view are only caught by key and pattern rules, not by value. Use the secure-input endpoint for secrets.
* There is no rotation for `BW_SECRET_KEY`.
* The pagination and schema-change heuristics are tuned on one mock site.
* The Chrome profile dir is plain files on disk.

## Top 3 next steps

1. **Run the Hatchet adapter** on a network that can pull the image, and add it to CI. Then split the API process from the browser workers, with a broker for the screencast and human steps.
2. **Test against real targets.** Start EspoCRM and Twenty from `docker-compose.targets.yml`, record and replay real flows on them, and tune the compiler on what breaks.
3. **Harden secrets at rest.** Encrypt the profile dir or move cookies into the encrypted `sessions` table. Add key rotation and a value-level redaction path for live-view typing.
