#!/usr/bin/env node
// M0 stub: one read-only tool (list_segments) over stdio.
// Uses MCP TypeScript SDK v2 (@modelcontextprotocol/server). See docs/ARCHITECTURE.md.
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';

const BASE_URL = process.env.DITTOFEED_BASE_URL ?? 'http://localhost:3000';
const WORKSPACE_ID = process.env.DITTOFEED_WORKSPACE_ID ?? '';
const API_KEY = process.env.DITTOFEED_ADMIN_API_KEY ?? '';

// Shape of what Dittofeed returns from GET /api/admin/segments (GetSegmentsResponse).
// We only keep the fields we need; everything else is dropped (PII minimisation).
type DittofeedSegment = {
  id: string;
  name: string;
  status?: string;
  updatedAt: number;
  definition: { entryNode: { type: string } };
};

const server = new McpServer({ name: 'dittofeed-campaign-agent', version: '0.0.1' });

server.registerTool(
  'list_segments',
  {
    title: 'List segments',
    description:
      'List audience segments in the Dittofeed workspace (id, name, status, entry node type). Read-only.',
    inputSchema: z.object({
      nameContains: z.string().max(100).optional().describe('Case-insensitive filter on segment name'),
    }),
    outputSchema: z.object({
      segments: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          status: z.string().optional(),
          entryNodeType: z.string(),
          updatedAt: z.number(),
        }),
      ),
    }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ nameContains }) => {
    const url = new URL('/api/admin/segments', BASE_URL);
    url.searchParams.set('workspaceId', WORKSPACE_ID);

    const res = await fetch(url, { headers: { Authorization: `Bearer ${API_KEY}` } });
    if (!res.ok) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Dittofeed returned HTTP ${res.status}` }],
      };
    }

    const body = (await res.json()) as { segments: DittofeedSegment[] };
    const needle = nameContains?.toLowerCase();
    const segments = body.segments
      .filter((s) => !needle || s.name.toLowerCase().includes(needle))
      .map((s) => ({
        id: s.id,
        name: s.name,
        status: s.status,
        entryNodeType: s.definition.entryNode.type,
        updatedAt: s.updatedAt,
      }));

    return { structuredContent: { segments } };
  },
);

async function main() {
  if (!WORKSPACE_ID || !API_KEY) {
    // stderr only: stdout is the MCP channel on stdio.
    console.error('Set DITTOFEED_WORKSPACE_ID and DITTOFEED_ADMIN_API_KEY (see .env.example).');
  }
  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
