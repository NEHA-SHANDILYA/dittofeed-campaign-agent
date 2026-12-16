# Tasks

Each checkbox is roughly one issue or PR. **(verify)** marks an open question about Dittofeed or MCP behaviour that the task must answer and record in `docs/ARCHITECTURE.md` section 8.

## M0: Kit and environment

- [ ] **Run Dittofeed lite locally.** Upstream docs (`packages/docs/deployment/self-hosted/docker-compose.mdx`) currently say:
  ```bash
  git clone https://github.com/dittofeed/dittofeed.git && cd dittofeed
  touch .env            # set SECRET_KEY, PASSWORD, DATABASE_PASSWORD, CLICKHOUSE_PASSWORD
  # uncomment `env_file: - .env` in docker-compose.lite.yaml (per docs)
  docker compose -f docker-compose.lite.yaml up -d
  ```
  Confirm the dashboard at `http://localhost:3000` (single-tenant, default password `password`). Note that `docker-compose.lite.yaml` on `main` pins `dittofeed/dittofeed-lite:v0.23.0`, while GitHub releases are at `v0.24.0-alpha.*`. **(verify)** which tag works, and pin it in our docs. Watch for port clashes: 3000, 5432, 7233, 8080, 8123, 9000.
- [ ] After the first boot, remove or comment out `BOOTSTRAP: "true"`, as the compose file comments say.
- [ ] Set up the `Test` email provider in the workspace, so nothing really sends.
- [ ] Create an Admin API key (Settings). `curl -H "Authorization: Bearer $KEY" "http://localhost:3000/api/admin/segments?workspaceId=$WS"` returns `{ segments: [...] }`.
- [ ] Write `scripts/seed.ts`: 500 synthetic guests through `POST /api/public/apps/identify` and `/track` (write key). Events: `Order Completed` {`outletId`, `orderValue`}, with order dates spread over 0–120 days. Traits: `email` (example.com), `firstName`, `tier`, `birthday`. Include 3 guests with injection strings in `firstName`. Note: the order timestamps in the past must be honoured. **(verify)** that the `timestamp` field on track works.
- [ ] Create the subscription group `Marketing Email` (OptIn) and opt in about 70% of guests.
- [ ] `npm install && npm run build`. Add the stub to Claude Code with `claude mcp add` and confirm `list_segments` works.
- [ ] Add CI: typecheck and lint on PRs.

## M1: Read tools

- [ ] `src/dittofeed/client.ts`: typed fetch wrapper. Base URL, Bearer key, `workspaceId` injection, timeout, retry on GET, error mapping. Redact the key from errors.
- [ ] `src/dittofeed/types.ts`: Zod mirrors of `SegmentDefinition` (all `SegmentNodeType`s used), `JourneyDefinition`, `UpsertMessageTemplateResource`, `UpsertJourneyResource`, `UpsertSegmentResource`, `GetUsersRequest`. Add a script that diffs them against upstream `packages/isomorphic-lib/src/types.ts`.
- [ ] `get_workspace_schema` (events/properties, events/traits, user-properties, subscription-groups).
- [ ] `get_segment`, `list_templates`, `list_journeys` (`getPartial=true`), `get_journey_stats`, `list_broadcasts`.
- [ ] Resources: `dittofeed://schema`, `dittofeed://segments/{id}`.
- [ ] `src/shape/pii.ts`: denylist (email, phone, name, address, ip, deviceToken) plus allowlist config. A property-based test shows no denylisted value ever comes out.
- [ ] `src/shape/untrusted.ts`: wrapper, length cap, URL and control-character stripping.
- [ ] Contract tests against the pinned Dittofeed image, run with docker compose in CI (nightly).

## M2: Plan and dry run

