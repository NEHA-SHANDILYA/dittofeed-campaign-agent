# Architecture

Status: design. This document describes the target design for M3. The M0 stub implements only `list_segments` in `src/server.ts`.

## 1. Components

```mermaid
flowchart LR
  subgraph Host["MCP host (Claude Desktop / Claude Code / eval runner)"]
    LLM["Claude<br/>(eval default: claude-sonnet-5-5)"]
    Client["MCP client<br/>(elicitation UI)"]
  end

  subgraph Server["dittofeed-campaign-agent (Node 20, stdio)"]
    Tools["Tool layer<br/>registerTool + Zod schemas"]
    Shaper["Output shaper<br/>PII filter · untrusted-data wrapper"]
    Planner["Plan store<br/>plans · planHash"]
    Guard["Guardrail validator<br/>pure functions"]
    Approve["Approval service<br/>elicitation / fallback · HMAC tokens · nonces"]
    DF["Dittofeed client<br/>typed fetch · retries · idempotent IDs"]
    Audit["Audit log<br/>append-only · hash chain"]
    DB[("SQLite<br/>.data/agent.db")]
  end

  Fallback["Local approval page / CLI<br/>(when host lacks elicitation)"]
  Human(("Operator / approver"))

  subgraph Dittofeed["Dittofeed lite (docker compose)"]
    API["/api/admin/*<br/>Bearer admin key"]
    PG[("Postgres")]
    CH[("ClickHouse")]
    TW["Temporal<br/>journeys & broadcasts"]
  end

  Human <--> Client
  Human <--> Fallback
  LLM <--> Client
  Client <-->|"JSON-RPC over stdio"| Tools
  Tools --> Shaper
  Tools --> Planner --> Guard
  Tools --> Approve
  Approve <--> Fallback
  Tools --> DF --> API
  API --- PG & CH & TW
  Planner & Approve & Audit --> DB
  Tools -. every call .-> Audit
  DF -. every request .-> Audit
```

**Key boundaries**
- **The LLM can only reach Dittofeed through the tool layer.** The tool layer wraps a fixed allowlist of endpoints (see PRD section 5).
- **Guardrails and token checks run in the server**, not in the prompt. Tool annotations (`readOnlyHint` etc.) are hints for the host, and the MCP spec says they are untrusted.
- **Output shaping** happens before anything returns to the model: PII denylist and allowlist, `<untrusted>` wrapping, length caps.

### Planned source layout

```
src/
  server.ts              # McpServer, transport, tool registration
  tools/                 # one file per tool: schema + handler
  dittofeed/client.ts    # typed wrapper over /api/admin/*
  dittofeed/types.ts     # Zod mirrors of SegmentDefinition, JourneyDefinition, ...
  plan/store.ts          # plans, versions, planHash (sha256 of canonical JSON)
  guardrails/*.ts        # consent, unsubscribe, quietHours, frequencyCap, audience, urls
  approval/*.ts          # elicitation (both eras), fallback server, tokens
  audit/log.ts           # append + verify chain
  shape/*.ts             # PII filter, untrusted wrapper
evals/
  scenarios.yaml  run.ts  score.ts
```

## 2. Sequence: plan → dry run → approve → apply → go live

