# Decisions

Each entry says what we chose, why, and what it costs. Newest thinking is in
the "Architecture" section; smaller choices follow.

## Architecture

### A1. Replay the site's own API calls from inside the page

**Choice.** A request step runs as `fetch()` inside the signed-in page (`page.evaluate`). It is not an HTTP call from Node.

**Why.**
* The browser adds the cookies, the right `Origin`, `Referer`, `User-Agent` and TLS fingerprint by itself. The call looks like the page's own call because it is one.
* Session values never leave the browser. CSRF tokens and bearer tokens are read in the page from where the capture found them (meta tag, readable cookie, local or session storage). Node only sends a marker like `\0bw-session:csrf\0`.
* Same-origin rules and CORS work as they do for the real app.

**Cost.** Each item needs a live page for its login. A browser per login is heavier than a pure HTTP worker. We accept that: one run at a time per login is a requirement anyway, and the browser is also what makes human steps and UI fallbacks possible.

### A2. Redact inside the recorder, before anything else sees the data

**Choice.** The recorder redacts every call as it finishes. Raw values live only in recorder memory. Downstream (timeline, matcher, compiler, AI, database, files) sees only redacted data with typed placeholders like `[REDACTED:csrf]`.

**Why.** One choke point is easier to trust than rules spread over many consumers. Typed placeholders keep the information the compiler needs ("this header carries the CSRF token") without the value.

**One exception, by design.** To learn *where* a session header comes from, the recorder compares the raw header value with the page's meta tags, readable cookies and storage, in memory. It keeps only the source name (`{ from: "meta", name: "csrf-token" }`), never the value.

### A3. Code does the linking; the model only picks and names

**Choice.** The field matcher (no AI) links every value in a kept call to a typed input, an earlier answer path, the session, or a constant. The compiler builds templates, pagination, duplicate guards, schemas and UI fallbacks in code. The model, when present, only chooses which calls matter and names steps and inputs.

**Why.** The parts that must be exact (which value goes where) are deterministic and testable. The part that needs judgment (which of 12 calls is "the task") is small, and the model's answer is validated: unknown call ids or login calls make the compiler fall back to heuristics. A safety net adds back the read-check before a write if the model leaves it out (this happened once in real runs).

**Cost.** Unusual data flows (a value computed in page JS from two inputs) end up as constants. The `linkedPct` metric shows how much was linked.

### A4. Writes are guarded twice, and a skipped write answers with the existing record

**Choice.** Every write gets (1) a read-check `skipIf` when the capture has a read that searched by the same input, and (2) an idempotency key stored as `pending` before the call and `done` after it. When `skipIf` matches, the step's answer is the matching record, so outputs like `{{steps.create.answer.id}}` work for "created" and "already there" alike.

**Why.** Retries, re-runs and crashes must not duplicate records. The idempotency key alone is not enough: a crash between the call and the `done` write leaves `pending`, and then only a read can tell if the write happened. If a write is `pending` and the step has no read-check, the item stops with `unknown_write_state` for a person to look at.

**Learned during the build.** A write that answers 2xx with a new shape *did* write. An early version then ran the UI fallback and created a duplicate; the e2e test caught it. Now a schema change on a write first reads back through the guard, and only runs the UI fallback when the record is not there (for example when the endpoint returns 404/410 because the site moved its API).

### A5. Engine behind an interface: in-process now, Hatchet as the target

**Choice.** `Engine` has `enqueue` (fan-out, one task per item, concurrency key = login id), `sendEvent`, `addSchedule` and `start(handlers)`. The handler returns `{ retry, retryAfterMs }` so the engine retries only retryable failures.

* **In-process adapter**: Postgres tables (`jobs`, `events`, `schedules`). A claim query picks the oldest queued job whose concurrency key has nothing running, under a transaction-level advisory lock, so two workers never start two jobs for one login. Backoff is exponential with jitter and honors `Retry-After`. Jobs left `running` by a dead process go back to the queue at start. Durable waits poll the `events` table.
* **Hatchet adapter**: a durable task with `concurrency: { expression: credentialId, maxRuns: 1, GROUP_ROUND_ROBIN }`, `retries` with backoff, `ctx.waitForEvent` for human steps, and Hatchet crons.

**Why.** Tests and laptops need no extra service. Production gets Hatchet's UI, durable execution and scaling. The run state (items, outputs, logs, human steps) stays in our tables in both cases, so the API does not change with the engine.

**Cost.** The Hatchet adapter is written against the v1 TypeScript SDK but was **not run** here (see STATUS). Docker worked, but the Hatchet Lite image could not be pulled through this sandbox's network proxy.

### A6. The browser and the human-step endpoints live in one process

**Choice.** The process that runs items also serves the viewer, the WebSocket and the secure input. The secure input finds the live page in memory and calls `fill()` on it.

**Why.** It is the simplest way to guarantee that a secret goes from the HTTP request straight into the page, with no queue, database or other hop in between.

**Cost.** One process per browser pool. To scale out, add a thin internal channel (for example a per-worker WebSocket) so the API can forward secure input to the worker that holds the page. The secret must still never touch a queue or a database.

### A7. One persistent browser profile per login

**Choice.** `BrowserHost` keeps one Chromium persistent context per credential id, in `BW_DATA_DIR/profiles/<id>`.

**Why.** Sessions survive between runs, so most runs skip the login. The engine's concurrency key (login id, max 1) matches: one page, one run at a time, no fights over cookies.

