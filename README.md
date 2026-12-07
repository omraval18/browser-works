# browser-works

AI-recorded, replayable browser automation.

An AI agent (or a script, or a person) does a task **once** in a real browser.
While it works, we capture its actions and the site's own network calls.
Code turns the capture into a **recipe**: a JSON list of code steps. A recipe
prefers the site's own API calls, replayed from inside the signed-in page. UI
steps (Playwright locators) are the fallback. A workflow engine then replays
the recipe on many items, on a schedule or on demand, **with no AI**.

Status: prototype v1. See [docs/STATUS.md](docs/STATUS.md) for what works and the measured numbers.

## How it works

```mermaid
flowchart LR
  subgraph P1["Phase 1: build once (AI, script or person)"]
    D["Driver<br/>AI by accessibility refs,<br/>script, or person in live view"] --> B1["Chromium<br/>(persistent profile per login)"]
    B1 -- "CDP Network: fetch/XHR" --> R["Recorder"]
    D -- "actions + locators" --> R
    R --> X["Redactor<br/>(before anything is stored<br/>or shown to the AI)"]
    X --> T["Timeline<br/>drop noise, link call to action"]
    T --> M["Field matcher (no AI)<br/>input / earlier answer /<br/>session / constant"]
    M --> C["Compiler<br/>AI picks and names calls;<br/>code builds templates, guards,<br/>schemas, UI fallbacks"]
    C --> PR["Prover<br/>replay item 1 and item 2"]
  end
  PR --> RC[("Recipe<br/>versioned JSON in Postgres")]
  subgraph P2["Phase 2: run many times (no AI)"]
    E["Engine<br/>in-process or Hatchet<br/>cron, fan-out, 1 run per login,<br/>retries, durable waits"] --> RU["Runner<br/>request steps: fetch inside the page<br/>UI steps: ordered locators<br/>human steps: pause"]
    RU --> B2["Chromium<br/>(same login profile)"]
    RU -- "human step" --> H["Viewer page<br/>live screencast, input,<br/>secure input"]
  end
  RC --> E
  API["HTTP API + CLI"] --> E
```

Key rules:

* Recipes reference logins by id (`"login": "cred_x"`). They never hold secrets.
* Session values (CSRF token, bearer token) are read **inside the page** at replay time. They never reach Node, logs or the recipe.
* Every write has a duplicate guard: a read-check (`skipIf`) and an idempotency key stored before the call.
* A schema mismatch stops the item. We never return guessed data.
* A CAPTCHA, a password, a one-time code, or a block page stops the automation and asks a person. We do not try to get around them.

## Quickstart

