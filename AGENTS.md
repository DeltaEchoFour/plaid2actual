# AGENTS.md

Guidance for AI coding agents working in this repository.

## Project overview

plaid2actual imports bank transactions from Plaid into Actual Budget. It targets Plaid's Trial plan (10 production Items), but works with any plan. It is a web app (one password-protected account) that also runs scheduled imports.

- `src/index.js`: entry point. Wires everything together, serves on port 3000 and starts the scheduler.
- `src/server.js`: Fastify app (`buildApp`): the JSON API under `/api`, sessions and the static UI in `public/`.
- `src/auth.js`: signed session cookies (the session itself lives in server memory, so logging out ends it) and login throttling.
- `src/service.js` and `src/service/`: everything a signed-in user can do. `service.js` composes the modules (`createService`) and re-exports what the rest of the app imports; `context.js` holds what they share (dependencies, in-progress state, `keyFor`, `plaidFor`, `actualCreds`, `external`); `shared.js` the helpers, constants and `UserError` that need no dependencies; then one module per topic: `settings.js` (Plaid/Actual/sync settings, budget choice), `autounlock.js`, `banks.js` (link, relink, refresh, unlink), `mappings.js`, `importing.js` (import, balance check, overview). They read and write the db.
- `src/scheduler.js`: runs each user's import every `sync.intervalMinutes`.
- `src/db.js`: the database: one JSON file (`/config/db.json`), serialized atomic writes.
- `src/secrets.js`: AES-GCM encryption of stored secrets with a per-user data key, wrapped with a key derived from the user's password (scrypt). The in-memory keyring holds unlocked keys.
- `src/plaid.js`: Plaid client per user and the `/transactions/sync` loop.
- `src/actual.js`: the Actual runner (global queue) and Plaid → Actual transaction mapping/reconciliation.
- `src/helpers.js`: pure helpers.
- `src/config.js`: config dir and port.
- `public/`: the web UI. No build step: `index.html`, `app.js` (session check, sidebar, hash router), `lib/` (DOM helper, API client, formatting, shared UI, Plaid Link) and one module per page in `views/`.
- `test/`: `node:test` suite.
- `Dockerfile` / `docker-compose.yml`: container image and example deployment.

## Checklist for every change

### Tests

- Run the suite before and after changes: `npm ci && npm test`
- Add or update tests in `test/` for any behavior change or bug fix.
- Prefer table-driven loops over near-identical tests when cases differ only in inputs and expected output (see `test/config.test.js`).
- `test/actual.test.js` runs against a real, throwaway local Actual budget. Use it for anything that touches reconciliation instead of mocking the Actual API.
- API tests use `fastify.inject` with a fake Plaid client and a real local Actual budget behind a fake runner (`test/server-*.test.js`: `server-auth` for the account, login and sessions; `server-settings`; `server-banks`; `server-import`, which share the setup in `test/support/server-harness.js`). Tests must never hit the network or real config.

### Plaid usage

- Every new access token permanently counts against the Trial plan's Item limit, and `/item/remove` does not give it back. Never add flows that create Items when an existing one could be reused. Re-authentication goes through Link update mode.
- Usage is tracked per user and environment in `itemsCreated` (recorded the moment a public token is exchanged) and compared to the user's connection limit (`-1` = unlimited). Never remove ids from `itemsCreated`, including on unlink.
- Unlinking must keep requiring `confirmNoRefund: true` (server-side), because it doesn't free up a connection.
- New bank logins are checked for duplicates before the public token is exchanged (exchanging is what uses a connection): `findDuplicateItem` in `src/helpers.js`, called from the serialized `exchangePublicToken` in `src/service.js`. When a duplicate can't be ruled out, refuse. Never relax this, skip it, or exchange first and check later; keep the `never linking the same bank login twice` tests passing and extend them for new cases.
- Users always get Plaid Production: there is no environment setting or UI for Sandbox. Tests use Sandbox through `createService({ plaidEnv: "sandbox" })`, and local test setups through `PLAID2ACTUAL_TEST_PLAID_ENV=sandbox` (set only in `docker-compose.test.yml`; deliberately not in the README or `docker-compose.yml`). In that mode the UI shows a test-mode banner on every page. Never expose either option to users.
- Don't call per-request billed endpoints (`/accounts/balance/get`, `/transactions/refresh`) implicitly.
- Never log access tokens, secrets or full Plaid error objects (their request config includes the secret). Use `describeError`.

### Security

