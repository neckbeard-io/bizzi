// A scripted ACP agent for offline tests, built on the official SDK's agent side. Run as
// `node fake-agent.ts acp` (`--version` prints a version). What a prompt does depends on its text:
//   hello  two message chunks, a thought, usage            tool   a shell tool call with output
//   edit   a write with a diff                             ask    a permission request, then the tool
//   form   an elicitation form, answer echoed back          wait   runs until session/cancel
//   slow   streams until a newer prompt supersedes it       wake   ends, then the agent wakes on its own
//   die    the process exits                               sys    echoes the appended system prompt
//   mcp    echoes the MCP servers it was given
//   other  echoes the prompt text

import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk/unstable';

if (process.argv.includes('--version')) {
  console.log('9.9.9');
  process.exit(0);
}

const SESSIONS = new Map<string, { cwd: string; system?: string; mcp?: acp.McpServer[]; mode: string; model: string; effort: string; history: acp.SessionUpdate[] }>();
const cancels = new Map<string, () => void>();
let next = 1;
/** Bumped by every prompt; a prompt that is no longer the newest stops (steering). */
let promptGen = 0;

function configOptions(s: { mode: string; model: string; effort: string }): acp.SessionConfigOption[] {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: s.model,
      options: [
        { value: 'fast-1', name: 'Fast One' },
        { value: 'smart-2', name: 'Smart Two' },
        { value: 'plain-3', name: 'Plain Three' },
      ],
    },
    // Like agy: the levels are the current model's, and a model without any has no such option.
    ...(s.model === 'plain-3' ? [] : [{
      id: 'thought_level',
      name: 'Thinking Level',
      category: 'thought_level',
      type: 'select' as const,
      currentValue: s.effort,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
        ...(s.model === 'smart-2' ? [{ value: 'xhigh', name: 'XHigh' }] : []),
      ],
    }]),
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: s.mode,
      options: [
        { value: 'default', name: 'Default' },
        { value: 'accept-edits', name: 'Accept edits' },
        { value: 'plan', name: 'Plan' },
      ],
    },
  ];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const app = acp
  .agent({ name: 'fake' })
  .onRequest('initialize', () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: true, embeddedContext: true },
      sessionCapabilities: { resume: {}, close: {}, list: {} },
      _meta: { antigravity: { systemPrompt: { append: true } } },
    },
    agentInfo: { name: 'Fake ACP', version: '9.9.9' },
  }))
  .onRequest('session/new', ({ params }) => {
    const sessionId = `fake-${next++}`;
    const meta = params._meta as { antigravity?: { systemPrompt?: { append?: string } } } | undefined;
    const s = { cwd: params.cwd, mcp: params.mcpServers, mode: 'default', model: 'fast-1', effort: 'high', history: [] as acp.SessionUpdate[], ...(meta?.antigravity?.systemPrompt?.append ? { system: meta.antigravity.systemPrompt.append } : {}) };
    SESSIONS.set(sessionId, s);
    return { sessionId, configOptions: configOptions(s), modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] } };
  })
  .onRequest('session/resume', ({ params }) => {
    const s = SESSIONS.get(params.sessionId) ?? { cwd: params.cwd, mode: 'default', model: 'fast-1', effort: 'high', history: [] };
    if (params.sessionId === 'missing') throw new acp.RequestError(-32002, 'Resource not found');
    SESSIONS.set(params.sessionId, s);
    return { configOptions: configOptions(s) };
  })
  .onRequest('session/load', async ({ params, client }) => {
    if (params.sessionId === 'missing') throw new acp.RequestError(-32002, 'Resource not found');
    const replay: acp.SessionUpdate[] = [
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'fix the ' } },
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'bug' } },
      { sessionUpdate: 'tool_call', toolCallId: 'h1', title: 'npm test', kind: 'execute', status: 'completed' },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Fixed it.' } },
    ];
    for (const update of replay) await client.notify('session/update', { sessionId: params.sessionId, update });
    const s = { cwd: params.cwd, mode: 'default', model: 'fast-1', effort: 'high', history: [] };
    SESSIONS.set(params.sessionId, s);
    return { configOptions: configOptions(s) };
  })
  .onRequest('session/list', () => ({
    sessions: [
      { sessionId: 'old', cwd: '/work/a', title: 'Older one', updatedAt: '2026-01-01T00:00:00Z' },
      { sessionId: 'other', cwd: '/work/b', title: 'Elsewhere', updatedAt: '2026-03-01T00:00:00Z' },
      { sessionId: 'new', cwd: '/work/a', title: 'Newer   one', updatedAt: '2026-02-01T00:00:00Z' },
    ],
  }))
  .onRequest('session/close', () => ({}))
  .onRequest('session/set_config_option', ({ params }) => {
    const s = SESSIONS.get(params.sessionId)!;
    const v = String((params as { value: unknown }).value);
    if (params.configId === 'model') s.model = v;
    else if (params.configId === 'thought_level') s.effort = v;
    else if (params.configId === 'mode') s.mode = v;
    return { configOptions: configOptions(s) };
  })
  .onNotification('session/cancel', ({ params }) => {
    cancels.get(params.sessionId)?.();
  })
  .onRequest('session/prompt', async ({ params, client }) => {
    const sessionId = params.sessionId;
    const s = SESSIONS.get(sessionId)!;
    const gen = ++promptGen;
    const text = params.prompt.map((b) => (b.type === 'text' ? b.text : b.type === 'resource_link' ? `[${b.uri}]` : `[${b.type}]`)).join(' ');
    const say = (t: string) => client.notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } } });
    const update = (u: acp.SessionUpdate) => client.notify('session/update', { sessionId, update: u });
    const usage = { inputTokens: 100, outputTokens: 20, cachedReadTokens: 50, thoughtTokens: 5, totalTokens: 170 };
    const cmd = text.split(' ')[0];
    switch (cmd) {
      case 'hello':
        await update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking…' } });
        await say('Hi ');
        await say('there');
        await update({ sessionUpdate: 'usage_update', used: 1200, size: 100000 });
        await update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'plan', description: 'Plan it' }] });
        await update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'plan', description: 'Plan it' }] });
        await update({ sessionUpdate: 'session_info_update', title: 'A greeting' });
        await update({ sessionUpdate: 'plan', entries: [{ content: 'step one', priority: 'high', status: 'in_progress' }] });
        return { stopReason: 'end_turn', usage };
      case 'tool':
        await update({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'ls -la', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'ls -la' } });
        await update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'total 0' } }] });
        await say('listed');
        return { stopReason: 'end_turn' };
      case 'edit':
        await update({ sessionUpdate: 'tool_call', toolCallId: 'e1', title: 'File ../../x/a.txt', kind: 'edit', status: 'in_progress', locations: [{ path: `${s.cwd}/a.txt` }] });
        await update({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'e1',
          status: 'completed',
          content: [{ type: 'diff', path: `${s.cwd}/a.txt`, oldText: 'one\ntwo\nthree\n', newText: 'one\nTWO\nthree\n' }],
        });
        return { stopReason: 'end_turn' };
      case 'ask': {
        await update({ sessionUpdate: 'tool_call', toolCallId: 'p1', title: 'rm -rf build', kind: 'execute', status: 'pending', rawInput: { CommandLine: 'rm -rf build' } });
        const res = await client.request('session/request_permission', {
          sessionId,
          toolCall: { toolCallId: 'p1', title: 'rm -rf build', kind: 'execute' },
          options: [
            { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
            { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
            { optionId: 'no', name: 'Reject', kind: 'reject_once' },
          ],
        });
        const chosen = res.outcome.outcome === 'selected' ? res.outcome.optionId : 'cancelled';
        if (chosen === 'yes' || chosen === 'always') {
          await update({ sessionUpdate: 'tool_call_update', toolCallId: 'p1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'removed' } }] });
        } else {
          await update({ sessionUpdate: 'tool_call_update', toolCallId: 'p1', status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'User rejected the command' } }] });
        }
        await say(`outcome=${chosen}`);
        return { stopReason: chosen === 'cancelled' ? 'cancelled' : 'end_turn' };
      }
      case 'form': {
        const res = await client.request('elicitation/create', {
          sessionId,
          mode: 'form',
          message: 'Pick a color',
          requestedSchema: {
            type: 'object',
            properties: {
              color: { type: 'string', title: 'Color', description: 'Which color?', oneOf: [{ const: 'r', title: 'Red' }, { const: 'g', title: 'Green' }] },
              count: { type: 'integer', title: 'How many' },
              sure: { type: 'boolean', title: 'Sure?' },
            },
          },
        } as acp.CreateElicitationRequest);
        await say(`form=${JSON.stringify(res)}`);
        return { stopReason: 'end_turn' };
      }
      case 'wait':
        await say('waiting');
        await new Promise<void>((resolve) => cancels.set(sessionId, resolve));
        cancels.delete(sessionId);
        return { stopReason: 'cancelled' };
      case 'slow':
        for (let i = 0; i < 100 && gen === promptGen; i++) await sleep(20);
        if (gen !== promptGen) return { stopReason: 'end_turn' };
        await say('slow done');
        return { stopReason: 'end_turn' };
      case 'wake':
        await say('going quiet');
        setTimeout(() => {
          void (async () => {
            await update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'background task finished' } });
            await update({ sessionUpdate: 'tool_call', toolCallId: 'w1', title: 'echo done', kind: 'execute', status: 'completed' });
          })();
        }, 150);
        return { stopReason: 'end_turn' };
      case 'die':
        process.exit(3);
        break;
      case 'mcp':
        await say(`mcp=${JSON.stringify(s.mcp ?? [])}`);
        return { stopReason: 'end_turn' };
      case 'sys':
        await say(`system=${s.system ?? '(none)'}`);
        return { stopReason: 'end_turn' };
      default:
        await say(`echo: ${text} [mode=${s.mode} model=${s.model} effort=${s.effort}]`);
        return { stopReason: 'end_turn' };
    }
    return { stopReason: 'end_turn' };
  });

app.connect(acp.ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