Requirements: Node 22+, pnpm, and a Chromium (Playwright's, or Google Chrome).

```bash
pnpm install
npx playwright install chromium     # or set BW_CHROME_PATH=/path/to/chrome
pnpm test                           # unit + e2e (uses PGlite if DATABASE_URL is not set)
pnpm demo                           # the whole loop on the mock CRM, with numbers
```

With Postgres (recommended outside tests):

```bash
docker compose up -d postgres
export DATABASE_URL=postgres://postgres:postgres@localhost:5432/bw
pnpm test
```

`pnpm test` runs the browser headed under `xvfb-run` when there is no display
and `xvfb-run` exists. Otherwise it runs headless. Set `BW_HEADLESS=1` to force headless.

### Run the demo with the live view

```bash
BW_DEMO_KEEP=1 PORT=4000 MOCK_CRM_PORT=4010 pnpm demo
# open the "live view" URL it prints
```

### Use it on a site

```bash
pnpm serve                                    # API, viewer and engine on :4000
pnpm bw credential --id cred_crm --site https://crm.example.com \
  --username me@example.com --login-url https://crm.example.com/login
pnpm bw record --driver person --task "Create a contact if missing" \
  --site https://crm.example.com --start-url https://crm.example.com/contacts --login cred_crm
# Open the printed live view, sign in through the secure input, do the task, then:
#   curl -X POST localhost:4000/explore/<id>/finish
pnpm bw compile <captureId> --name create-contact --login cred_crm
pnpm bw prove <recipeId> --items two-items.json
pnpm bw run <recipeId> --items items.json
pnpm bw schedule <recipeId> --cron "0 * * * *" --items items.json
```

## Without an AI key

Everything works without `ANTHROPIC_API_KEY`:

* **Person drives**: a person does the task in the live view while capture runs (`--driver person`, or `POST /explore` with `"driver": "person"`).
* **Scripted driver**: code drives the browser through the same ref-based tools the AI uses. The tests and the demo use this.
* The compiler uses deterministic heuristics instead of the model. The healer is off.

With a key, the AI explorer drives by accessibility refs, the compiler asks the
model to pick and name calls, and the healer can repair a broken UI locator once.

## Environment variables

| Name | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | unset: PGlite in memory | Postgres connection string |
| `BW_DATA_DIR` | `.data` | Browser profiles, logs, captures, recipe files |
| `BW_SECRET_KEY` | unset | 32 bytes (hex or base64). Needed only to save a credential. AES-256-GCM at rest |
| `ANTHROPIC_API_KEY` | unset | Turns on the AI explorer, AI compiler and healer |
| `BW_MODEL` | `claude-opus-5-5` | Model id |
| `BW_MODEL_EFFORT` | `low` | Model effort (`low`, `medium`, `high`) |
| `BW_ENGINE` | `in-process` | `in-process` or `hatchet` |
| `HATCHET_CLIENT_TOKEN`, `HATCHET_CLIENT_HOST_PORT`, `HATCHET_CLIENT_TLS_STRATEGY` | | Hatchet connection |
| `BW_API_TOKEN` | unset | If set, API routes need `Authorization: Bearer <token>` |
| `BW_CHROME_PATH` | auto | Browser binary when Playwright's Chromium is not installed |
| `BW_HEADLESS` | auto | `1` to force headless |
| `BW_BLOCK_COOLDOWN_MS` | `600000` | How long a site stays paused after a block page |
| `PORT`, `HOST` | `4000`, `127.0.0.1` | API server |
| `HATCHET_IT` | unset | `1` runs the Hatchet integration test |

## HTTP API

| Method and path | What it does |
|---|---|
| `POST /credentials` | Add a login. `saveSecret: true` stores the password encrypted |
| `POST /explore` | Phase 1 with `driver: "ai"` or `"person"`. Returns a viewer URL |
| `POST /explore/:id/finish` | Person mode: the person is done |
| `POST /captures/:id/compile` | Capture to recipe |
| `POST /recipes`, `GET /recipes/:id` | Save (new version) or read a recipe |
| `POST /recipes/:id/prove` | Replay on item 1 and item 2 |
| `POST /recipes/:id/runs` | Start a run: `{ items: [...], credentialId? }` |
| `POST /recipes/:id/schedules` | Cron schedule |
| `GET /runs/:id` | Status, items, outputs, logs, open human steps |
| `POST /runs/:id/human-steps/:stepId` | Finish (or cancel) a human step |
| `POST /runs/:id/human-steps/:stepId/secret` | Secure input. Viewer token only. Typed into the page, never stored |
| `GET /viewer/:runId#token=...` | The live view |
| `WS /ws/runs/:runId?token=...` | Screencast frames and input |

## Repository layout

```
apps/mock-crm/            test target: login, CAPTCHA, OTP, JSON API, CSRF, rate limits, block page
packages/core/src/
  capture/                CDP recorder, action log
  redact/                 redaction rules
  compile/                timeline, field matcher, compiler
  recipe/                 zod schema, templates, JSON schema inference
  replay/                 runner, login flow, healer, rate limiter, failure classes
  engine/                 Engine interface, in-process engine, Hatchet adapter
  human/                  human steps and secure input
  server/                 HTTP API, viewer page, screencast relay
  explore/                explorer (AI, scripted, person) and ref-based tools
  model/                  Model interface, Anthropic adapter, fake model
  db/                     Drizzle schema and migrations
packages/core/test/       unit and e2e tests
docs/                     PLAN, DECISIONS, SECURITY, STATUS
docker-compose.yml        Postgres and Hatchet Lite
docker-compose.targets.yml EspoCRM, Twenty, OpenEMR to try on your machine
```

## Docs

* [docs/PLAN.md](docs/PLAN.md): the brief
* [docs/DECISIONS.md](docs/DECISIONS.md): architecture and the reasons for each choice
* [docs/SECURITY.md](docs/SECURITY.md): redaction rules, the secret flow, what the AI sees
* [docs/STATUS.md](docs/STATUS.md): what works, what is stubbed, gaps, numbers

## License

MIT