```mermaid
sequenceDiagram
  autonumber
  actor Op as Operator
  participant H as Host + Claude
  participant S as MCP server
  participant G as Guardrails
  participant A as Approval svc
  participant D as Dittofeed /api/admin
  participant L as Audit log

  Op->>H: "Win back guests who haven't ordered in 30 days"
  H->>S: get_workspace_schema()
  S->>D: GET events/properties, events/traits, user-properties, subscription-groups
  D-->>S: schema
  S-->>H: schema (no user values)
  H->>S: draft_segment / draft_template / draft_journey
  S->>G: validate(plan)
  G-->>S: pass + auto-fixes (freq cap, LocalTime delay)
  S->>L: plan.created (planHash)
  S-->>H: planId, planHash, report

  rect rgb(240,240,240)
  note over H,D: Dry run (only write = shadow segment, no journey attached)
  H->>S: dry_run_plan(planId)
  S->>D: PUT segments {name:"agent-dryrun/<planId>", createOnly:true, status:"Running"}
  S->>D: poll computed-properties/periods (verify)
  S->>D: POST users/count {segmentFilter:[shadowId]}
  S->>D: POST users {segmentFilter, limit:5}
  S->>D: POST content/templates/render (synthetic profile)
  S->>S: mask PII, wrap untrusted
  S->>L: dryrun.completed (count, guardrails)
  S-->>H: count 1284, masked sample, preview
  end

  H->>S: request_approval(planId, "create_drafts")
  S->>A: build summary for planHash
  A-->>Op: elicitation form (summary, confirm, type audience count)
  Op-->>A: accept {confirm:true, confirmAudience:1284}
  A->>L: approval.granted (approver, stage, planHash)
  A-->>S: token (single-use, 15 min)
  S-->>H: approved + token

  H->>S: apply_plan(planId, token)
  S->>A: verify(token, planHash, stage) and consume nonce
  S->>D: PUT segments / PUT content/templates (draft) / PUT journeys {status:"NotStarted"}
  S->>L: resource.upserted ×3
  S-->>H: ids (visible in dashboard)

  H->>S: request_approval(planId, "go_live")
  A-->>Op: elicitation form
  Op-->>A: accept
  H->>S: enable_journey(planId, token2)
  S->>D: POST users/count (re-count, drift ≤ 20%)
  S->>D: PUT content/templates (publish definition)
  S->>D: PATCH segments/status {Running}
  S->>D: PUT journeys {status:"Running"}
  S->>L: journey.enabled
  S-->>H: LIVE
```

**Paths not shown:** decline or cancel → plan `REJECTED`, nothing written. Plan edited after approval → new `planHash`, token rejected. Drift over 20% → `enable_journey` fails with `REAPPROVAL_REQUIRED`. `pause_journey` needs no token (it is the safe direction).

## 3. Approval in both MCP protocol eras

| Connection | Mechanism | SDK v2 API |
|---|---|---|
| 2026-07-28 (current spec) | Tool returns an `InputRequiredResult` carrying an `elicitation/create` request. The client answers and retries the call. | `inputRequired({ inputRequests: { approve: inputRequired.elicit({...}) } })`, read with `acceptedContent(ctx.mcpReq.inputResponses, 'approve', schema)` |
| 2025-11-25 / 2025-06-18 | Server pushes `elicitation/create` during the tool call | `await ctx.mcpReq.elicitInput({ mode: 'form', message, requestedSchema })` (throws on 2026-07-28) |
| No elicitation capability | Out-of-band: localhost approval page or CLI. The agent polls `request_approval`. | n/a |

The form schema stays flat and primitive, as the spec requires: `confirm: boolean`, `confirmAudience: number`, and `note?: string`. Following the spec, form mode is never used to collect secrets.

**Token format.** `apv_<base64url(payload)>.<base64url(hmac)>`
```ts
type ApprovalPayload = {
  planId: string; planHash: string; stage: 'create_drafts' | 'go_live';
  workspaceId: string; approvedAudience: number; approver: string;
  iat: number; exp: number;        // 15 min
  nonce: string;                   // stored; consumed once
};
```

## 4. Idempotency and retries

- **Deterministic IDs.** `id = uuidv5(planId + ':' + kind, NAMESPACE)` for the segment, template and journey. Dittofeed's `PUT` upserts by `id`, so retrying `apply_plan` updates the same resources and does not duplicate them. The shadow segment uses `createOnly: true` (a real `UpsertSegmentResource` field), so a retry gets a clean conflict instead of overwriting.
- **Tool-level idempotency.** `apply_plan` and `enable_journey` keep the result under `(planHash, stage)`. A second call with a consumed token returns the stored result if the plan matches, and an error otherwise.
- **Retries.** The Dittofeed client retries GETs and idempotent PUTs on 5xx or network errors (3 attempts, jittered backoff). It never auto-retries `POST broadcasts/start`. Instead it reads the broadcast status first.

## 5. Data model (SQLite)