**Cost.** Cookies are on disk in the profile folder (Chrome's own storage). The `sessions` table exists for encrypted session export, but v1 relies on the profile folder. See SECURITY.

### A8. Sites that block scrapers or rate-limit: be polite, stop, ask

Om asked for this mid-build. We handle it honestly. We do **not** build stealth, fingerprint spoofing, CAPTCHA solving or proxy rotation.

* **Per-site rate limit.** A token bucket per origin, shared by every run in the process. A recipe can set `rateLimit: { rps, burst }`. Default 5 rps.
* **429 Retry-After.** A 429 pauses the whole site (not only one item) for the `Retry-After` time. A 429 means the server did not process the call, so the runner may retry even a write after the wait. Long waits go back to the engine as a retryable failure with `retryAfterMs`.
* **5xx and timeouts.** Reads retry inline with backoff. Writes do not: the item fails as retryable, and the engine's retry re-runs the read-check first.
* **Block pages.** A block page or a 403 "blocked" answer stops the item with class `blocked` (no retries), marks the run `blocked`, and puts the site in a cooldown (`BW_BLOCK_COOLDOWN_MS`). Other items for that site fail fast instead of adding traffic. A person can look in the live view.
* **CAPTCHA and checkpoints.** Pages that match a checkpoint (URL or text) open a human step. The automation never types into a CAPTCHA.

The mock CRM has switches for all of these (`rateLimitMax`, `retryAfterSec`, `fail5xx`, `botBlock`, `captcha`, `otp`), and `test/e2e/failures.test.ts` covers them.

### A9. Act by accessibility refs

**Choice.** The explorer uses Playwright 1.65's `page.ariaSnapshot({ mode: "ai" })`, which tags elements with refs like `[ref=e12]`, and `page.getByRef(ref)`. For each action we save stable locators: `locator.normalize()` (the same as codegen), plus our own list (test id, role and name, label, placeholder, CSS id or name).

**Why.** Refs are what Playwright MCP and playwright-cli use; they are robust and the model reasons about them well. Coordinates break on any layout change. Locators saved at action time are what UI steps and fallbacks replay.

### A10. Storage: Postgres with Drizzle, PGlite when there is no server

**Choice.** One Drizzle schema and one set of SQL migrations. `DATABASE_URL` uses postgres.js. Without it, PGlite (Postgres in WASM) runs in memory or in a folder.

**Why.** The brief said Docker may be missing. PGlite keeps `pnpm test` and `pnpm demo` working anywhere with real Postgres SQL (advisory locks, `FOR UPDATE`, JSONB). Both paths pass the full suite.

## Smaller choices

* **Monorepo**: `apps/mock-crm` and `packages/core`. One core package keeps imports simple for a prototype; module folders mark the future package lines.
* **Hono** for the API and the mock CRM; `ws` for the WebSocket (plain `upgrade` handler on the same server).
* **zod v4** for recipes and API bodies. **ajv** for answer schemas.
* **Schema inference** is structural: types and required keys, extra keys allowed, `null` adds no constraint, integers and floats both count as numbers. A key is required only if every captured sample has it. Schemas for a path merge every captured answer of that path (an empty search result alone says nothing about item shape).
* **Pagination**: GET calls with the same template except a `page`-like param merge into one step with `paginate`. The runner walks pages until the list is empty or `totalPages` is reached.
* **Timeline link window**: a call links to the last action within 2 seconds before it.
* **Noise filter**: analytics hosts and paths (`/track`, `/collect`, `/beacon`, ...), fonts, third-party (different registrable domain, via `tldts`). Same-site subdomains are kept; session headers still go only to the exact origin.
* **Login calls** (body carries a password placeholder, or a `/login`, `/auth`, `/token` path) are dropped from recipes. Logins run through the credential's login flow instead.
* **Default model**: `claude-opus-5-5` with adaptive thinking and `effort: low` for speed, through the Anthropic SDK with the server-side refusal fallback (beta) and a retry without it if the server rejects the field. Override with `BW_MODEL` and `BW_MODEL_EFFORT`.
* **Playwright traces are off.** Traces store request bodies and typed values, which would break the secret rule. Our own trace is the redacted run log plus the redacted capture.
* **Viewer token in the URL fragment** (`#token=`), so it is not sent in `Referer` or logged by proxies. The WebSocket takes it as a query param because browsers cannot set headers on WebSockets. It is a per-run random token; only its SHA-256 is stored.
* **`__name` shim**: `tsx` (esbuild keepNames) wraps functions in `__name()`, which breaks `page.evaluate`. The host adds a one-line init script that defines it.
* **Headed vs headless**: headed when `DISPLAY` is set (the test runner wraps itself in `xvfb-run` when available), else headless. Screencast works in both.
* **IDs** are short random strings with a prefix (`run_`, `rcp_`, `cred_`). **Recipe versions** are append-only; healing adds a version.

## Redaction choices worth knowing

* **Key match is a substring match** on `password|passwd|pwd|pass|pw|token|access|refresh|secret|session|sid|csrf|xsrf|key|ticket|otp`, as the brief says. It over-redacts some keys (`passenger`, `keyword`, `inside`). We accept false positives; they are safe, and the compiler then treats that field as a constant.
* **High-entropy rule**: 24+ chars, at least 90% `[A-Za-z0-9_-]`, letters and digits mixed, Shannon entropy at least 3.5 bits per char. **UUIDs are exempt** (they are ids that recipes must link). Pure digits and pure words are exempt too. Long hex ids will be redacted; that is a known false positive.
* **Known secrets by value** cover raw, `encodeURIComponent`, form encoding (space as `+`, and `! ' ( ) ~` encoded), JSON-escaped, JSON-escaped then URL-encoded, base64 and base64url. Percent escapes match in either hex case. Secrets shorter than 3 chars are not matched by value.
