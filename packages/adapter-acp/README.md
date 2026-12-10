# @bizzi/adapter-acp

Structured sessions for agents that speak the [Agent Client Protocol](https://agentclientprotocol.com) (ACP) over stdio, using the official TypeScript SDK (`@agentclientprotocol/sdk`). Today that is **agy** (`agy acp`, Antigravity CLI ≥ 1.5.15); any other ACP agent is a preset away.

```ts
import { createAdapters } from '@bizzi/adapter-acp';
const adapters = createAdapters(); // [agy over ACP]
```

`bizzi serve` loads it before `@bizzi/pty`, so agy's structured sessions and probe come from here and its terminal sessions (the TUI) from `@bizzi/pty`.

## How it works

One agent process per bizzi session. `initialize` (bizzi offers form elicitation; no `fs/*` or `terminal/*` methods), then `session/new`, or `session/resume` for `resumeRef` (`session/load` when the agent can't resume; the replay is dropped). The ACP session id is the `agentSessionRef`.

| bizzi | ACP |
|---|---|
| `send(turnId, input)` | `session/prompt` (text, images, files as `resource_link`); its answer ends the turn |
| `steer(input)` | another `session/prompt` mid-turn: the agent answers the earlier one and carries on; the newest prompt's answer ends the turn |
| `interrupt()` | `session/cancel`; open permission requests and forms answered `cancelled`; completed locally after 15 s |
| `set({ model, effort, permissionMode })` | `session/set_config_option` on the `model`, `thought_level` and `mode` options (`session/set_mode` when there's no mode option) |
| `respondApproval` | selects the `allow_once` / `allow_always` / `reject_once` option offered (closest one when the exact kind isn't) |
| `respondQuestion` | answers an `elicitation/create` form: `accept` with typed values, or `decline` |
| `stop()` | `session/close`, then the process (stdin EOF, SIGTERM, SIGKILL) |
| `listModels` | the `model` config option of a live session, else of a throwaway `session/new` |
| `listNativeSessions` | `session/list`, filtered by folder here (agy ignores the filter) |
| `readNativeHistory` | a short-lived `session/load`; the replayed updates become history items |

Updates: message and thought chunks → `message.*` / `reasoning.*` (a new segment after each tool call); `tool_call` / `tool_call_update` → `tool.*` (file tools titled by their workspace-relative path, locations as `input.paths`, shell tools with `input.command`, diffs → `file.changed` with a unified diff); `plan` → `plan.updated`; `available_commands_update` → `session.info.commands` (repeats dropped); `current_mode_update` / `config_option_update` → `session.info`; `session_info_update` → title; `usage_update` → `context.updated`; `PromptResponse.usage` → turn usage and `usage.updated`; `compaction_update` → `context.compacting` while in progress, failed or cancelled, `context.compacted` once completed; error and warning notices → `error`; the rest → `agent.raw`. Updates with no prompt in flight (background work waking the agent) open an agent turn (`turn.started.agent`) that ends after 3 s with nothing open.

A process that dies fails the session (`error` fatal, `session.status: failed`) and ends a running turn as `error` with the exit code and stderr tail.

## Presets

`AcpAgentPreset` holds the binary, the ACP arguments, capabilities, and what an agent needs beyond the protocol. agy's (`agyPreset()`):

- **Instructions:** agy ignores ACP's `systemPrompt` but reads `_meta.antigravity.systemPrompt.append` (which it advertises in `initialize`), so bizzi's rules and memory go there.
- **HTTP MCP:** agy takes HTTP servers in `mcpServers` without advertising `mcpCapabilities.http`, so bizzi-agents is passed too.
- **Steer:** on, per agy's changelog (1.5.0) and a live check.
- **Modes and efforts:** `default`, `accept-edits`, `auto`, `plan`; `low` … `xhigh`.

All of the above was checked live against agy 1.5.20 (2026-11-30).

## Tests

`npm test -w @bizzi/adapter-acp` runs offline against `test/fake-agent.ts`, a scripted agent built on the SDK's agent side. Live: `BIZZI_LIVE=1 npm test -w @bizzi/adapter-acp` (a tiny prompt against the real `agy acp`; `BIZZI_AGY_MODEL` picks the model). End to end through a node: `node scripts/smoke-live.ts agy gemini-4-neon`.