- plaid2actual connects to Actual with an API key (`sessionToken`), never the server password. Don't add a password sign-in.
- All Actual API use goes through the runner in `src/actual.js` (`withBudget` / `listBudgets`). `@actual-app/api` is a process-wide singleton, so never call it directly from request handlers.
- Secrets (Plaid secret, bank access tokens, Actual API key and end-to-end encryption password) are stored only via the user's cipher (`keyFor(userId)` in `src/service/context.js`) and are write-only in the API: return `hasX: true`, never the value.
- The password is the only key to stored secrets. Never store the password, a hash of it, or an unwrapped data key on disk, and never add a server-wide key that could decrypt them. The one exception is the opt-in "keep importing after a restart" (`autoUnlock`): the data key wrapped with the contents of a Docker secret file (`/run/secrets/unlock_key`, read by `readUnlockKeyFile`), never with anything stored in `/config`. It must stay off by default, need the password to turn on, and keep every API route except imports behind a login. Keep its risks and best practices in the README. After a restart, keys are locked until login; code that needs secrets must handle the locked state (423).
- The Actual runner deletes Actual's local data (budget copy, server token, budget keys) after every session and at startup. Keep it that way: it would otherwise be readable without the password.
- A session cookie holds a random id, signed with a random per-process key, and the sessions are remembered only in memory: logging out ends the session even for a copied cookie, and a restart logs everyone out (which is what unlocks the keys again). Don't persist sessions or make them stateless again.
- The app speaks plain HTTP and is meant for a trusted network or behind an HTTPS reverse proxy. Keep the README's "Running it safely" section accurate, and never document or default to exposing it publicly.
- The example compose file and the CI smoke test run the container read-only with all capabilities dropped except `DAC_OVERRIDE`, which writing to a user-owned `/config` needs (`/config` and `/tmp` are the only writable paths). Any new runtime write location must be under one of them, and the smoke test must still pass.
- Every API route except session/setup/login/logout must require a session (the `sessions` test lists them; add new routes there).
- There is one account with a password and no username, and no password reset. Don't add flows that replace the password without the current one.

### UI

- Build DOM with `h()` from `public/lib/dom.js`; never `innerHTML`, since bank names, account names and errors come from Plaid/Actual (`test/ui.test.js` enforces this).
- No inline scripts: the CSP allows only same-origin scripts and Plaid Link's CDN.
- Every color comes from the tokens at the top of `public/styles.css`, with light and dark values.
- Plaid Link flows go through `connectBank` in `public/lib/plaid-link.js`, which also finishes OAuth redirects.

### README

Update `README.md` when a change affects users, in particular:

- New, renamed, or removed environment variables → update the **Parameters** table.
- Changes to installation or run instructions → update **Installation**.
- New known caveats → update **Limitations**.

### Docker

Keep these in sync with any parameter changes:

- `docker-compose.yml` (documents required and optional env vars)
- The **Parameters** table in `README.md` (the only other place variables are documented)
- Startup configuration problems (the config dir) throw `ConfigError` (exit code 2). Everything else is configured in the app; there are no user environment variables besides `DEBUG` (`PLAID2ACTUAL_TEST_PLAID_ENV` is a test-only exception, see Plaid usage).
- New files needed at runtime must be added to the `Dockerfile` `COPY` and the `.dockerignore` allowlist.
- Licensing: the project is GPL-3.0-only. Keep `LICENSE`, `NOTICE` (which carries the MIT notice for the actualplaid-derived code), the README License section and the `license` field in `package.json` and `package-lock.json` in step; `test/license.test.js` checks it. Never put the owner's name in them: the copyright holder is "plaid2actual contributors".

plaid2actual only supports running in Docker. `PLAID2ACTUAL_CONFIG_DIR` is set to `/config` by the `Dockerfile`, and the app refuses to start without it. It is internal, not a user parameter: don't add it to the README or `docker-compose.yml`. Tests set it to a temp dir. Don't add ways to run the app outside the container (env files, configurable ports). Keep environment variables to a minimum; settings belong in the app.

There is no migration path from the original actualplaid (old config files, `development` environment, old variable names). Don't add compatibility code for it.

## CI / release

- `.github/workflows/tests.yml`: runs `npm test` on PRs that change critical files, and as the first step of `build.yml` for pushes to `main`. Can also be run manually.
- `.github/workflows/build.yml`: runs on every push to `main` (except pushes that only change `.md` files or `docs/`) and can be started manually, from `main` only (it refuses other branches). Runs the unit tests, then the Sandbox integration tests, and only if both pass builds the image, builds each architecture on a runner of its own kind (amd64 and arm64, no emulation), starts each image as a smoke test (it must report healthy through the Dockerfile `HEALTHCHECK` and serve the app), pushes them by digest and then tags both as `owlcaribou/plaid2actual:dev`. Builds run one at a time; a newer push waits for the running one, and if several pile up only the newest runs next. Only the repository owner can push to `main` (a GitHub ruleset).
- `.github/workflows/integration.yml`: end-to-end tests (`npm run test:integration`, `test/integration/`) against Plaid's Sandbox and a throwaway Actual server started in the job. Runs manually and as a required step of `build.yml` (so on every push to `main` except docs-only ones); never on pull requests or a schedule. Plaid keys are the `PLAID_CLIENT_ID` and `PLAID_CLIENT_SECRET` secrets of the `sandbox` environment, which is restricted to `main`. Never print secrets, access tokens or raw Plaid errors in these tests (use `describeError`), never add `pull_request_target` or a pull_request trigger to this workflow, and never add a way to make it check out a ref other than the run's own (that would let other branches' code run with the secrets).
- `.github/workflows/promote-latest.yml`: promotes `dev` to `latest` and cuts a GitHub release, with notes built by `.github/scripts/release-notes.sh`.

Release notes list one line per commit on `main` (or the PR title for merged PRs), so:

- Write commit subjects and PR titles as user-facing changes, e.g. "Relink a bank without using another connection".
- Add `[skip changelog]` to the commit message or PR title for internal-only changes (tests, CI, docs for agents).
