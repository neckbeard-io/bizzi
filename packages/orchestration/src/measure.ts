// How big the bizzi-agents tool definitions are, for `session.context` (what bizzi added to a session):
// the server is built in process and asked for its tool list over an in-memory transport.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { BizziNode } from '@bizzi/core';
import type { InjectionPart } from '@bizzi/protocol';
import { MCP_SERVER_NAME, createAgentsMcpServer } from './tools.ts';

/** About 4 characters per token, like the rest of bizzi's estimates. */
export function approxTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

let cached: Promise<InjectionPart> | undefined;

/** The bizzi-agents tool definitions as an `mcp-tools` part (the same for every session; measured once). */
export function agentsToolsPart(node: BizziNode, callerId: string): Promise<InjectionPart> {
  cached ??= (async () => {
    const server = createAgentsMcpServer(node, callerId);
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'bizzi-measure', version: '0' });
    await server.connect(serverSide);
    await client.connect(clientSide);
    try {
      const { tools } = await client.listTools();
      const items = tools.map((t) => ({
        label: t.name,
        tokens: approxTokens(JSON.stringify({ name: t.name, description: t.description, input_schema: t.inputSchema })),
      }));
      return {
        kind: 'mcp-tools' as const,
        label: `bizzi-agents tool definitions (${items.length})`,
        server: MCP_SERVER_NAME,
        tokens: items.reduce((n, i) => n + i.tokens, 0),
        items,
      };
    } finally {
      await client.close();
      await server.close();
    }
  })();
  cached.catch(() => (cached = undefined));
  return cached;
}
