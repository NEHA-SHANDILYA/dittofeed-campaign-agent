# dittofeed-campaign-agent

**An MCP server that lets an AI agent plan lifecycle campaigns on [Dittofeed](https://github.com/dittofeed/dittofeed), and lets a human approve before anything goes live.**

An operator types *"win back guests who haven't ordered in 30 days"*. The agent reads the workspace schema (events, traits, subscription groups, existing segments). It drafts a segment, a message template and a journey, then runs a dry run that shows audience size, masked sample users and a rendered preview. Nothing is enabled or sent until a person approves that exact plan. Every step is written to an audit log.

Dittofeed is an open-source (MIT) alternative to Braze/Customer.io. As of December 2026 its repo has no MCP server. This project adds one from outside the repo, using only Dittofeed's documented Admin API.

> **Status: design phase (M0).** The docs below are the spec. The code is a stub with one read-only tool (`list_segments`). Nothing here is production-ready yet.

## Why this exists

CRM teams at multi-outlet F&B brands run the same campaigns again and again: win-back, birthday, post-visit feedback, festive offers. Each one means clicking through segment builders and journey editors, and the costly mistakes are always the same: messaging people who unsubscribed, sending at 2 a.m., or hitting the whole customer base instead of one segment. An LLM can do the clicking. This project is about letting it do that **safely**: deterministic guardrails, draft-only writes and a human approval gate that the model can't get around.

## Features (planned)

- **MCP tools and resources over Dittofeed:** segments, user properties, event schema, subscription groups, message templates, journeys and broadcasts (v2).
- **Read tools and write tools are separate.** Write tools only create *drafts*: journeys in `NotStarted` status and templates saved as drafts. Enabling a journey or starting a broadcast needs a single-use **approval token** tied to the exact plan hash.
- **Human approval through MCP elicitation.** The client shows a confirm form. If the client doesn't support elicitation, the operator approves from a CLI or local web page instead.
- **Dry run before approval:** audience count, five masked sample users, a rendered template preview using a synthetic profile, and the guardrail results.
- **Guardrails written as code, not in the prompt:** quiet hours, frequency caps, required subscription group plus unsubscribe link, audience size limits, PII minimisation, prompt-injection defences.
- **Hash-chained audit log** of every tool call, Dittofeed API call, approval and refusal.
- **Eval suite:** scenario prompts are checked against expected segment JSON (structural match), plus tests that unsafe requests are refused.

## Planned quickstart

> Not runnable end-to-end yet. Steps 1–3 work today and run the `list_segments` stub.

1. **Run Dittofeed lite locally.** These steps follow the upstream [docker-compose guide](https://docs.dittofeed.com/deployment/self-hosted/docker-compose):

   ```bash
   git clone https://github.com/dittofeed/dittofeed.git && cd dittofeed
   touch .env   # override SECRET_KEY / PASSWORD; see upstream docs
   docker compose -f docker-compose.lite.yaml up -d
   # dashboard: http://localhost:3000  (single-tenant; default password "password")
   ```

2. **Create an Admin API key** under Dashboard > Settings > Admin API key, and copy your workspace ID.

3. **Build this server:**

   ```bash
   npm install && npm run build
   cp .env.example .env   # fill DITTOFEED_* values
   ```

4. **Connect it to Claude Code:**

   ```bash
   claude mcp add dittofeed \
     -e DITTOFEED_BASE_URL=http://localhost:3000 \
     -e DITTOFEED_WORKSPACE_ID=<uuid> \
     -e DITTOFEED_ADMIN_API_KEY=<key> \
     -- node /absolute/path/to/dittofeed-campaign-agent/dist/server.js
   ```

   **Or connect it to Claude Desktop** by adding this to `claude_desktop_config.json`:

   ```json
   {
     "mcpServers": {
       "dittofeed": {
         "command": "node",
         "args": ["/absolute/path/to/dittofeed-campaign-agent/dist/server.js"],
         "env": {
           "DITTOFEED_BASE_URL": "http://localhost:3000",
           "DITTOFEED_WORKSPACE_ID": "<uuid>",
           "DITTOFEED_ADMIN_API_KEY": "<key>"
         }
       }
     }
   }
   ```

5. Ask: *"List my segments."* Later, at M3: *"Win back guests who haven't ordered in 30 days."*

The default model for the headless eval runner is `claude-sonnet-5-5`. Inside Claude Desktop or Claude Code, the host's selected model is used.

## Tech

TypeScript (ESM, Node 20+), MCP TypeScript SDK v2 (`@modelcontextprotocol/server`), Zod v4, SQLite for plans and the audit log (planned), and the Anthropic TypeScript SDK for the eval runner (planned).

## Docs

- [docs/PRD.md](docs/PRD.md): problem, personas, requirements, tool catalog, approval flow, guardrails, eval plan, milestones, and a worked example
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): component and sequence diagrams, plan and approval data model, audit log schema
- [docs/TASKS.md](docs/TASKS.md): issue-sized checklist per milestone
- [docs/INTERVIEW_GUIDE.md](docs/INTERVIEW_GUIDE.md): pitch, walkthrough, likely questions, demo script
- [evals/scenarios.yaml](evals/scenarios.yaml): first five eval scenarios

## Disclaimer

This is an independent, clean-room portfolio project. It is not affiliated with Dittofeed or any employer, and it contains no proprietary code or data. All examples use synthetic data.

## License

[MIT](LICENSE) © 2026 Neha Shandilya
