// How big the bizzi-memory tool definitions are, for `session.context` (what bizzi added to a session).
// The server is built in process and asked for its tool list over an in-memory transport, so the
// figures are the definitions an agent receives, not a hand-kept copy.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { InjectionPart } from '@bizzi/protocol';
import { approxTokens, MCP_SERVER_NAME } from './digest.ts';
import { createKnowledgeMcpServer } from './mcp-tools.ts';
import { contextHasLevel } from './scope.ts';
import type { KnowledgeStore } from './store.ts';
import type { KnowledgeContext } from './types.ts';
import { SESSION_SCOPE_LEVELS } from './types.ts';

/** Each tool's definition (name, description, input schema) in estimated tokens, in the server's order. */
export async function toolDefinitionTokens(server: McpServer): Promise<{ label: string; tokens: number }[]> {
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'bizzi-measure', version: '0' });
  await server.connect(serverSide);
  await client.connect(clientSide);
  try {
    const { tools } = await client.listTools();
    return tools.map((t) => ({
      label: t.name,
      tokens: approxTokens(JSON.stringify({ name: t.name, description: t.description, input_schema: t.inputSchema })),
    }));
  } finally {
    await client.close();
    await server.close();
  }
}

// The definitions only vary with the agent and the scopes a session can write to.
const cache = new Map<string, Promise<InjectionPart>>();

/** The bizzi-memory tool definitions a session gets, as an `mcp-tools` part. Cached per agent and scope set. */
export function knowledgeToolsPart(store: KnowledgeStore, ctx: KnowledgeContext): Promise<InjectionPart> {
  const key = `${ctx.agent}|${SESSION_SCOPE_LEVELS.filter((l) => contextHasLevel(l, ctx)).join(',')}`;
  let p = cache.get(key);
  if (!p) {
    p = toolDefinitionTokens(createKnowledgeMcpServer(store, ctx)).then((items) => ({
      kind: 'mcp-tools' as const,
      label: `bizzi-memory tool definitions (${items.length})`,
      server: MCP_SERVER_NAME,
      tokens: items.reduce((n, i) => n + i.tokens, 0),
      items,
    }));
    p.catch(() => cache.delete(key));
    cache.set(key, p);
  }
  return p;
}