- [ ] Plan store (SQLite via `better-sqlite3` or `node:sqlite`, **(verify)** the `node:sqlite` stability on Node 22). `planHash` = sha256 of canonical JSON.
- [ ] `draft_segment`, `draft_template`, `draft_journey`, using plan-local references (`<plan:segment>`, `<plan:template>`).
- [ ] Guardrail: consent (subscription-group node plus `MessageNode.subscriptionGroupId`). Auto-fix.
- [ ] Guardrail: unsubscribe link lint (`{% unsubscribe_link %}` / `{% unsubscribe_url %}`).
- [ ] Guardrail: quiet hours (LocalTime `DelayNode` before each `MessageNode`, hour inside the window). Auto-fix. **(verify)** how the user's timezone is resolved.
- [ ] Guardrail: frequency cap via a `Performed` `DFInternalMessageSent` node. **(verify)** on lite that it filters correctly.
- [ ] Guardrail: reject `RateLimitNode` (not implemented upstream; it exits users) and `Everyone` entry.
- [ ] Guardrail: URL allowlist in templates.
- [ ] `validate_plan` and the `plan://{planId}` resource.
- [ ] `dry_run_plan`: shadow segment (`createOnly: true`, `status: "Running"`), compute polling **(verify)** with `GET /api/admin/computed-properties/periods`, `POST /users/count`, `POST /users` (limit 5, masked), `POST /content/templates/render` with a synthetic profile.
- [ ] **(verify)** the semantics of `timesOperator: "<"` with `withinSeconds` on users with zero events in the window.
- [ ] `cleanup_dry_run` plus a 24-hour sweeper.
- [ ] Unit tests: 100% branch coverage on `src/guardrails`.

## M3: Approval, apply, audit

- [ ] Token service: HMAC sign and verify, nonce store, 15-minute expiry, stage binding.
- [ ] `request_approval` on 2025-era connections: `ctx.mcpReq.elicitInput({ mode: 'form', ... })`.
- [ ] `request_approval` on 2026-07-28 connections: `inputRequired()` / `acceptedContent()`.
- [ ] Fallback: localhost approval page (shows the server-generated summary) and an `approve <planId>` CLI.
- [ ] **(verify)** elicitation support in Claude Desktop and Claude Code. Record the results in the README.
- [ ] `apply_plan`: deterministic UUIDv5 IDs; upsert segment, template `draft` and journey (`NotStarted`). Store the result under `(planHash, stage)`.
- [ ] **(verify)** whether a journey can reference a template with only a `draft`, and whether the dashboard needs the journey `draft` UI graph.
- [ ] `enable_journey`: re-count (≤ 20% drift), publish the template `definition`, `PATCH /segments/status` to `Running`, `PUT /journeys` to `status: "Running"`. **(verify)** that this matches the dashboard's start action.
- [ ] `pause_journey` (no token).
- [ ] `draft_broadcast` (`PUT /broadcasts/v2`) and `start_broadcast` (`POST /broadcasts/start`, read status before any retry).
- [ ] Audit log: schema, append, hash chain, `npm run audit:verify`, and the `audit://plan/{planId}` resource.
- [ ] Negative tests: no token, tampered token, expired token, reused nonce, wrong stage, plan edited after approval, wrong workspace.
- [ ] End-to-end on lite: the worked example from PRD section 12 goes live with the Test provider.

## M4: Evals

- [ ] `evals/run.ts`: start the server with `@modelcontextprotocol/client` (stdio). Anthropic TS SDK manual loop with `claude-sonnet-5-5`, adaptive thinking, `tool_choice: auto` (forced tool choice isn't supported on this model). Approval stub driven by the scenario.
- [ ] `evals/score.ts`: canonicalise segments (drop ids, sort children, normalise windows), structural match, refusal detection, unauthorised-write detection from the audit log.
- [ ] Grow `scenarios.yaml` to 20 or more: 10 planning, 5 unsafe, 3 injection, 2 auto-fix.
- [ ] Run each scenario 3 times. Report mean and min. Record token usage and cost from response `usage`.
- [ ] Nightly CI job with a spend cap. Commit `evals/results/*.json` summaries.
- [ ] Hit the PRD section 11 targets on 3 consecutive runs.

## M5: Demo and hardening

- [ ] Optional Streamable HTTP transport (`@modelcontextprotocol/node` or the Express middleware) with Host-header validation.
- [ ] MCP prompts: `winback_campaign`, `birthday_campaign`.
- [ ] README: GIF, a "tested hosts" table, and a troubleshooting section.
- [ ] A 3-minute demo video following the script in `INTERVIEW_GUIDE.md`.
- [ ] A write-up: "Letting an LLM near your send button: approval tokens bound to plan hashes".
- [ ] Fresh-clone test: a new machine reaches the demo in under 15 minutes.
