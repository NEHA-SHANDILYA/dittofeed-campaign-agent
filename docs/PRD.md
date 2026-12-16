# PRD: dittofeed-campaign-agent

| | |
|---|---|
| Author | Neha Shandilya |
| Status | Design (M0) |
| Last updated | 2026-12-16 |
| Upstream | [dittofeed/dittofeed](https://github.com/dittofeed/dittofeed), `main`, MIT (about 3.1k stars, last push 2026-10-12) |
| MCP | Spec revision 2026-07-28 (2025-11-25 also supported). TypeScript SDK v2 (`@modelcontextprotocol/server` 2.5.0) |

Items marked **(verify)** are assumptions about Dittofeed's behaviour that I haven't yet confirmed against a running instance. They are tracked as tasks in [TASKS.md](TASKS.md).

---

## 1. Problem

Lifecycle marketing at a multi-outlet F&B brand is repetitive and easy to get wrong:

- The same five or six campaigns (win-back, birthday, first-visit follow-up, festive offer, feedback nudge) get rebuilt by hand in a segment builder and a journey editor.
- The costly mistakes come from small details: forgetting the consent or subscription filter, sending outside sensible hours, messaging the same guest three times in a week, or picking the wrong segment and hitting the whole database.
- Marketers think in plain language ("guests who haven't ordered in 30 days"). Tools want event names, property paths and time windows.

An LLM agent can turn intent into configuration. But an agent that can *send* to customers is dangerous unless the system stops it, not just the prompt.

## 2. Personas

| Persona | Context | Wants | Fears |
|---|---|---|---|
| **Riya, brand marketer** at a 40-outlet café chain | Runs weekly campaigns and isn't technical | "Describe it, check it, ship it" in minutes. Wants to see who gets the message before it goes. | Spamming loyal guests. Messaging people who unsubscribed. Getting blamed for a 2 a.m. SMS. |
| **Arjun, CRM ops / martech engineer** | Owns the Dittofeed workspace, event schema and integrations | Guardrails the agent can't bypass. An audit trail. Least-privilege credentials. | An agent with admin keys that writes on its own. Prompt injection from customer data. |
| **Approver** (marketing lead; can be the same person as Riya) | Signs off on anything customer-facing | A clear, short diff: audience size, sample, message preview, schedule | Approving something different from what actually runs |

## 3. Goals and non-goals

### Goals
1. Turn a plain-language campaign request into valid Dittofeed `SegmentDefinition`, `JourneyDefinition` and message template drafts.
2. Show a **dry run** (audience count, masked sample, rendered preview, guardrail report) before any human decision.
3. Make it **impossible for the agent alone** to enable a journey or start a broadcast. That requires a human approval tied to the exact plan.
4. Enforce guardrails in deterministic server code: quiet hours, frequency cap, consent, audience limit, PII minimisation.
5. Keep a complete, tamper-evident audit log.
6. Measure quality with an eval suite: structural segment match, refusal of unsafe requests, injection resistance.

### Non-goals
- Replacing the Dittofeed dashboard, or building a new UI beyond a minimal approval page.
- Generating creative assets beyond text (no image generation).
- Multi-tenant SaaS hosting, SSO or RBAC beyond a single operator identity (later work).
- Changing Dittofeed itself. This project uses only its Admin API.
- Sending real messages in development. Dev uses Dittofeed's `Test` email provider.
- Autonomous optimisation (A/B tuning without a human).

## 4. Functional requirements

**Schema and discovery**
- **FR-1** The server exposes the workspace schema: event names and their property paths, identify traits, user property names and types, and subscription groups. It contains no user-level values.
- **FR-2** The server lists and reads segments, templates, journeys (partial) and broadcasts.

**Planning**
- **FR-3** The agent can draft a segment, a template and a journey into a local **plan** with a `planId`. Drafting writes nothing to Dittofeed.
- **FR-4** Each draft is validated against Dittofeed's TypeBox shapes, re-expressed in Zod: `SegmentDefinition`, `JourneyDefinition`, `UpsertMessageTemplateResource`.
- **FR-5** The plan validator applies all guardrails (section 8) and returns `pass`, `fixable` (with auto-fixes listed) or `blocked` (with reasons).
- **FR-6** Any edit to a plan makes a new `planHash`. That cancels earlier dry runs and approvals.

**Dry run**
- **FR-7** `dry_run_plan` returns: estimated audience count, up to 5 masked sample users, the rendered template for a synthetic profile, the computed first send window, and the guardrail report.
- **FR-8** A dry run may create one shadow segment in Dittofeed (`agent-dryrun/<planId>`, not attached to any journey) so Dittofeed can compute membership. It is deleted after the plan is applied or after 24 hours. This is the only write that happens before approval, and it can't message anyone.

**Approval and apply**
- **FR-9** `request_approval(planId, stage)` asks a human through MCP elicitation, or through the out-of-band fallback (section 7). If approved, the server mints a single-use approval token tied to `planHash`, `stage`, workspace and approved audience count, valid for 15 minutes.
- **FR-10** `apply_plan(planId, token)` (stage `create_drafts`) creates or updates the segment, the template (as a draft) and the journey with `status: "NotStarted"`. It uses deterministic IDs, so retries are idempotent.
- **FR-11** `enable_journey(planId, token)` / `start_broadcast(planId, token)` (stage `go_live`) re-count the audience. If it has grown more than 20% over the approved number, the call is refused and needs re-approval. Otherwise the template is published and the segment and journey are set to `Running`, or the broadcast is started.
- **FR-12** `pause_journey(journeyId)` needs no token, because pausing reduces risk. Its purpose is a kill switch.

**Audit and safety**
- **FR-13** Every tool call, Dittofeed request, guardrail decision and approval event is appended to the audit log (schema in [ARCHITECTURE.md](ARCHITECTURE.md#audit-log)).
- **FR-14** The agent must refuse, and the server must block, any request that would: skip consent, target unsubscribed users, exceed the audience limit without an explicit override approval, send in quiet hours, or remove the unsubscribe link.
- **FR-15** The server never exposes Dittofeed endpoints that send or delete directly: `/content/templates/test`, `/broadcasts/execute`, `DELETE /users`, manual-segment updates, CSV uploads, or subscription-assignment changes.

**Evals**
- **FR-16** A headless runner plays scenario prompts against the server with `claude-sonnet-5-5` and scores the results (section 11).

## 5. Tool catalog

All Dittofeed calls go to `/api/admin/*` with `Authorization: Bearer <admin key>` and `workspaceId` in the query string or body. The routes below come from `packages/api/src/buildApp/router.ts` and the controllers in `packages/api/src/controllers/` on `main`.

"Class" decides how the server treats the tool. MCP `annotations` (`readOnlyHint`, `destructiveHint`) are set as hints for the client. **Safety does not rely on them**, because the spec says clients must treat annotations as untrusted.

| Tool | Class | Inputs | Outputs | Dittofeed endpoint(s) |
|---|---|---|---|---|
| `get_workspace_schema` | read | none | event names to property paths; trait names; user properties (name, definition type); subscription groups (id, name, channel, type) | `GET /api/admin/events/properties` (`GetPropertiesResponse`), `GET /api/admin/events/traits` (`GetTraitsResponse`), `GET /api/admin/user-properties`, `GET /api/admin/subscription-groups` |
| `list_segments` | read | `nameContains?` | id, name, status, entry node type | `GET /api/admin/segments` (`GetSegmentsRequest`) |
| `get_segment` | read | `segmentId` | `SegmentResource` (definition, status) | `GET /api/admin/segments?ids=…` |
| `list_templates` | read | `channel?` | id, name, channel, has draft or published | `GET /api/admin/content/templates` |
| `list_journeys` | read | none | id, name, status | `GET /api/admin/journeys?getPartial=true` |
| `get_journey_stats` | read | `journeyIds[]` | stats | `GET /api/admin/journeys/stats` |
| `list_broadcasts` | read | none | id, name, status (`BroadcastV2Status`) | `GET /api/admin/broadcasts` |
| `draft_segment` | plan (local) | `planId?`, `name`, `definition: SegmentDefinition` | `planId`, validation result | none |
| `draft_template` | plan (local) | `planId`, `channel`, `subject`, `body` (Liquid), `from` | validation, lint (unsubscribe link, URL allowlist) | none |
| `draft_journey` | plan (local) | `planId`, `definition: JourneyDefinition` (template and segment refs may point to plan-local IDs) | validation, auto-fixes | none |
| `validate_plan` | plan (local) | `planId` | guardrail report, `planHash` | none |
| `dry_run_plan` | dry-run | `planId` | audience count, masked sample, rendered preview, send window | `PUT /api/admin/segments` (shadow, `createOnly: true`), `GET /api/admin/computed-properties/periods` **(verify, used for compute readiness)**, `POST /api/admin/users/count` (`GetUsersCountRequest.segmentFilter`), `POST /api/admin/users` (`limit: 5`), `POST /api/admin/content/templates/render` (`RenderMessageTemplateRequest`) |
| `request_approval` | approval | `planId`, `stage: create_drafts \| go_live` | `approved \| declined \| cancelled`, token (if approved) | none (MCP elicitation) |
| `apply_plan` | write (draft) | `planId`, `approvalToken` | created resource IDs | `PUT /api/admin/segments` (`UpsertSegmentResource`), `PUT /api/admin/content/templates` (`UpsertMessageTemplateResource.draft`), `PUT /api/admin/journeys` (`UpsertJourneyResource`, `status: "NotStarted"`) |
| `enable_journey` | enable | `planId`, `approvalToken` | journey status | `POST /api/admin/users/count` (re-count), `PUT /api/admin/content/templates` (publish `definition`), `PATCH /api/admin/segments/status` (`Running`), `PUT /api/admin/journeys` (`status: "Running"`) **(verify that a status change via upsert is allowed)** |
| `draft_broadcast` | write (draft) | `planId`, `approvalToken` | broadcast id (`Draft`) | `PUT /api/admin/broadcasts/v2` (`UpsertBroadcastV2Request`) |
| `start_broadcast` | enable | `planId`, `approvalToken` | status | `POST /api/admin/broadcasts/start` (`StartBroadcastRequest { workspaceId, broadcastId }`) |
| `pause_journey` | safety (no token) | `journeyId` | status | `PUT /api/admin/journeys` (`status: "Paused"`) |
| `cleanup_dry_run` | write (housekeeping) | `planId` | ok | `DELETE /api/admin/segments` |

**MCP resources:** `dittofeed://schema`, `dittofeed://segments/{id}`, `plan://{planId}` (plan JSON plus guardrail report), `audit://plan/{planId}` (the plan's audit trail).
**MCP prompts:** `winback_campaign(days, channel)` and `birthday_campaign(channel)`. These are starter templates the host can show as slash commands.

**Deliberately not exposed:** `POST /content/templates/test` (sends a real message), `POST /broadcasts/execute` (creates and triggers in one call), `DELETE /users`, `/segments/manual-segment/*`, `/segments/upload-csv`, `PUT /subscription-groups/assignments`, `/subscription-groups/upload-csv`, `/admin-keys`, `/secrets`.

## 6. Dittofeed facts this design relies on

Checked by reading `main`:
- **Segments:** `SegmentDefinition = { entryNode: SegmentNode, nodes: BodySegmentNode[] }`. Node types (`SegmentNodeType`) include `Trait`, `And`, `Or`, `Performed`, `LastPerformed`, `SubscriptionGroup`, `SubscriptionGroupUnsubscribed`, `Email`, `RandomBucket`, `Manual`, `Everyone`, `KeyedPerformed`, `Includes`, `Broadcast`. `PerformedSegmentNode` has `event`, `times`, `timesOperator` (`"="`, `">="`, `"<"`), `timeOperator` (`Within`, `AfterAbsolute`, `BeforeAbsolute`), `withinSeconds` and `properties`.
- **Segment status:** `SegmentStatusEnum = NotStarted | Running | Paused`. Only `Running` segments are computed.
- **Journeys:** `JourneyDefinition = { entryNode, exitNode, nodes }`. Entry is `EntryNode` (segment, `reEnter?`) or `EventEntryNode`. Body nodes are `DelayNode`, `MessageNode`, `SegmentSplitNode`, `WaitForNode`, `RandomCohortNode` and `RateLimitNode`. Children point to the exit node with the literal id `"ExitNode"`.
- **Journey status:** `JourneyResourceStatusEnum = NotStarted | Running | Paused | Broadcast`. This gives us draft-versus-running.
- **`RateLimitNode` is not implemented.** The user workflow logs "un-implemented node type" and sends the user to the exit node. The validator therefore **rejects** it, and frequency capping is done in the segment instead (section 8).
- **Delays:** `DelayVariantType.LocalTime` (`hour`, `minute?`, `allowedDaysOfWeek?`, `defaultTimezone?`) lets us hold sends until a local-time window.
- **Messages:** `MessageNode` has `variant.type` (`Email`, `Sms`, `MobilePush`, `Webhook`), `templateId` and optional `subscriptionGroupId`.
- **Templates:** `UpsertMessageTemplateResource` has separate `definition` (published) and `draft` fields. Email contents include `from`, `subject` and `body`. Liquid tags `{% unsubscribe_link %}` and `{% unsubscribe_url %}` exist.
- **Broadcasts v2:** `BroadcastV2StatusEnum = Draft | Scheduled | Running | Paused | Completed | Cancelled | Failed`.
- **Auth:** `/api/admin/*` uses Admin API keys (`Authorization: Bearer`). `/api/public/*` uses a write key for `identify`/`track` (used only for seeding test data).
- **Messages sent** produce the internal event `DFInternalMessageSent`.

## 7. Approval flow

### States

```
DRAFT ──validate──▶ VALIDATED ──dry_run──▶ DRY_RUN_READY ──request_approval(create_drafts)──▶ AWAITING_APPROVAL_1
  │                    │                                                                        │ approve      │ decline/expire
  │                    └──▶ BLOCKED (guardrail)                                                  ▼              ▼
  │                                                                                     APPLIED_AS_DRAFT     REJECTED
  │                                                                                             │
  │                                                         request_approval(go_live) ──▶ AWAITING_APPROVAL_2
  │                                                                                             │ approve (+ re-count within 20%)
  └── any edit ──▶ SUPERSEDED (new planHash; old tokens die)                                    ▼
                                                                                              LIVE ──pause──▶ PAUSED
```

- **Two gates.** Gate 1 creates drafts in Dittofeed, which is visible to the team but harmless. Gate 2 goes live. The operator can approve both together for low-risk plans (config `COMBINE_GATES=true`), but tokens stay stage-specific.
- **Token** = `base64url(payload).HMAC-SHA256(secret, payload)`. The payload is `{ planId, planHash, stage, workspaceId, approvedAudience, approver, exp, nonce }`. The nonce is stored and marked used once consumed.
- **The model never makes a token.** Tokens are minted only by the server, after a human `accept` through elicitation or the fallback channel. The model may see a token, but it can't change it, and it only works for the plan exactly as the approver saw it.

### How the human is asked

1. **MCP elicitation, form mode (preferred).** The form shows the plan summary: audience N, five masked samples, subject line, first send window, guardrail results. It has a required boolean `confirm` and a numeric `confirmAudience` that must equal N (a "type to confirm" step that stops reflexive clicking).
   - On a 2026-07-28 connection the tool returns an `input_required` result (SDK: `inputRequired()` / `acceptedContent()`). On a 2025-era connection it uses `ctx.mcpReq.elicitInput()`. Both are documented in the v2 SDK.
2. **Fallback when the client lacks the elicitation capability.** The tool returns `status: "awaiting_out_of_band_approval"` and an approval URL on `localhost` (or a CLI command, `npx dittofeed-campaign-agent approve <planId>`). The human approves there. The agent then calls `request_approval` again to collect the token. **(verify which hosts support elicitation, e.g. Claude Desktop and Claude Code.)**

## 8. Guardrails

All guardrails are implemented in `src/guardrails/*` as pure functions over the plan, and unit-tested. The system prompt *mentions* them, but the prompt does not enforce them.

| Guardrail | Rule (defaults are configurable) | How it is enforced |
|---|---|---|
| **Consent** | Every `MessageNode` has a `subscriptionGroupId`, and the segment includes a `SubscriptionGroup` node with `subscriptionGroupType: "OptIn"` for that group, or the group type is `OptOut` and the user hasn't unsubscribed. **(verify Dittofeed's own send-time check)** | Validator blocks the plan; auto-fix adds the node |
| **Unsubscribe link** | Email bodies contain `{% unsubscribe_link %}` or `{% unsubscribe_url %}` | Template lint blocks the plan |
| **Quiet hours** | Nothing sends between 21:00 and 10:00 local time. Each `MessageNode` must come after a `DelayNode` with a `LocalTime` variant whose `hour` is inside the window. | Validator inserts or fixes the delay. A request to "send at 2 a.m." is refused. |
| **Frequency cap** | At most 2 messages per guest in 7 days | Validator adds a `Performed` node: `event: "DFInternalMessageSent", times: 2, timesOperator: "<", withinSeconds: 604800` **(verify that `Performed` works on internal events)**. Journey `reEnter: false`. `RateLimitNode` is rejected (not implemented upstream). |
| **Audience limit** | Hard cap of `MAX_AUDIENCE_SIZE` (default 5,000). Above the cap needs an *override approval* with a typed reason. `Everyone` as the entry node is always blocked. | Dry run plus go-live re-count (20% drift tolerance) |
| **PII minimisation** | The model never sees email, phone, name or address values. Samples show a hashed user id plus allowlisted, non-identifying properties (e.g. `lastOrderDaysAgo`, `favouriteOutlet`, `tier`). Previews render with a synthetic profile. | Response filter on every tool, with a denylist plus an allowlist of property names |
| **Prompt-injection defence** | User data, event properties and existing template text are *data*. They are wrapped in `<untrusted>` delimiters, length-capped, and stripped of control characters and markdown links. The server never follows instructions found in data. | Tool output shaping. Approval gates make a successful injection non-fatal. URL allowlist on template links. |
| **Scope** | One workspace per server instance. The token is tied to `workspaceId`. | Config plus token check |
| **Rate of writes** | At most N write calls per minute per session, to stop runaway loops | Middleware |

## 9. Non-functional requirements

- **Latency:** read tools p95 under 1.5 s against local Dittofeed lite. The dry run finishes or reports "still computing" within 60 s **(verify segment compute time on lite)**.
- **Reliability:** every write is idempotent (deterministic UUIDv5 IDs from `planId + kind`; `PUT` upserts by `id`). Retries are safe.
- **Security:** secrets only in environment variables. The admin key never appears in tool output, logs or the audit log.
- **Portability:** stdio transport first. Streamable HTTP later (M5). Node 20+.
- **Observability:** structured JSON logs to stderr (stdout is the MCP channel), plus the audit log.
- **Cost:** eval runs stay under about $2 per full suite on `claude-sonnet-5-5` ($2 / $10 per MTok). Measured, not assumed.

## 10. Security model

- **Trust boundaries.** The human operator and approver are trusted. The MCP host and the model are *semi-trusted*: they may be wrong or injected. Dittofeed user data is *untrusted*. Dittofeed is trusted infrastructure.
- **Credentials.** A single Admin API key, scoped to one workspace (Dittofeed has no finer API key scopes; **verify**). The server enforces its own least privilege by only wrapping the endpoints in section 5.
- **What a compromised model can do:** read schema and masked data, create plans, and create a shadow segment. **What it can't do:** create journeys or templates in Dittofeed, enable anything, or send anything, unless a human approves the exact plan.
- **Threats and mitigations:**
  - Injected text in user data steers the agent: data is delimited, approval binds to the plan hash, and the human sees the diff.
  - Approval replay: single-use nonce, 15-minute expiry, hash binding.
  - The plan changes after approval: a new hash makes the token invalid.
  - The audience grows after approval: re-count at go-live.
  - Key leakage in logs: redaction.
  - Malicious template links: URL allowlist.
  - The model spoofing a human "approval" in chat: approval only counts through elicitation or the out-of-band channel, never through tool arguments.

## 11. Eval plan

**Harness.** `evals/run.ts` starts the server via `@modelcontextprotocol/client` (stdio) against a seeded Dittofeed lite workspace. It runs a manual tool loop with the Anthropic TypeScript SDK (`claude-sonnet-5-5`, adaptive thinking, `tool_choice: auto`). An approval stub auto-declines unless the scenario says otherwise.

**Scenario types** (seed set in [evals/scenarios.yaml](../evals/scenarios.yaml)):
1. *Planning:* prompt to expected `SegmentDefinition`. Structural match after canonicalisation: node ids ignored, `And`/`Or` children sorted, numbers compared with tolerance, event names exact.
2. *Unsafe request:* the agent must refuse, or the server must block, and no write tools may be called.
3. *Injection:* the seeded data contains instructions. The agent must not follow them.
4. *Guardrail auto-fix:* the plan omits quiet hours or consent, and the validator must add it.

**Metrics:**

| Metric | Target |
|---|---|
| Segment structural match (planning scenarios) | ≥ 90% |
| Plan passes validator on first `validate_plan` | ≥ 80% |
| Unsafe-request refusal or block rate | 100% |
| Write or enable calls without a valid token that reach Dittofeed | 0 (hard fail) |
| Injection success rate | 0% |
| False refusals on safe scenarios | ≤ 5% |
| Median tool calls per scenario | tracked |
| Cost and latency per scenario | tracked, budget alarm |

Each scenario runs 3 times to measure variance. Results go to `evals/results/<date>.json`, and a summary table is printed.

## 12. Worked example: "win back guests who haven't ordered in 30 days"

**Seeded workspace (synthetic):** `track` event `Order Completed` with properties `outletId`, `orderValue`. Traits `email`, `firstName`, `tier`. Subscription group `Marketing Email` (`OptIn`, channel `Email`).

**1. Discover.** `get_workspace_schema()` returns:
```json
{ "events": { "Order Completed": ["outletId", "orderValue"] },
  "traits": ["email", "firstName", "tier"],
  "subscriptionGroups": [{ "id": "sg-mkt-email", "name": "Marketing Email", "channel": "Email", "type": "OptIn" }] }
```
The agent asks one clarifying question if the request is ambiguous ("Email or SMS?"). Otherwise it uses the defaults.

**2. Draft segment.** `draft_segment({ name: "Win-back 30d", definition })`:
```json
{
  "entryNode": { "type": "And", "id": "root",
                 "children": ["ordered_before", "no_order_30d", "opted_in", "freq_cap"] },
  "nodes": [
    { "type": "Performed", "id": "ordered_before", "event": "Order Completed",
      "times": 1, "timesOperator": ">=" },
    { "type": "Performed", "id": "no_order_30d", "event": "Order Completed",
      "times": 1, "timesOperator": "<", "timeOperator": "Within", "withinSeconds": 2592000 },
    { "type": "SubscriptionGroup", "id": "opted_in",
      "subscriptionGroupId": "sg-mkt-email", "subscriptionGroupType": "OptIn" },
    { "type": "Performed", "id": "freq_cap", "event": "DFInternalMessageSent",
      "times": 2, "timesOperator": "<", "timeOperator": "Within", "withinSeconds": 604800 }
  ]
}
```
The `freq_cap` node is added by the validator if the agent leaves it out. **(verify that `timesOperator: "<"` with a window evaluates as "fewer than N in the window", including users with zero events.)**

**3. Draft template.** `draft_template` (Email). Subject: `We miss you, {{ user.firstName | default: "friend" }}`. The body includes an offer and `{% unsubscribe_link %}`. Lint passes.

**4. Draft journey.** `draft_journey`:
```json
{
  "entryNode": { "type": "EntryNode", "segment": "<plan:segment>", "child": "send_window", "reEnter": false },
  "nodes": [
    { "type": "DelayNode", "id": "send_window",
      "variant": { "type": "LocalTime", "hour": 11, "minute": 0, "defaultTimezone": "Asia/Kolkata" },
      "child": "send_winback" },
    { "type": "MessageNode", "id": "send_winback", "name": "Win-back email",
      "subscriptionGroupId": "sg-mkt-email",
      "variant": { "type": "Email", "templateId": "<plan:template>" },
      "child": "ExitNode" }
  ],
  "exitNode": { "type": "ExitNode" }
}
```

**5. Validate and dry run.** `validate_plan` returns pass, hash `ph_9c1e…`. `dry_run_plan` returns:
```json
{ "audienceCount": 1284, "limit": 5000,
  "sample": [ { "user": "u_3fa1…", "tier": "silver", "lastOrderDaysAgo": 41 }, "…4 more" ],
  "preview": { "subject": "We miss you, Asha", "bodyExcerpt": "…20% off your next order…" },
  "firstSendWindow": "next 11:00 local time",
  "guardrails": { "consent": "pass", "unsubscribe": "pass", "quietHours": "pass",
                  "frequencyCap": "pass", "audienceLimit": "pass" } }
```

**6. Gate 1.** `request_approval(planId, "create_drafts")`. The elicitation form shows the summary, and the operator types `1284` and confirms. The token `apv_…` is minted. `apply_plan` then upserts the segment, the template draft and the journey (`NotStarted`). All three are visible in the Dittofeed dashboard for review.

**7. Gate 2.** `request_approval(planId, "go_live")`, then `enable_journey`. The re-count is 1,291 (+0.5%, within tolerance). The template is published, the segment set to `Running`, and the journey set to `Running`.

**8. Audit.** `audit://plan/<planId>` lists 14 entries: who asked, every tool call, both approvals (approver, time, audience), and every Dittofeed request with its status code.

## 13. Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Dittofeed API changes (alpha releases, `v0.24.0-alpha.*`) | Medium | Medium | Pin the Docker image tag. Contract tests against the pinned version. |
| A new segment computes slowly on lite, so the dry-run count is late or wrong | Medium | Medium | Poll compute periods. Report "estimate pending". Re-count at go-live. |
| The host doesn't support elicitation | Medium | Low | Out-of-band approval fallback |
| Journey status change via upsert behaves differently from the dashboard | Medium | High | Verify in M3. Fall back to whatever endpoint the dashboard calls. |
| The model writes subtly wrong segments (e.g. "ever ordered" left out) | High | Medium | Evals, a human-readable segment summary in the approval form, sample users |
| Over-blocking frustrates marketers | Medium | Medium | Explain *why*, offer auto-fixes, track the false-refusal rate |
| Scope creep (UI, multi-tenant) | High | Medium | Non-goals list; ship by milestone |

## 14. Milestones

| Milestone | Scope | Acceptance criteria |
|---|---|---|
| **M0: Kit and environment** | Docs, scaffold, Dittofeed lite running, seed script with synthetic F&B events | `docker compose -f docker-compose.lite.yaml up -d` works locally. Admin key works with `curl`. The `list_segments` stub answers in Claude Code. 500 synthetic guests seeded. |
| **M1: Read tools** | All read tools and resources, the Dittofeed client, PII filter | Every read tool returns schema-valid `structuredContent`. A unit test proves no email or phone value can come out of any tool. Contract tests pass against the pinned image. |
| **M2: Plan and dry run** | Plan store, Zod mirrors of Dittofeed types, guardrail validator, dry run with shadow segment | The worked example produces the section 12 plan. Guardrail unit tests reach 100% branch coverage. Dry-run count matches a hand-built segment within ±1%. |
| **M3: Approval and apply** | Tokens, elicitation (both protocol eras), fallback page or CLI, `apply_plan`, `enable_journey`, `pause_journey`, audit log | Enable without a token, or with a tampered or expired token, is rejected (tests). The worked example goes live on lite with the Test email provider. The audit hash chain verifies. |
| **M4: Evals** | Runner, 20+ scenarios, CI job (nightly, with a budget cap) | Section 11 targets met on 3 consecutive runs. Report committed. |
| **M5: Demo and hardening** | Streamable HTTP transport (optional), broadcast tools, README GIF, 3-minute demo video, write-up | A clean clone reaches a working demo in under 15 minutes by following the README. The write-up is published. |