```sql
CREATE TABLE plans (
  plan_id        TEXT PRIMARY KEY,
  version        INTEGER NOT NULL,
  plan_hash      TEXT NOT NULL,            -- sha256(canonical JSON)
  state          TEXT NOT NULL,            -- DRAFT|VALIDATED|BLOCKED|DRY_RUN_READY|AWAITING_APPROVAL_1|APPLIED_AS_DRAFT|AWAITING_APPROVAL_2|LIVE|PAUSED|REJECTED|SUPERSEDED
  body_json      TEXT NOT NULL,            -- segment, template, journey drafts
  guardrails_json TEXT,
  dry_run_json   TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

CREATE TABLE approvals (
  nonce          TEXT PRIMARY KEY,
  plan_id        TEXT NOT NULL,
  plan_hash      TEXT NOT NULL,
  stage          TEXT NOT NULL,
  approver       TEXT NOT NULL,
  approved_audience INTEGER NOT NULL,
  channel        TEXT NOT NULL,            -- elicitation_form|elicitation_mrtr|fallback_web|fallback_cli
  issued_at      TEXT NOT NULL,
  expires_at     TEXT NOT NULL,
  consumed_at    TEXT
);
```

## 6. Audit log

Append-only, one row per event. Each row stores the hash of the row before it, so editing or deleting history breaks the chain (`npm run audit:verify`).

```sql
CREATE TABLE audit_events (
  seq              INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id         TEXT NOT NULL UNIQUE,     -- ULID
  ts               TEXT NOT NULL,            -- ISO-8601 UTC
  session_id       TEXT NOT NULL,            -- MCP session / process run
  actor_type       TEXT NOT NULL,            -- agent|human|system
  actor_id         TEXT,                     -- operator id / approver / "model"
  model            TEXT,                     -- when known (eval runner)
  event_type       TEXT NOT NULL,            -- tool.called|tool.result|guardrail.decision|approval.requested|approval.granted|approval.declined|token.rejected|dittofeed.request|resource.upserted|journey.enabled|journey.paused|injection.suspected
  tool_name        TEXT,
  tool_class       TEXT,                     -- read|plan|dryrun|approval|write|enable|safety
  plan_id          TEXT,
  plan_hash        TEXT,
  approval_nonce   TEXT,
  input_redacted   TEXT,                     -- JSON, secrets & PII removed
  input_sha256     TEXT,                     -- hash of full input
  output_summary   TEXT,                     -- JSON, small
  df_method        TEXT,                     -- GET|PUT|PATCH|POST|DELETE
  df_path          TEXT,                     -- /api/admin/journeys
  df_status        INTEGER,
  resource_type    TEXT,                     -- segment|template|journey|broadcast
  resource_id      TEXT,
  outcome          TEXT NOT NULL,            -- ok|blocked|error|declined
  reason           TEXT,                     -- guardrail id / error code
  latency_ms       INTEGER,
  idempotency_key  TEXT,                     -- planHash:stage
  prev_hash        TEXT NOT NULL,
  row_hash         TEXT NOT NULL             -- sha256(prev_hash || canonical(row without row_hash))
);
CREATE INDEX audit_plan ON audit_events(plan_id, seq);
```

The audit log never stores the admin API key, the token HMAC or raw contact details. The full user ID is hashed with a per-install salt.

## 7. Prompt-injection handling

1. **Data, not instructions.** Any string that comes from user or event data, or from existing template content, comes back as `{"untrusted": "<value>"}` inside a section labelled as data. It is capped at 200 characters and stripped of control characters and URLs.
2. **Few fields.** Samples include only allowlisted property names. Free-text fields (notes, feedback comments) are never returned.
3. **Binding.** Even if the model is steered, it can only change the *plan*. The human sees the plan summary from the server, not the model's wording, and the token is tied to that hash.
4. **Detection.** A simple heuristic (imperative phrases like "ignore previous", "send to all", tool names inside data) logs `injection.suspected` and adds a warning to the approval form.

## 8. Open questions (verify)

- Does `PUT /api/admin/journeys` with `status: "Running"` start a journey the same way the dashboard does? Is `draft` (UI graph) required for dashboard editing?
- Can a journey's `MessageNode` use a template that has only a `draft` and no published `definition`?
- What is the best signal that a new segment has finished computing on lite? (`computed-properties/periods`?)
- How does `LocalTime` delay resolve a user's timezone (user property name?) when `defaultTimezone` is set?
- Does a `Performed` node over `DFInternalMessageSent` work as a frequency-cap filter?
- Which hosts (Claude Desktop, Claude Code) support elicitation and the 2026-07-28 `input_required` flow today?
