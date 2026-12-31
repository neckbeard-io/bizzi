# bizzi — product & system spec (draft 3)

Status: ideation. Companion docs: [topology.md](topology.md) (installs, roles, machines, where work runs, offline), [knowledge.md](knowledge.md) (rules & memory across agents), [tech-choices.md](tech-choices.md) (stack; the core language/shell decision is open).

## 0. Decisions so far

| # | Topic | Decision |
|---|---|---|
| 1 | Users | **Single user.** "Team" meant releasing bizzi as an open project others self-host for themselves, not one org sharing an install. Multi-user (orgs, sharing, roles) is deprioritized: keep what's already built (`org_id`, Org/Member in the schema) and leave room for it, but don't spend effort on it now. |
| 2 | Exposure | The hub sits behind a reverse proxy (Caddy / SWAG) and is authenticated. Auth is pluggable; IdP choice deferred. M1 ships pairing-first device auth (a setup code, then Ed25519 device keys and short-lived tokens); passkeys come later through the IdP. |
| 3 | Hierarchy | **Machine first**: Machine > Workspace > Session. You choose where to work (this laptop, machine A, machine B) before anything else. Projects are an optional cross-machine link between workspaces. |
| 4 | Install model | **One install, roles by config.** The desktop app embeds the control layer, so local mode needs nothing else. Remote machines run the same core without the desktop UI (`bizzi serve`), either GUI-capable (inside a logged-in GUI session, e.g. a Mac for visual inspection) or headless. **On Linux, headless means a docker-compose stack** (`hub` + `node` services, [topology.md](topology.md) §2.2). The phone is client-only. |
| 5 | Mental model | Like Claude Code Remote Control: the machine running the agent dials out to a relay, clients talk to the relay. In bizzi the relay is your self-hosted hub, and it drives any ADE on any of your machines. |
| 6 | Continuity | **No takeover of running sessions.** A session lives and dies on the machine you started it on. Continuity comes from choosing a remote machine for work that should outlive the laptop lid. Laptop sessions pause while the laptop sleeps and resume when it wakes; clients replay what they missed. (An explicit "fork to another machine" may come later.) |
| 7 | ADE provisioning | bizzi can install, update and log in ADEs (Claude, Codex, OpenCode, agy) on any machine, from any client. |
| 8 | Workspaces | git repos and plain directories (research) both supported. Containers as a workspace kind are a candidate for later ([topology.md](topology.md) §7); VMs out of scope. |
| 9 | Knowledge | Scoped rules + memories (global, machine, project, workspace, session) shared across agents; acceptance policy is a user setting with balanced defaults; suggestions in a batched inbox ([knowledge.md](knowledge.md)). |
| 10 | Stack | **Decided:** TypeScript core on Node.js (Claude Agent SDK in-process, `codex app-server`, OpenCode SDK, `node-pty`, official MCP/ACP SDKs). React UI shipped in Electron (desktop), Capacitor (phones) and the browser, with performance guardrails. See tech-choices D0. |
| 11 | Agent-to-agent | Agents can start and drive other bizzi sessions through MCP tools. **The machine is the boundary for now**; cross-machine via the hub is a later phase. Depth, concurrency and budget limits; local inference can be marked **budgetless**. See §12. |

## 1. What bizzi is

A self-hosted agentic development environment (ADE) that **orchestrates existing coding agents** (Claude Code, Codex, OpenCode, Antigravity CLI `agy`) and can also talk to **plain model APIs** (Anthropic, OpenAI, Gemini, OpenRouter, any OpenAI-compatible endpoint such as a local vLLM/Bifrost gateway).

Pick a machine, pick a workspace on it, start a session with any agent, and drive it from wherever you are: the desktop app on that machine, the desktop app on another machine, a browser, or your phone.

Compared with Vicoa and Claude Remote Control:

- **Self-hosted relay** (the hub), not a vendor's.
- **Any ADE**, not just Claude, with each agent's richest native interface and a raw terminal as the universal fallback.
- **Machines are first-class:** a registry of your machines, what's installed and logged in on each, and their workspaces. bizzi can provision ADEs onto them.
- **One install** that is a full local ADE on its own and becomes a remotely reachable machine when connected to a hub.
- **Shared knowledge across agents:** rules and memory written once, visible to Claude, Codex, OpenCode and agy.
- **Hard frontend/backend split:** UIs are clients of a versioned protocol.

## 2. Goals / non-goals

Goals

1. Drive Claude Code, Codex, OpenCode and agy with as many native options as possible (model, effort, permission/plan mode, approvals, steer/interrupt, fork/resume, MCP, subagents, slash commands/skills, images).
2. One normalized session view across agents; capability-gated controls.
3. One install for desktop and servers (headful or headless); a client-only phone app; a browser client.
4. Fully usable locally with no hub and no network.
5. Reach any of your machines from any client through a self-hosted hub; never lose events across disconnects.
6. Provision ADEs (install, update, log in) on any machine remotely.
7. Shared rules and memory across agents and machines.
8. Releasable as a project: easy for someone else to self-host for their own use. (Team-ready data model kept from earlier work, but multi-user is deprioritized.)

Non-goals (for now)

- Our own coding-agent harness ("agentic with a raw API" = OpenCode pointed at that provider, §6.5).
- Live migration of running sessions between machines.
- VMs. Multi-tenant SaaS. A full code editor (browse, diff review and quick edits only; deep-link to a real editor).

## 3. Architecture

### 3.1 The Remote Control analogy

| Claude Code Remote Control | bizzi |
|---|---|
| Claude app / claude.ai (client) | bizzi client: phone app, browser, or the UI part of any bizzi install |
| Anthropic API: session registry + relay; the local CLI "registers with the Anthropic API and polls for work", messages are routed over a streaming connection; outbound HTTPS only | **hub**: machine/session registry + relay + event-log replica + push; machines dial out over WSS; no inbound ports on machines |
| `claude` process running on your machine | **node**: the agent-driving part of a bizzi install, running any ADE |
| session unreachable while the machine is off | same: sessions run where you started them |

### 3.2 One install, three roles

User-facing names (machine, device, and the machine kinds desktop / host / container) are in [topology.md](topology.md) §0; "node" below is the internal role.

Every bizzi install contains the same core; roles are switched on by configuration.

| Role | What it does | Where it's on |
|---|---|---|
| **client** | UI: renders sessions, sends your intent | desktop app, browser, phone app |
| **node** | drives ADEs, owns workspaces, PTYs, provisioning, the local replica, the memory MCP server | every desktop or server install |
| **hub** | registry, relay, auth, event-log replica, blobs, push, git mirrors (later) | exactly one install that's always reachable (typically the server, behind the proxy) |

Deployment shapes:

```
 laptop: desktop app                      server: headless or headful install
 ┌──────────────────────────────┐         ┌───────────────────────────────┐
 │ client UI                    │         │ hub ◀── reverse proxy ◀── phone│
 │   │ in-process / local socket│  WSS    │  ▲                            │
 │ node (local control layer)───┼────────▶│  │ local                       │
 │   claude codex opencode agy  │ dial-out│ node                          │
 └──────────────────────────────┘         │   claude codex opencode agy   │
                                          └───────────────────────────────┘
 machine B (Mac for GUI work): `bizzi serve` in the GUI session, dials the hub
 phone: client only, talks to the hub
```

- **Local mode:** the desktop app's UI talks to its own node in-process (or over a local socket). No hub, no network needed. This is the airplane case.
- **Connected mode:** the node also dials the hub. The hub relays clients to it, keeps an event-log replica so clients can catch up, and sends push notifications. The desktop app's UI also reaches other machines through the hub.
- **GUI-capable remote** (e.g. a Mac mini for Xcode, simulators, headed browsers, visual inspection): `bizzi serve` as a LaunchAgent in the logged-in GUI session; no desktop app needed. Agents can open and screenshot windows; screenshots land in the session timeline. Details: [topology.md](topology.md) §2.1.
- **Host install on Linux:** `install.sh --node` runs the node directly on the server as your user (systemd user service), for agents whose job is the machine itself.
- **Container on Linux:** a docker-compose stack. A `node` service (agents run inside it, ADE installs and logins on a persistent volume, workspaces bind-mounted from the host) and, on the server that hosts it, a `hub` service on the reverse proxy's network. Headed browsers via Xvfb inside the node image. See [topology.md](topology.md) §2.2.
- **Headless Mac** (e.g. a Mac mini without GUI work): `bizzi serve` as a launchd agent (Docker on macOS is a Linux VM, so it can't run macOS tooling).

Rules:

- **Nodes dial out.** No inbound ports on any machine except the hub's, behind the proxy.
- **Clients never talk to ADEs directly.** Client → (in-process | hub) → node → ADE.
- **Same protocol everywhere.** The in-process, local-socket and hub paths carry the same client protocol.
- **Sessions are owned by their node** and never move, so a session's event log has exactly one writer: no leases or fencing needed.
- **Event-sourced sessions:** sequence-numbered events; clients replay from a cursor after any disconnect.

## 4. Domain model

```
Org ─< Member(User, role: owner|admin|member|viewer)    # day 1: one org, one user
User ─< Device                     # controls only: phone, browser, a desktop app's window

Org ─< Machine                     # an install with the node role (pairs with the hub)
  facts: os, arch, install (desktop | host | container), headful, tags[gpu,docker,…], always_on, online, power
  roles: node (+ hub on one machine)
  ─< AgentInstall                  # what's on this machine (see §7)
       agent: claude | codex | opencode | agy
       version, install method (preferred?), update available, update policy: auto | notify | pinned
       support: ok | untested | unsupported (+ reason, remedy)
       auth: ok | missing | expired, account label
       defaults: model, effort, permission mode, extra flags
  ─< ApiProvider                   # model API credentials usable from this machine
       billing: metered | plan | budgetless   (§12.3)
       maxConcurrent?              # capacity limit, e.g. GPU slots on a local gateway
  ─< Workspace                     # a directory on this machine
       path, kind: git | dir   (container later)
       project?: Project           # optional cross-machine link
       ─< Session
            agent, mode: structured | terminal
            agent_session_ref (claude session id / codex thread id / opencode session id / pty id)
            forked_from?           # forks; also forks onto another machine (+ forked_from_machine, topology.md §6)
            agent_version          # version the agent process started on (§7 updates)
            spawned_by?            # parent session when an agent started it (§12.1); + spawned_by_machine when it runs elsewhere (§12.4)
            scope: child | detached  # child: stops with its parent
            status: starting|running|waiting_input|waiting_approval|idle|
                    paused (machine asleep/offline)|ended|failed
            ─< Turn ─< Event(seq, ts, type, data)
            ─< Approval   ─< Artifact (blob refs)

Org ─< Project                     # optional: links workspaces across machines
  identity: normalized git remote URL, or manual link for dir workspaces
  used for: project-scope knowledge, "same project on machine B", defaults
```

Per user and session, the hub keeps a `seen_through` cursor (last seq viewed on any device), so "done, not yet seen" agrees between phone and desktop.

Navigation follows the model: **machine → workspace → session**. The project link lets the UI show "acme on laptop / acme on server-a" and lets project-scope rules and memory apply in both.

### 4.1 Session lifecycle

**A session ends only when someone closes it.** Someone starts a session, and someone closes it: you (End session, removing its workspace), or the parent that started a helper (`session_stop`, or the parent being closed). Everything else resumes:

- **bizzi stops or restarts the agent process** (bizzi quits, updates or restarts; an agent update, [updates.md](updates.md)): the session stays open and resumes on its next message. If a turn was running, or the agent had left background work running between turns (which dies with the process), bizzi continues it on its own once it's back and tells the agent what was stopped ([updates.md](updates.md) §8).
- **The agent process exits or crashes on its own:** the open turn closes with an error, the timeline says so, and the next message starts the agent again, resuming the conversation (`resumeRef`). A clean exit leaves the session `idle`; a crash leaves it `failed` until then, so it stands out. A terminal session starts its process again on the next keystroke.
- **The agent can't resume** (no conversation yet, or an adapter without `resumeAfterNodeRestart` after a node restart): the session stays open, and the next message starts a new conversation in it.
- **The agent fails to start:** the session is `failed`, and the next message tries again.

`ended` is therefore final and always means closed, and only `ended` cascades to `child` helpers. A helper whose parent crashed keeps running, because the parent resumes. Adapters still report `session.status ended/failed` when their process goes away; the core turns that into the above and never ends the session for it. Sessions that older versions ended without anyone closing them reopen on the next node start.

Closing is not deleting: an ended session keeps its history, and `session.reopen` makes it `idle` again, so its next message starts the agent and resumes the conversation when the agent can (a terminal session starts again on its next keystroke). Helpers that ended with it stay ended. `session.delete` removes a session and its events for good.

**Resuming the agent's own conversations.** `sessions.native { workspaceId, agent? }` lists the conversations an agent recorded in a workspace's folder, newest first, including ones started outside bizzi: Claude Code transcripts (`<config>/projects/<dir>/<id>.jsonl`, read directly) and Codex threads (`thread/list` filtered by `cwd`). Each one has the agent's ref, its title, its first prompt and the bizzi session that already resumes it, if any. `session.create { resumeRef }` opens one. Before the agent starts, the core reads the conversation's earlier history (`readNativeHistory`: prompts, replies, one line per tool call, the last 500 entries) and appends it as one `history.imported` event. It is for display only: it adds no turns, status or usage. Container workspaces have none, because their agents keep their records inside the container. Agents use the same thing through `native_sessions_list` and `session_start { resume }`.

## 5. Protocols

Two protocols (client↔hub/node, node↔hub), one shared schema package, JSON envelopes over WebSocket (or in-process), versioned `bizzi/1`. Transport rationale: tech-choices D1.

### 5.1 Envelope

```jsonc
{ "id": "r_81", "method": "session.send", "params": { "sessionId": "s_01J…", "input": [{ "type": "text", "text": "fix the flaky test" }] } }
{ "id": "r_81", "result": { "turnId": "t_01J…" } }
{ "ch": "session:s_01J…", "seq": 1042, "ts": "2026-11-04T17:02:11.123Z",
  "type": "tool.started", "data": { "toolId": "tc_7", "kind": "shell", "title": "pnpm test" } }
```

- ULIDs generated where things are created (offline-safe).
- `seq` assigned by the owning node. `subscribe { ch, since }` → replay, then live.
- Large payloads go to blobs; per-subscriber delta coalescing on slow links.
- Requests to a session on an offline machine fail fast with `machine_offline` (the UI shows the cached timeline). Optional later: queue the message for delivery on reconnect.

### 5.2 Client operations (initial set)

| Area | Methods |
|---|---|
| Machines | `machines.list`, `machine.get`, `machine.pair`, `machine.rename`, `machine.set` (tags, description) |
| Provisioning | `agents.list { machineId }`, `agent.install`, `agent.update`, `agent.uninstall`, `agent.login` (opens a login PTY, §7), `agent.logout`, `agent.probe` |
| Workspaces | `workspaces.list { machineId }`, `workspace.create` (clone / new dir / adopt existing path), `workspace.linkProject`, `fs.list/read/write`, `git.status/diff/commit/push`, `worktree.*`; workspace picker: `fs.browse { machineId, path?, showHidden? }` (directories only), `fs.complete { machineId, prefix }` (shell-like directory completion, `~` expanded), `fs.suggest { machineId }` (home, source roots, recent parents, repos not yet added) |
| Sessions | `session.create { workspaceId, agent, mode, resumeRef? }`, `sessions.native`, `send`, `steer`, `interrupt`, `stop`, `fork`, `resume`, `set` (model/effort/mode) |
| Approvals | `approval.respond { approvalId, decision: allow\|allow_always\|deny, message?, editedInput? }` |
| Terminal | `term.open`, `input`, `resize`, `close` |
| Knowledge | `knowledge.list/search/add/update/forget`, `knowledge.suggestions` + `accept/reject`, `knowledge.policy.get/set`, `knowledge.sync` |
| Commands | `agent.commands`, `agent.runCommand` |
| Notifications | `push.register`, `push.prefs` |

### 5.3 Normalized events

`session.status` · `turn.started/completed` (usage, cost, stop reason) · `message.delta/completed` · `reasoning.delta/summary` · `tool.started/updated/completed` (`kind`: shell, read, edit, write, search, web, mcp, task, other) · `file.changed` (diff ref) · `plan.updated` · `approval.requested/resolved` · `question.asked` · `usage.updated` · `subagent.started/completed` · `knowledge.written` · `term.output` · `machine.status` · `install.progress` · `agent.raw` (untranslated native event, always kept and rendered generically, so new agent features show up before the adapter learns them)

### 5.4 Node ↔ hub

Same envelope. Node→hub: `hello` (facts, installs, last-acked seq per session), events from the outbox, `heartbeat` (power, load), knowledge replication, and the node's own requests (below). Hub→node: relayed client requests, knowledge replication, node-to-node requests from other machines, (later) `tools.bridge`.

The node writes events to its local SQLite first; the outbox drains to the hub when connected. A laptop that worked offline uploads its sessions on reconnect, so the phone can see them afterwards.

**Node → hub requests** are the primitive behind cross-machine helpers, forks and, later, tool bridging. The node link stays one socket. Besides answering the hub's `h:` requests, a node sends ordinary requests with `n:` ids and gets `{ id, result }` / `{ id, error }` back. The contract is in `packages/protocol/src/hub.ts`:

- **Negotiated, additive.** The hub lists `node.requests` in `node.welcome` `features`. A node linked to an older hub gets `unsupported` locally. A node without a link gets `machine_offline` ("not connected to a hub"). Neither case waits on a timeout.
- **Authenticated as the node.** The identity comes from the link (the `node.hello` token and machine id), never from the params.
- **Allowlisted.** The hub answers hub-index reads (`machines.list`, `workspaces.list`, `sessions.list`) as it would for a paired device. Node-to-node methods (`helper.*`, `fork.prepare`, `fork.receive`) need `machineId`. The hub forwards them to that machine and stamps `caller: { machineId }` on them, so the target can check ownership. Every other method is `unauthorized`, and devices can't call the node-to-node methods at all.
- **Fails fast.** A request to an offline target gets `machine_offline` with `{ machineId, lastSeenAt }` straight away. A request in flight fails with `machine_offline` when either link drops. Long calls carry their own timeouts: a `helper.wait` gets its wait plus a margin, and a fork gets up to 5 minutes.
- **In core.** Node code calls `node.hub` (`HubPort`). The hub link attaches its transport when the hub welcomes the node and detaches it on close, so core never sees WebSockets.

Built (2026-11-25): all of the above, used by §12.4 and by fork-to-machine ([topology.md](topology.md) §6). It is tested end to end with a real hub and two nodes (`apps/cli/test/cross-machine.test.ts`).

## 6. Agent adapters

Each adapter maps an agent's native interface to the session model and publishes a **capability manifest**. The UI reads capabilities, never agent names.

```ts
interface AgentCapabilities {
  modes: ("structured" | "terminal")[];
  streaming: "token" | "message" | "none";
  steer: boolean; steerReceipts?: boolean; interrupt: boolean;
  fork: boolean; resume: boolean; resumeAfterNodeRestart: boolean;
  approvals: "per-tool" | "per-command" | "mode-only" | "none";
  editableApprovals: boolean;
  permissionModes: string[];
  models: "dynamic" | string[]; setModelMidSession: boolean;
  effort: string[] | null;
  planMode: boolean; todos: boolean; subagents: boolean;
  slashCommands: boolean; skills: boolean; images: boolean;
  mcpInjection: "launch" | "config-file" | "none";
  instructionInjection: "system-append" | "config" | "file" | "none";
  usage: "tokens" | "tokens+cost" | "none";
}
```

| Agent | Structured interface | Notes |
|---|---|---|
| **Claude Code** | Claude Agent SDK (spawns the installed `claude`) or `claude -p --input-format stream-json --output-format stream-json` directly | streaming input, per-tool approvals with editable input, hooks, interrupt, set model/permission mode, resume/fork, MCP injection, subagents, todos, cost. Reads `AGENTS.md` when there's no `CLAUDE.md` (≥ 2.1.277). |
| **Codex** | `codex app-server` (stdio JSON-RPC; what the Codex IDE client uses) | thread/turn/item model, `turn/steer`, `turn/interrupt`, fork/resume, server→client approvals, token usage. Generate types per pinned version; buffer notifications that arrive before the `turn/start` response. |
| **OpenCode** | v2 `opencode serve` (HTTP + SSE); v1 only through terminal mode (tech-choices D12). Later: attach to OpenCode's shared background service. Or `opencode acp` | also the multi-provider harness for raw APIs (§6.5) |
| **agy** | `agy acp`: the Agent Client Protocol server Google ships in agy ≥ 1.5.0 for editors (Zed, JetBrains AI Chat), driven by `@bizzi/adapter-acp` with the official ACP SDK. Terminal mode runs the TUI. | Streaming, per-tool approvals, forms, steer (a second prompt mid-turn), cancel, resume/load, model + thinking level + mode via config options, MCP (stdio and HTTP), plan, slash commands, context usage. Needs agy ≥ 1.5.15 (§7). Details below. |

**agy over ACP (built 2026-11-30, `@bizzi/adapter-acp`).** One `agy acp` process per bizzi session, spoken to over stdio with `@agentclientprotocol/sdk` (its `unstable` entry point, for per-turn `usage`). Checked live against agy 1.5.20:

- **Start:** `initialize` (bizzi offers forms through `elicitation`; no file system or terminal methods), then `session/new`, or `session/resume` with `resumeRef` (`session/load` when an agent can't resume; its history replay is dropped). The ACP session id is the `agentSessionRef`.
- **Settings:** model, effort and permission mode are the session's config options (`model`, `thought_level`, `mode`), set with `session/set_config_option` at start and on `session.set`. agy's modes: `default` (asks per your agy permission settings), `accept-edits`, `auto` (asks only before irreversible commands), `plan`. Model ids are agy's (`gemini-4-neon`, `claude-opus-5-5`, …); `agents.models` lists them with the thinking levels.
- **Instructions:** agy ignores ACP's `systemPrompt` field but advertises and reads `_meta.antigravity.systemPrompt.append` on `session/new` / `session/resume`; bizzi's rules and memory digest go there.
- **MCP:** bizzi's servers go in `mcpServers`, stdio and HTTP. agy doesn't advertise `mcpCapabilities.http` but takes HTTP servers with headers (checked live), so bizzi-agents works.
- **Turns:** `session/prompt` per turn; its answer ends the turn (`end_turn`, `cancelled` → interrupted, `refusal`, `max_turn_requests` → max_turns). Steering sends another `session/prompt`: agy answers the earlier one at once and carries on with the new input, and the newest prompt's answer ends the bizzi turn. Interrupt sends `session/cancel` and answers open permission requests and forms as cancelled. Updates that arrive with no prompt in flight (a background task or subagent waking the agent, agy ≥ 1.5.10) open an agent turn (`turn.started.agent`) that ends after 3 s with nothing open.
- **Events:** message and thought chunks → `message.*` / `reasoning.*`; `tool_call` / `tool_call_update` → `tool.*` (file tools titled by their path, diffs → `file.changed` with a unified diff, shell tools carry `input.command`); `session/request_permission` → `approval.requested` (allow, always allow, deny mapped to the options offered); `elicitation/create` forms → `question.asked`; `plan` → `plan.updated`; `available_commands_update` → `session.info.commands`; `session_info_update` → title; `usage_update` → `context.updated`; `PromptResponse.usage` → turn usage (input excludes cache reads; thought tokens are part of output). Anything else → `agent.raw`.
- **Listing and history:** `sessions.native` uses `session/list`, which ignores its `cwd` filter and lists every conversation, so bizzi filters by folder (and runs the lister from an empty scratch folder, because conversations with no recorded folder report the process's own). History comes from a short-lived `session/load` replay.
- **Not mapped:** ACP's subagent and session-message updates, URL elicitations (declined), MCP server status (ACP doesn't report it), plan-window quota (still `agy -p /usage`, [usage.md](usage.md) §3.2).

### 6.5 Plain model APIs
1. **Chat/utility (no tools):** provider abstraction on the node or hub: quick questions, session titles, handoff briefs, memory extraction, review passes. Anthropic, OpenAI, Gemini, OpenRouter, OpenAI-compatible base URLs.
2. **Agentic:** OpenCode on the node, configured for that provider/model.

**Built (2026-11-25): item 1, `@bizzi/adapter-api`.**

- **Agent kind `api`** ("API chat"), loaded by `bizzi serve` like the other adapters. A structured session with no tools: token streaming (`message.delta`, and `reasoning.delta` for thinking / `reasoning_content`), interrupt (aborts the request; partial text is kept in the conversation), `turn.completed` usage per turn, `usage.updated` totals, `context.updated` (last request's prompt + output against the window; no breakdown beyond a "bizzi overhead" row for the injected rules), model and effort switchable mid-session (also across providers), images, and text files attached as text (≤ 256 KiB). Rules and memory arrive as the system prompt (`systemPromptAppend`); MCP servers are ignored (`mcpInjection: 'none'`). Capabilities match the §6.7 column, plus fork and resume: the conversation is kept in `<dataDir>/api-chat/<ref>.json` (0600), so sessions resume after a node restart and fork natively.
- **Providers:** two wire formats, Anthropic Messages (`/messages`, `x-api-key`, `anthropic-version`, `output_config.effort`, thinking blocks replayed unchanged to Anthropic-format providers) and OpenAI-compatible chat completions (`/chat/completions`, bearer, `stream_options.include_usage`, `reasoning_effort`). Presets: `anthropic`, `openai`, `gemini` and `openrouter` (the last two through their OpenAI-compatible endpoints). Others go in `<dataDir>/api-providers.json`, re-read when it changes:

  ```jsonc
  {
    "defaultModel": "h200/qwen3.8-27b",
    "utilityModel": "h200/qwen3.8-27b",
    "providers": {
      "h200": { "api": "openai", "baseUrl": "https://gpu-gateway.example/v1", "apiKeyEnv": "BIFROST_KEY",
                "billing": "budgetless", "maxConcurrent": 8,
                "body": { "chat_template_kwargs": { "enable_thinking": false } }, "models": ["qwen3.8-27b"] },
      "gemini": null                      // removes a preset
    }
  }
  ```

  Models are `provider/model` (the provider is everything before the first slash, so `openrouter/anthropic/claude-sonnet-5-5` works). Other fields: `auth` (`bearer` | `x-api-key`), `headers`, `contextWindow`, `maxOutputTokens`, `maxTokensParam`, `streamUsage`, `discover`, and per model `{ id, contextWindow, maxOutputTokens, price: { inputPerMTok, outputPerMTok, cacheReadPerMTok?, cacheWritePerMTok? }, body }`.
- **Keys:** a provider names an environment variable (`apiKeyEnv`), never the key. It's looked up in the secrets stored for agent `api` (`agent.setSecret`, which the core passes as the session env), then the node's environment. A missing key fails the session start with `agent_unavailable` naming the secret. Keys are sent in headers only and scrubbed from error text; logs carry provider, model and base URL.
- **Billing (§12.3):** each session emits `account.usage` for its provider (`billing` from the config, presets `metered`; account id = provider plus a 12-hex SHA-256 fingerprint of the key), which sets the session's billing class. `maxConcurrent` is a per-provider queue shared by all sessions and utility calls on the node. Cost (`tokens+cost`) only where the config gives a price; there is no built-in price table.
- **Context windows:** from the config, else discovered once per model from the provider (`GET /models/{id}` → `max_input_tokens` on Anthropic; `GET /models` → `max_model_len` (vLLM), `context_length` (OpenRouter) or `context_window`). Unknown windows report no context, per [usage.md](usage.md) §1.2. The Anthropic output cap defaults to the discovered `max_tokens` (capped at 32k), else 16k; OpenAI-compatible requests send no cap unless configured.
- **Reliability:** retries (2) on 408/409/425/429/5xx/529 and network errors before any output, honoring `retry-after`; 120 s to response headers; a stream with no data for 300 s fails the turn.
- **Utility completions:** `createUtilityCompleter({ dataDir, key })` → `complete({ system, prompt | messages, model?, maxTokens?, signal?, timeoutMs? })` → `{ text, model, billing, stopReason, usage }`, using `utilityModel` (then `defaultModel`). For titles, handoff briefs, memory extraction and review passes; session titles use it when `utilityModel` is set (below), the others aren't wired yet. `key` is typically the node's secrets for agent `api` (`@bizzi/services` `secretLookup`, `api:NAME`) with the environment as fallback.
- **Decisions:** fetch + a small SSE parser rather than vendor SDKs (two wire formats, one code path, no dependencies; the OpenCode adapter already parses SSE the same way). The adapter doesn't set `temperature` or thinking parameters (newer Claude models reject some of them); extra fields go in `body`. API chat helpers (`session_start agent: "api"`) are allowed under a read-only parent: no tools means nothing to escalate. `stop_reason` `max_tokens` ends the turn as `other` with an `error` event (`code: max_tokens`); `refusal` maps to `refusal`.
- **Relation to item 2:** OpenCode stays the agentic path for the same providers (it has tools and its own provider config). API chat is the cheap, toolless path; the same `api-providers.json` isn't read by OpenCode.
- **Session titles (2026-11-26):** a session nobody named takes a title from its first message when the turn starts: the gist of the first line with words in it (`titleFromText` in `packages/protocol/src/titles.ts`): markdown markers stripped, whitespace collapsed, request preambles dropped ("I'd like", "can you", "please", "let's", …), only the first sentence kept, cut before an aside ("instead of", "because", "so that", "; ", " — ", "(", a comma after three words), at most 8 words and 50 characters, cut at a word boundary ("Attached spec.md" for a file-only message; image-only messages wait for the next one). The first message (up to 4000 characters) is then sent to a title model, and its 3–7 word answer replaces the first-line title. The title model is `BIZZI_AUTO_TITLE_MODEL` (`provider/model`, `off` disables titles from a model), else `utilityModel` in `api-providers.json` (never the `defaultModel` fallback), else Claude Code's `haiku` through the user's own Claude login (`claudeComplete` in `packages/adapter-claude/src/complete.ts`: one turn in the home directory, no tools, setting sources, MCP servers or saved transcript; `BIZZI_AUTO_TITLE_CLAUDE=0` skips it). It gets the secrets stored for agent `claude` and the login part of the user's Claude settings (`<CLAUDE_CONFIG_DIR or ~/.claude>/settings.json`: `env`, `apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport`, `forceLoginMethod`, passed as flag settings, `env` also over the process's), so a gateway login such as LiteLLM works; hooks, plugins, permissions and the default model are left out. So titles are summarized with nothing set up wherever Claude Code is logged in; that spends a little of that login's usage. When Claude Code fails (not installed, not logged in, over its limit) it rests for 10 minutes and sessions keep the first-line title; a new kind of failure is logged as a warning (`component: titles`), the same one again at info. At most two title requests run at once. The one-pane composer leaves naming to this too; helper sessions started without a `title` get the same short title from their prompt when they're created, and the title model then summarizes the prompt (the parent's later messages don't re-title it). Precedence: a title given at `session.create` or set with `session.set` (including clearing it) always wins; a title the agent reports (Codex thread names, OpenCode's generated titles) replaces an automatic one, and a model answer that arrives after either is dropped. OpenCode's placeholder ("New session - <date>") doesn't count as a title. Terminal sessions typed into directly stay untitled. Messages bizzi sends itself never title a session: the continue-after-restart turn carries `turn.started.auto` (and anything starting with `[bizzi]` is skipped, for history from older nodes). After `/clear` (`context.cleared`) the next message titles the session again, as if it were the first. **Drift:** an automatic title is revisited after the 3rd, 8th, 20th and 50th message since it was made: the model gets the first message (kept as the session's intent, 2000 characters) and the latest three, and names what the conversation is about now. When no title model answers, the first-message title stays. **Repair at load:** sessions titled from bizzi's own message by older nodes, and sessions never titled, take the title from the first user message in their history (no `updatedAt` bump). (`packages/core/src/titles.ts`, `apps/cli/src/titles.ts`).
- **Left:** a provider/model picker that lists providers by name in the new-session dialog (the UI shows `models: dynamic` as free text unless every provider lists its models); wiring utility completions into briefs and harvest; deleting transcripts when a session is deleted (the adapter isn't told); a notional rate for budgetless providers; Anthropic prompt caching (`cache_control`) for long chats.

### 6.6 Terminal mode
Any agent or shell in a PTY under a small detached per-session supervisor (survives node restarts/upgrades); xterm.js in the UI; scrollback chunked to blobs. Also the vehicle for interactive logins (§7).

### 6.7 Expected capability matrix (verify in spikes)

| | Claude | Codex | OpenCode | agy (ACP) | API chat |
|---|---|---|---|---|---|
| token streaming | ✓ | ✓ | ✓ | ✓ | ✓ |
| steer mid-turn | ✓ | ✓ | ? | ✓ (new prompt) | – |
| interrupt | ✓ | ✓ | ✓ | ✓ `session/cancel` | ✓ |
| per-tool approvals | ✓ editable | ✓ cmd + file | ✓ | ✓ | – |
| fork / resume | ✓ / ✓ | ✓ / ✓ | ? / ✓ | – / ✓ | n/a |
| model / effort | ✓ / ✓ | ✓ / ✓ | ✓ / ? | ✓ / ✓ | ✓ |
| plan mode | ✓ | ? | ✓ | ✓ `plan` mode | – |
| MCP injection | launch | config override | config | launch (stdio + HTTP) | – |
| AGENTS.md / `.agents/skills` | ✓ / via `.claude/skills` | ✓ / ✓ | ✓ / ✓ | ✓ / ✓ | injected |

agy in terminal mode (its TUI) takes `--conversation`, `--model`, `--effort` and `--mode` at launch (checked against `agy --help` 1.5.20); everything else happens in the TUI.

### 6.8 MCP servers: shown and reconnected, not yet configured

**Built (display).** Structured sessions report the MCP servers their agent has loaded in `session.info.mcpServers` (`McpServerState[]`, REPLACE semantics: the full list each time). Each entry has a name, a status (`connected`, `pending`, `needs-auth`, `failed`, `disabled`), where the agent's config defines it (`source`), `bizzi: true` for the servers bizzi injects (bizzi-memory, bizzi-agents), the tool names when connected, and the error. The session header shows an `MCP n` chip that leads with the worst state (✗ failed, ⚠ needs login, ◐ starting); clicking it lists every server with its tools. Typing `/mcp` in the message box opens the same list (a bizzi command wherever the session has a list; elsewhere `/mcp` goes to the agent as before).

**Built (reconnect, enable, disable).** `session.mcp { sessionId, server, action }` acts on one server of the running agent: `reconnect` drops the connection and connects again (a failed server, a stale one, or one you just logged in to outside bizzi), `enable` / `disable` switch it on or off the way the agent's own `/mcp` does. Capability `mcpControl` lists the actions an agent supports; the list shows a button for each (Reconnect stands out on failed and needs-login servers, and a "Reconnect n" button retries every broken one at once). It resolves once the agent has done it and the adapter re-reads the list, so the new state (or the error) shows right away; an error also reaches the caller. It never starts the agent: when the agent isn't running it fails with `agent_unavailable`, since a fresh start connects every server anyway.

- **Claude:** the SDK's `reconnectMcpServer(name)` and `toggleMcpServer(name, enabled)`, then `mcpServerStatus()` with fresh polling while the server is starting. Like Claude Code's own `/mcp`, a toggle is saved in Claude's settings (`disabledMcpServers`), so it carries over to later sessions in that project.
- **Codex, OpenCode, agy:** not wired (Codex's app server only reloads its whole MCP config, `config/mcpServer/reload`). No `mcpControl`, so the list stays read-only for them.

- **Claude:** `mcpServerStatus()` once the session starts, again whenever a turn's `init` message shows different states, and every 3 s (up to a minute) while a server is still starting.
- **Codex:** `mcpServerStatus/list` at start, updated by `mcpServer/startupStatus/updated` notifications, and listed again (debounced) when a server comes up so its tools show.
- **Not yet:** OpenCode (its server has an MCP status endpoint; not wired), agy (ACP doesn't report MCP status) and terminal sessions (nothing to read), API chat (no MCP). These never send the field, so no chip shows.
- The list is what the agent last reported. After the agent process exits it stays as it was until the session resumes and reports again.

**Not built: configuring MCP servers.** bizzi can't yet add, remove or log in to an MCP server, and it only enables or disables one through a running agent. Servers come from each agent's own config (`claude mcp`, `~/.claude.json`, `.mcp.json`; Codex `config.toml`; OpenCode `opencode.json`) plus what bizzi injects at launch (§6 `mcpInjection`, §12.5). Open design questions for when it's built:

1. **Where a server is defined.** Either bizzi keeps one list per scope (machine, project, workspace, like knowledge scopes) and injects it into every agent at launch, or bizzi writes each agent's own config files. Injection works the same across agents and leaves their files alone, but servers bizzi adds wouldn't exist outside bizzi. Writing config files is the opposite.
2. **Secrets.** Env vars and headers (API tokens) belong in bizzi's secret store, never in the wire protocol or the event log.
3. **OAuth logins** (`needs-auth`): Claude and Codex each run their own MCP OAuth flow (Codex: `mcpServer/oauthLogin`). A "Log in" button per server would start the agent's flow and show its URL like `login.prompt`. Claude's CLI has control requests for it (`mcp_authenticate`, `mcp_oauth_callback_url`) that the SDK doesn't document yet.
4. **Applying changes to a live session**: Claude can swap servers mid-session (`setMcpServers`); Codex and OpenCode need a restart or a runtime registration. The UI has to say which applies.
5. **Toggles without a running agent.** Disable in the list goes through the running Claude agent (which saves it); switching servers off for any agent, or before a session starts, needs bizzi-side config.

## 7. ADE provisioning

From any client: pick a machine → see each ADE's status → install / update / log in.

**Status probe** (on node start, then periodically): binary found? version? latest available? logged in (and as which account)? on PATH for non-interactive shells (launchd/systemd environments differ from your login shell)?

**PATH:** a node started from the Dock, Finder, a login item, launchd or systemd inherits only the system's minimal PATH; one started from a terminal inherits that shell's. So that agents and terminals see the same PATH either way, `bizzi serve` asks the user's login shell for its PATH at startup (`$SHELL -ilc`, 5 s timeout) and runs with its entries first, then any inherited ones it lacks, then the well-known per-user dirs (`~/.local/bin`, Homebrew, the npm global prefix, bizzi's tool dirs). It skips this in containers, whose image sets the PATH, and on Windows; `BIZZI_LOGIN_SHELL_PATH=0` turns it off. The PATH is read once, so after editing your shell's startup files, restart bizzi.

**Install recipes:** declarative, versioned in bizzi, per ADE × OS, preferring per-user installs with no sudo:

| ADE | macOS | Linux | Notes |
|---|---|---|---|
| Claude Code | **native installer** (`curl -fsSL https://claude.ai/install.sh \| bash`); Homebrew detected, migration offered | native installer | the native install self-updates; the Homebrew cask doesn't (Claude only tells you to `brew upgrade`) |
| Codex | Homebrew or `npm i -g @openai/codex` | npm, or a release binary | npm route needs Node; bizzi can install a managed Node if missing |
| OpenCode | v2 install script / Homebrew `anomalyco/tap/opencode-v2` | v2 install script | **v2 only**; v1 is detected and flagged unsupported (tech-choices D12) |
| agy | Homebrew `antigravity-cli` / install script | install script | |

Exact commands get verified per release in CI; recipes are data, so fixing one doesn't need a bizzi release.

**Ownership.** bizzi installs an ADE where none exists, using the recipe's preferred method (per-user, no sudo). An install that's already there is adopted as-is and never silently replaced.

**Supported versions.** Each recipe declares the versions bizzi supports (OpenCode `>=2.0.0`; agy `>=1.5.15`, for `agy acp`; the others, the adapter's tested range). The probe reports `support: ok | untested | unsupported`, with a reason and a remedy.

- `unsupported` raises an alert: a banner on the machine, an inbox item, and a warning on the machine header in the sidebar (§11.1).
- Structured sessions refuse to start on an unsupported install (`BizziError`); terminal mode is offered instead.
- Remedies are actions you confirm, never automatic, because they change your own install. OpenCode v1 → **Upgrade to v2** (`opencode upgrade --major`, or the v2 installer). An upgrade remedy runs its own steps (`agent.plan` / `agent.install` with the remedy's `id`), not the method's plain update, which keeps v1 on the latest 1.x. The job fails unless the installed version ends up supported.
- `untested` (newer than the adapter's tested range) is a quiet note, not an alert.

**Install method and migration.** A recipe's method order is its preference (Claude: native first). The probe identifies the method from the binary's real path (`pathHints`), seeing through wrapper shims (e.g. a terminal app's `claude` shim on PATH) to the binary they launch. When an install uses a non-preferred method that updates worse (Claude via Homebrew or npm), bizzi offers **Switch to the native installer**:
1. install with the preferred method;
2. check that its bin dir comes first on PATH for login and non-interactive shells;
3. re-probe, including login state (credentials live in the agent's config and keychain, not next to the binary; verify per agent);
4. remove the old install only once no session is using it.

**Updates, restarts and resume.** Update policy per agent and machine (`auto` / `notify` / `pinned`) and restart policy (`when-idle` / `ask` / `manual`). Updates bizzi didn't run (Claude's auto-updater, `/upgrade` inside OpenCode, your own `brew upgrade`) are detected and handled the same way. Stale processes, including long-lived servers such as OpenCode's background service, restart at a turn boundary and resume from `agent_session_ref`. The bizzi session, its event log and `seq` carry on unchanged, and the timeline shows "restarted on <version>". Per-agent paths, safe points, the restart sequence and what's still unverified: [updates.md](updates.md).

**Login flows** run in a PTY on the target machine, streamed to whatever client you're using:

- bizzi detects URLs and one-time codes in the output and shows them as **Open link** / **Copy code** buttons, so you can complete the OAuth on your phone or laptop browser even though the CLI runs on a headless box.
- Flows that need a `localhost` redirect on the remote machine need a forwarded port: the node exposes the callback port through the hub tunnel for the duration of the login.
- A turn that fails on the login (Claude `authentication_failed`, Codex `unauthorized`) shows **Sign in** under its error in the conversation. It opens the login flow for that session's machine and agent, then offers to send the failed message again (the agent process restarts first, so it drops the old login).
- Logins end on a date that using the agent doesn't move. When the agent reports it (`AgentProbe.authExpiresAt`; Claude Code 2.1.318+), the machine page shows it, and sessions of that agent say so in the last five days.
- Headless-friendly alternatives where they exist: long-lived tokens (e.g. Claude's `setup-token`), device-code login, API keys (stored in the node's keychain/secret store, never in the hub).
- agy: Google sign-in is interactive in its TUI (structured sessions reuse that login); `agy acp --login` signs in from a terminal without a browser; on headless boxes it needs a Gemini API key.

**Dependency packs (later):** git, gh, Node, Python, Playwright browsers, Xcode CLT, per machine, using the same recipe mechanism.

## 8. Where work runs (summary; details in [topology.md](topology.md))

- You choose the machine. Work that should keep going with the lid closed goes on an always-on machine; work that needs this laptop (local browser, local data, offline) goes on the laptop.
- Laptop sessions pause while it sleeps and resume on wake; nothing else picks them up. The phone shows them as "laptop asleep".
- Offline: the desktop app keeps working against its own node. On reconnect the outbox uploads events, and knowledge replicates.
- Missed events replay from the last `seq`; push notifications cover the gap (approvals, questions, turn done).

### 8.1 Keeping the machine awake

The node holds its own machine awake while its agents work, so a laptop doesn't fall asleep mid-turn and drop off the hub. It runs in the core (`packages/core/src/power.ts`), not the desktop shell, so headless `bizzi serve` does it too.

- **Setting, per machine, stored on the node** (`machine.set { keepAwake }`, shown on the machine page): *when*: `off`, `turns` (a session is running a turn or a terminal session is busy; the default), `turns_and_background` (also while a session has background work the agent watches, `background.updated`), or `always` (whenever the node runs, so other devices can always reach it; the linger doesn't apply); and *power*: only on a power adapter (the default) or also on battery.
- **Linger:** after the last work ends the hold stays for 90 s, since a follow-up from the phone often comes a minute later. Turning the setting off or narrowing it releases at once; so does switching to battery when it's adapter-only.
- **Power source:** read when the work changes (a reading up to 10 s old is reused) and polled every 60 s while it matters, so unplugging releases the hold and plugging back in takes it again.
- **Status:** `MachineInfo.keepAwake` (`active`, `since`, counts of the turns and background sessions that count, `lingerUntil`, `power`, `pausedOnBattery`), republished with `machine.updated`. The machine page and its sidebar header show it, and `bizzi status` prints it.
- **Only idle system sleep is held, never the display.** On macOS a closed lid on battery still sleeps the Mac (unless an external display is attached); overriding that needs root (`pmset disablesleep`), which bizzi doesn't do.
- **Backends are child processes tied to the core's pid,** with no native add-ons, so a crashed core never leaves the machine held. macOS: `caffeinate -i -w <pid>` (visible in `pmset -g assertions` as "caffeinate command-line tool") and `pmset -g ps`. **Linux and Windows are not done yet** ([landscape.md](landscape.md) §4.8); there `supported` is false and the setting shows as unavailable.

### 8.2 macOS permissions ahead of time

Agents on a Mac hit macOS privacy prompts (TCC) mid-run: Accessibility for UI automation, Screen Recording for screenshots, Automation for AppleScript, folder access, the local network. Settings › Permissions (every Mac) and each Mac's machine page list them with their state and a button to grant each one before a run. It lives in the core (`packages/core/src/permissions.ts`), so it works for a remote Mac through the hub too.

- **Who gets the grant:** macOS grants to the *responsible* process, the app that started the node: `bizzi.app` for the desktop app, the node binary itself under launchd. Every agent the node starts inherits it. The page names it (`MachinePermissions.grantee`, from `responsibility_get_pid_responsible_for_pid`).
- **Checking never prompts** (`machine.permissions`): one `osascript -l JavaScript` call for `AXIsProcessTrusted`, `CGPreflightScreenCaptureAccess` and `AEDeterminePermissionToAutomateTarget` (System Events, Finder; System Events is started in the background first), plus whether the system TCC database is readable (Full Disk Access). With Full Disk Access the TCC rows fill in App Management and the folders. Folders otherwise read as unknown until asked (macOS has no check that doesn't prompt); the local network can never be checked.
- **Asking** (`machine.permission.request { id, action }`): `ask` shows the macOS prompt (the prompting variants of the calls above, listing the folder, one mDNS query for the local network) and waits for the answer, up to 3 minutes; the hub relays it with a matching timeout. Accessibility and Screen Recording prompt only once per app, so asking also opens their System Settings pane when they're still off. Full Disk Access and App Management have no prompt: `ask` and `settings` open the pane and show the app in Finder to drag in.
- Prompts need a logged-in GUI session (`gui`); without one the page says so and asking fails `unsupported`. Linux and Windows report `supported: false`.

## 9. Knowledge & memory (summary; details in [knowledge.md](knowledge.md))

- **Rules** (always injected) and **memories** (ranked digest + search), one scope model: global > machine > project > workspace > session, optionally limited to certain agents.
- **One pipeline for every agent:** MCP tool calls, harvested native memory, transcript extraction and UI edits all go through a configurable acceptance policy; reads come from one resolver keyed on (agent, machine, project, workspace).
- **bizzi-memory MCP tools** (every agent session): `memory_search`, `memory_add`, `rule_add`, `knowledge_update`, `knowledge_forget` to search and write; `knowledge_list`, `rules_in_effect` and `knowledge_get` to see what applies to the session (with ids, history and its own pending suggestions); `knowledge_promote` to propose moving an item to a wider scope; `history_search` (full-text search over the project's past prompts and replies on this node, SQLite FTS5 in the event store) and `handoff_brief` (what a session was asked, did and left open) for earlier sessions, through the node's `history.*` methods. Writes go through the acceptance policy; approving suggestions stays with the user. Details in [knowledge.md](knowledge.md) §5.
- **Launch mode** injects into sessions bizzi starts; opt-in **ambient mode** serves the same knowledge to agent sessions bizzi didn't start.

## 10. Security & auth

- **Hub:** behind Caddy/SWAG, authenticates every request itself (the proxy is defense in depth). Pluggable auth: **pairing-first** for M1 (a one-time setup code from the hub's first start pairs the first device; later devices are approved from a paired one); OIDC / proxy-header providers later, with passkeys handled by the IdP.
- **Pairing:** machines and devices pair by QR / one-time code approved by a logged-in user and get a per-device keypair; access tokens are short-lived and minted by signing a challenge. Revocable per device. Machine/device endpoints bypass interactive forward-auth at the proxy (they can't follow an SSO redirect).
- **Local mode:** the in-process / local-socket path is limited to the OS user who owns the install (socket file permissions).
- **Workspace picker:** `fs.browse` / `fs.complete` / `fs.suggest` are not confined to a workspace: they run as the node's OS user and can list any directory that user can, which is the same trust a paired device already has through a terminal session. They return directory names, symlink-to-directory entries and a `.git` presence bit only; they never read file contents or write, and each call is bounded (entry caps, a time budget for suggestions). `fs.list` / `fs.read` stay confined to their workspace.
- **Private CAs:** `bizzi` adds the OS certificate store (macOS keychain, Windows store, `/etc/ssl/certs`) to Node's bundled roots at startup, so hubs and model gateways behind a company CA work like they do in browsers and curl. `BIZZI_SYSTEM_CA=0` turns it off. In the Linux compose stack, mount the CA and run `update-ca-certificates` in the image.
- **Credentials:** ADE logins and API keys stay on their machine (OS keychain / secret store). The hub never sees them.
- **Approvals** are attributed to the deciding device and audit-logged; remote-stricter policy is available (e.g. no `bypassPermissions` from the phone).
- **Agent ToS:** drive each vendor's official CLI under your own login on your own machine; re-check Anthropic and Google terms before a wider release. Remote Control itself needs a claude.ai subscription; bizzi doesn't use Remote Control, it drives the CLI locally.

## 11. Frontend

One UI codebase for every client: desktop app (macOS, Windows, Linux), phone (Android; iOS best-effort), browser client served by the hub. React, in Electron / Capacitor / the browser (tech-choices D0b).

Screens: the **machine → workspace tree** (the desktop sidebar; the Machines tab on the phone) → **machine page** (opened from its tile: online, headful/headless, power, its workspaces with "Add workspace", ADE status with install/update/login buttons and update/restart policies, API keys, widgets, machine settings such as agent-to-agent limits) → **workspace** (sessions, project links) → **sessions** (timeline, composer, inline approvals, plan/todos, diff review, terminal tab, raw-events tab) · **Now** (`#/now`, formerly the inbox; `#/inbox` still opens it): what needs you (approvals, questions, plan gates, restart offers, unsupported agents, waiting sessions, knowledge suggestions, all answerable in place), then what's working, then what finished recently (failed and unseen ones whatever their age, seen ones from the last 24 hours) · **knowledge browser** (by scope, provenance, policy) · **settings** (app-level only: appearance, hotkeys, knowledge, devices, connection).

Mobile-first touches: approve/deny from the notification, voice input, file-by-file diff review, share sheet into a session.

Theming: themes are semantic UI tokens, a terminal palette and layout tokens, per light/dark variant. The model comes from Chorus/Terax (Apache-2.0), with a base16 importer and contrast validation; state colors and approval/permission badges can't be camouflaged by a theme. See [theming.md](theming.md).

### 11.1 Sidebar: machines, workspaces, agent indicators

A file tree: machines first, workspaces (usually a repo) under each, and under each workspace its open sessions (ended ones leave the tree and are listed under **Ended (n)** on the workspace's page, newest first: open one to read it, its ↻ button or right-click › Reopen session lets it take messages again; a search box above them filters by name as you type and, from three characters, by what was said (`history.search` over the repo and its worktrees), showing the matching text under each card; opening one found that way opens its find bar on the matched words), then, under a small **Worktrees** heading, the worktrees that have sessions you started there, with guide lines and a chevron to fold each level. A worktree only helpers work in gets no node (its branch shows on the helpers' rows), unused worktrees get no line at all (the workspace's page lists them, and each one's page removes it), and the tree shows no ahead/behind line under a workspace (that is on its page too). Two references to steer between: Herdr rolls every agent in a space into one dot, which can't tell one agent from six; a cmux workspace card shows the last message, every status line, every directory and branch, and a PR link, which is too busy to scan. Target: a quiet workspace is one line; a row grows only when it has something worth reading.

```
▾ This computer              6 · 1 waiting
│ ▾ W website    main*
│ │ C ⚠ Fix the build script   ▬▬── 41%
│ │   (Approve) bun run build
│ │ C ◐ Review the header PR   ▬─── 18%
│ │   ▾ ⎇ feat/nav
│ │     C ● Nav spacing         ▬▬▬─ 77%
│ ▸ P plugins    main            ● ● ● ● +3
│     PR #27 open · CI ✓ · ↑2
▸ vps (offline)              2 (cached)
```

**Session rows (open workspace):** one per open session. Helpers sit directly under the session that started them, one indent per level (capped at three), wherever they run: a helper in another worktree carries a muted `⑂ branch` chip (with `*` when it has uncommitted changes) instead of being listed under that worktree. A helper only nests under a parent that is live and on the same machine; otherwise it is a top-level row of its own workspace. A `detached` session (§12.1) never nests: it was handed off, so it is a top-level row of its own workspace from the start. A parent with live helpers has a caret that folds them away (remembered per device; the open session unfolds its parents) and their count; an open nest ends with a muted "n helpers ended" line linking to the parent, since ended helpers aren't rows. Each row has the agent mark in its state, the name (a terminal icon for terminal sessions), and a context bar read like the session header's (fill = share of the usable window, amber from 80%, red near compaction; the number is the share of the whole window), from `SessionInfo.context`, which the node keeps from the latest `context.updated` so sessions nobody has open show it too. A second line says what a waiting session needs (one pill per kind, then the first item's text, §11.4), why a failed one failed, what runs in the background, or the answer of one that is done and not yet seen. It starts under the state symbol, not under the title, to leave more room for the text. Waiting and set-aside rows have **Set aside** / **Bring back** and, when allowed, **Clear** over their right end on hover and keyboard focus; on touch a ⋯ opens the session menu, which has them too. The row opens the session and is highlighted while it's open; right-click gives the session menu. Session rows don't count toward the auto width.

**By state (optional view):** a toggle above the tree (Workspaces / By state, also ⌘G and View › Toggle Sidebar by State; remembered per device) swaps the tree for one list of every live session on every machine under counted headers in urgency order: **Needs you** (waiting), **Failed**, **Working** (working and background), **Done** (not yet seen), **Set aside** (§11.4), **Idle**. Empty sections are hidden; each folds (remembered per device), Set aside starts folded, Idle does beyond five sessions, and a section holding the open session stays open. Rows are the tree's session rows with the workspace tile and name in front of the title (and the machine, with more than one). Helpers are rows of their own under their own state, showing `↳ parent title` instead of the workspace, so a helper waiting on you is under Needs you even when its parent is idle. Waiting sessions are longest-waiting first, the rest most recent first. Ended sessions and workspaces live in the tree view.

**Row 1 (always):** chevron, workspace icon, name, branch (`*` when dirty); when folded, the agent marks right-aligned. On hover (desktop) a **+** starts a session there with the default profile, like ⌘T. Folded state is stored per device; everything starts open.

- One mark per live session, at most four, then `+n`. Order: waiting, failed, working, background, done-unseen, set aside, idle.
- Mark = the agent-type glyph on a tile in the agent's identity color (Claude orange, Codex violet, OpenCode green, agy blue, shell silver, API chat pink; theme-resolved `--agent-<kind>`), then the state symbol in the state color. Rows of several marks put the state symbol as a badge on the tile's corner; a narrow sidebar shows only the state symbols. State is told by shape as well as color, for colorblind users: working is a spinning arc, background a slowly turning dotted ring, waiting a pulsing warning triangle, done a check, failed a cross, set aside a hollow dashed triangle, idle a hollow dot. A waiting session's row also names each kind of thing it needs in a solid pill (§11.4).
- States: **⚠ waiting** (approval, question, login, or a reply that asks you something in plain text (`SessionInfo.asks`, a heuristic, `replyQuestions` in `@bizzi/protocol`: a question that ends the reply (one of the last two sentences of its final paragraph), or one put to you anywhere in it: it says "you", asks whether "I"/"we" should do something, sits under a "Questions"-like heading or in a list introduced by a line ending in ":"; never headings, code, tables, quotes or a question the next sentence answers; it stays until your next message, **Set aside** or **Clear** (§11.4), not just until you look, and the hub pushes it like a question; in the session they show as reply cards, §11.4); amber, pulses) · **✗ failed** · **◐ working** (spins) · **∿ background** (the turn is over but the agent left work running, such as a shell command it waits on or a subagent; working color, a dotted ring that turns slowly; the session row's second line names the work; when that work finishes and the agent picks things up on its own, that's a turn again (`turn.started.agent`, shown as "continued on its own") and the session is working) · **✓ done, not yet seen** (clears when the session is opened) · **△ set aside** (it waits on you, but you put it off: muted, dashed, no pulse, in no count or badge) · **○ idle** (gray, hollow).
- Helper sessions (§12.1) count inside their parent's mark as a small number, not as marks of their own.

**Row 2 (folded workspaces, only when something needs you):** the single most urgent item in the workspace, one line, ellipsised: waiting (its pills and the first item's text) > failed > done-unseen (its answer, else the first line of the final message). Clicking it opens that session directly.

**Row 3 (only when not default):** repo state: PR and CI status, ahead/behind. Hidden when there's no PR and the branch is in sync. PR/CI needs a forge integration on the node (`gh` first); without one the row shows ahead/behind only.

**Machine header (tile):** name, online state, totals ("6 · 1 waiting"), so a collapsed machine still shows what needs you. Offline machines are dimmed and show cached counts; an unsupported agent shows a warning mark; "updates pending" sits under the header. Clicking the tile opens the machine's page and highlights the tile while it's open; the chevron is a separate target that collapses/expands. On hover (desktop) a **+** (add a workspace on that machine) and a gear (the machine page) overlay the totals.

**Desktop sidebar = the tree** (Herdr-style; no separate Machines/Workspaces pages, `#/machines` and `#/workspaces` open the selected machine's page). Header: logo and connection status, then icon buttons for Ask, Now (a badge counting everything that waits on you, on every machine), Knowledge (suggestion badge) and Settings. On a touch screen (a tablet), the selected machine or workspace row shows its quick actions (+) and a ⋯ for its menu, since there is no hover. Footer: light/dark toggle and disconnect.

**Hotkeys** (Settings › Hotkeys, each switchable per device): **⌘N / Ctrl+N** opens Add workspace for the machine you're on (the open page's machine, else the selected one); **⌘T / Ctrl+T** starts a session in the open workspace (the workspace page, or a session's) with the default agent's ★ profile and opens it; **⌘W / Ctrl+W** ends the open session (`session.stop`; it asks only while a turn is running) and opens the next live session in its workspace, else the workspace page; a toast at the right end of the bottom bar offers Undo (`session.reopen`). **⇧⌘T / Ctrl+Shift+T** reopens the session you last ended with ⌘W, like a browser's closed tabs: each press goes one further back through this device's list (it survives a reload, holds the last 20, and skips sessions since reopened or deleted), reopens it and opens it in the focused pane. **⌘J / Ctrl+J** opens the open workspace's hive, starting one when there is none (§12.6). **⌘E / Ctrl+E** (File › Rename Session…) opens the open session's rename dialog, the same as Rename… in its menu; off a session page the key goes to the page. On other pages of the desktop app it closes the window, which otherwise closes with ⇧⌘W / Ctrl+Shift+W. Deleting a session for good is the session page's red trash button or Delete… in its menu. The desktop File menu lists all three without registering them, so the keys reach the UI; clicking the item sends the same command (`bizzi:command`). In a terminal session on Windows and Linux, Ctrl+N, Ctrl+T, Ctrl+W, Ctrl+Shift+T, Ctrl+E (end of line) and Ctrl+J (a newline to the shell) go to the shell. Browsers may keep these keys for new window, new tab, close tab, reopen tab and downloads.

**Panes (desktop):** the main area can show several pages side by side, for keeping a few sessions in view on a large monitor. It is a row of columns, each a stack of panes (at most 4 columns and 3 panes per column), and every pane is a full view of one page: a session, a workspace, a machine, the Inbox, Knowledge, Settings and so on. There is no tab strip; the sidebar stays the navigation.
- **Opening:** a click (a sidebar row, a link, ⌘K, a menu) shows the page in the **focused pane**. **⌘-click / Ctrl-click** or a middle click opens it in a new pane to the right of the focused one, **⇧⌘-click / Ctrl+Shift-click** below it; right-click menus on sessions, workspaces and machines offer **Open in new pane**. With no room left that way the new pane goes the other way, and with none at all the page shows in the focused pane. A page is open in at most one pane: opening it again focuses the pane that has it (a session counts as one page whatever side tab it shows).
- **Focus:** clicking or tabbing into a pane focuses it; with more than one pane the focused one has an accent outline. Hotkeys, menu commands (⌘T, ⌘W, ⌘F, …) and Esc-to-stop act on the focused pane only. **⌥⌘← → ↑ ↓ / Ctrl+Alt+arrows** (Go › Pane on the Left/Right/Above/Below) move focus to the neighbouring pane. The URL hash is always the focused pane's page, so back/forward, deep links and the saved route work as before; focusing a pane replaces the hash without a history entry.
- **Closing a pane is not ending a session.** With several panes open, each page header ends with a × (set apart from the page's own buttons), and **⌥⌘W / Ctrl+Alt+W** (File › Close Pane) closes the focused pane. Whatever the pane showed keeps running and stays in the sidebar. The last pane can't be closed. **⌘W** still ends the focused pane's session and shows the next live one in its workspace in that pane; when that page (or the workspace page) is already open in another pane, the ended session's pane closes and that pane takes focus. Ending or deleting a session from a menu does the same for whichever pane shows it.
- **Sizes:** drag the border between two columns or two panes to resize (each keeps at least 15%); double-click it to even out the columns (or that column's panes). A pane lays its page out by its own width: a session's side panel shows when the pane is at least 840 px wide, not the window. When the main area is too narrow for every column (under 360 px each) only the focused pane's column is shown, and a column too short for its panes (under 220 px each) shows only its focused (else first) pane; the layout comes back when the window grows.
- **Kept** per device and connection (`bizzi.panes.<connection>` in localStorage, like the saved route), and restored on launch with focus where it was. A demo keeps none. Phones and narrow windows (under 768 px) show only the focused pane, as before.
- On macOS the top row of panes is part of the title bar (their headers drag the window); headers of panes lower down don't. A pane opened beside the focused one doesn't take keyboard focus (its composer or terminal waits until you click in).
- Code: pure layout in `packages/ui/src/lib/panes.ts`, the store and hash sync in `app/panes.ts`, rendering and dividers in `views/Panes.tsx`.

**Search** has two hotkeys, switchable like the others. **⌘F / Ctrl+F** (Edit › Find in Session) opens a find bar above the open session's conversation: case-insensitive text over prompts, replies, thoughts, tool calls (name, input, output), approvals, questions and file diffs, with "n of m", Enter / ⇧Enter for next and previous, Esc to close. The timeline is virtualized, so matches come from the items, not the page: a jump scrolls the row in, a collapsed part holding the current match (tool card, thought, long prompt, diff) opens while it's current, and the rows in view paint every match and the current one with the CSS Custom Highlight API. A new query starts at the match nearest the view. In a terminal session it searches the scrollback (`@xterm/addon-search`). Off a session page ⌘F is left to the browser. **⌘K / Ctrl+K** (Go › Go to…, also the search button in the sidebar header and on the phone's Machines page) opens Go to…: sessions (live and ended), workspaces and machines by name on every machine, grouped and ranked (title start, word start, substring, then agent, model, workspace, branch or machine), live sessions and recent workspaces before you type; from three characters also **Mentioned in conversations**, `history.search` on every online machine, whose result opens the session with its find bar on the matched words. Both keys go to the shell inside a terminal on Windows and Linux.

**Width:** a drag handle on the right edge (keyboard: focus it, arrows resize, Home/End jump, Enter fits) sets a manual width in [200, min(480, 40% of the window)]. **Auto** (the default) fits the widest row 1 or machine header (rows 2 and 3 don't count), clamped to [220, 400], and shrinks on narrow windows so the main pane keeps 640 px. Double-click the handle, its context menu, or Settings → Appearance returns to auto. Stored per device; rows ellipsise at any width. Measured once per frame at most, from a hidden max-content copy, only when the tree changes.

**Settings split:** the gear opens app-level settings only (appearance, knowledge, devices, connection). Anything about one machine (agents, policies, API keys, widgets, agent-to-agent limits) lives on that machine's page, never in both places.

**Bottom bar (desktop):** usage meters per login (Claude and Codex plan windows, metered spend) plus widgets such as a LiteLLM spend meter. On the phone this becomes a usage chip in the Machines and Now headers. The session header carries a context bar. Details: [usage.md](usage.md).

Rules: color only carries state (identity colors below are the one exception, and use other shapes); everything else is muted text. No chat previews unless waiting or done-unseen. No directory lists. Never more than three lines per workspace. Hover (desktop) or long-press (phone) opens a breakdown: one line per session with agent, title, state, reason and age.

**Identity color (M5).** You can give each machine and each workspace a color, and each workspace an icon, so you can tell at a glance which machine a session runs on. Identity never looks like state: state marks are round and right-aligned, identity is a square or a stripe on the left.

- **Palette:** eight names (`red orange yellow green teal blue purple pink`, `LabelColor`). The protocol stores the name, not a CSS color. Each theme resolves it as `--label-<name>`: bizzi's base ink for the theme's polarity, nudged toward the foreground until it reaches 3:1 on the sidebar, the cards and the page ([theming.md](theming.md) §3). A test checks every built-in theme, light and dark, for that contrast and for ΔE ≥ 15 between any two colors. Imported themes get the same derivation and can't override it.
- **Machine:** `machine.set { color }` (`''` clears). It's stored with tags and description in the node's machine user fields and replicates as part of `MachineInfo` (`machine.updated`). It shows as a stripe down the left edge of the machine's sidebar group, as a stripe on the session, workspace and machine page headers, and as a square before the machine's name in headers.
- **Workspace:** `workspace.set { workspaceId, name?, color?, icon? }`, stored in the node's workspace record. It emits a new global `workspace.updated` event, which the hub folds into its replica and relays. The color fills the workspace's letter tile in the sidebar, in workspace cards and in headers. The icon (one or two characters or an emoji, `isLabelIcon`) replaces the letter. A worktree without its own color shows its repo workspace's, so a fan-out reads as one family.
- **Headers:** a session's subtitle names its machine (square, name, tags) whenever there's more than one machine or the machine has a color or tags. The workspace page header does the same. Desktop sidebar machine headers carry a muted tag line (`gui · prod-access`) under the name.
- **Built (2026-11-25):** all of the above, edited on the machine page (with tags and description) and with the pencil button on the workspace page (name, color, icon). Decisions where this spec was silent: icons on workspaces only, since only workspaces have an icon slot in the tree. Renaming went into `workspace.set` because it's the same dialog. Colors are names, so themes stay in charge of contrast. Changes need the owning machine online, like `machine.set`; offline machines keep their cached colors. Inbox rows show the workspace tile and the machine (in its color) too. Not done: a per-device override.

**Phone:** bottom nav Now · Ask · Machines · More. The phone starts on **Now** (above), where session rows put the session's place on a second line. Machines is the tree, and tapping a machine tile opens its page. **More** holds Knowledge (with its suggestion badge), Settings and Connection; on wide screens `#/more` opens Settings. Rows 1 and 2 only (row 3 folds into a PR icon on row 1). More than three marks collapse to counts (`⚠1 ◐2 ●3`). 44 px hit targets; tapping row 2 jumps straight to the waiting session; the Now tab badge is the total waiting count across machines; machine sections collapse and remember their state.

**Layout and input are separate (phones, tablets).** Screen width picks the layout: under 768 px the phone layout (one column, bottom nav), wider the sidebar and panes. Input is decided on its own (`packages/ui/src/lib/device.ts`, `useDevice()`): *touch* is a coarse primary pointer; *keyboard* is a fine pointer anywhere (`any-pointer: fine`) or a key only a hardware keyboard sends (a ⌘/Ctrl/Alt chord, Tab, Esc, arrows) seen once on that device. A touch tablet gets the wide layout with touch-sized sidebar rows (`pointer-coarse:` variants) and no hover-only controls; without a keyboard there are no hotkeys or key hints, Enter adds a line, and composers don't take focus on open (that would pop up the on-screen keyboard). A remembered keyboard is forgotten when the on-screen keyboard is seen opening (the visible height drops by a quarter while typing), so detaching it brings touch behavior back. Hover-revealed controls use `pointer-fine:` or `pointer-coarse:`, never a width breakpoint.

### 11.2 One-pane mode (later)

One composer, no navigation: you type what you want, and bizzi decides where it runs. The tree and session views stay available; one-pane mode is a front door, not a replacement.

```
┌───────────────────────────────────────────────────────────┐
│ why are checkout 502s up since 14:00?                     │
│                                                           │
│ → laptop · acme-shop · Claude      prod-access, prod logs │
│   [Send]  change: mac-mini · vps · workspace… · agent…    │
└───────────────────────────────────────────────────────────┘
```

**Routing, cheapest first:**

1. **Explicit:** `@mac-mini`, `#acme-shop`, `/codex` in the text, or a target picked by hand, always win.
2. **Continuation:** a follow-up while a routed session is live goes to that session unless you change the target.
3. **Rules:** your routing preferences (knowledge.md §9.3): "production investigations → `prod-access`", "UI and screenshots → `gui`", "long runs → `always-on`".
4. **Quick classifier:** a decision model picks from a numbered catalog: machines with tags, descriptions and online state; workspaces with project, path, branch and recent activity; agents. It returns probabilities per option, never free text, so its output can only ever be one of the listed targets.

**Classifier backends** (pluggable, on the hub, which is the only place that knows every machine):

- **Jev** (TypeSafe, `POST /v1/systemone`, model `typesafe/jev`; a single proprietary, hosted model trained for calibrated decisions, not a wrapper around other LLMs; also on OpenRouter): built for this. A `Choice` question picks one of up to 255 options and returns a probability per option plus a confidence; several typed questions about the same input go in one request. Reported latency is about 140–280 ms server-side and under a second end to end; input costs $0.042 per million tokens. One request per prompt:
  - `Choice` workspace (each option is "machine · workspace", with a short description), at most 255 options; above that, filter by online machines and recent activity first;
  - `Choice` agent;
  - `Noul` "is this a follow-up to the open session?".
- **Local** (budgetless, §12.3), checked 2026-11-11; no open model has been shown to match Jev zero-shot on routing:
  - **Option-logit readout from the model already on the H200s** (Qwen3.8-27B behind vLLM): score each numbered option from the next-token logits in one forward pass. No new GPU memory; Qwen3.8-27B scored highest on JevBench accuracy and calibration. First thing to try. **Verified 2026-11-11** through Bifrost (`vllm/qwen3.8-27b`, chat completions, `logprobs` + `top_logprobs: 20`, `max_tokens: 1`, thinking off): 6 options, about 300 ms warm (0.8–1.3 s cold), letter mass ≥ 0.997, 6/6 obvious prompts routed correctly at ≥ 0.97 confidence, and the one ambiguous prompt ("fix the flaky checkout unit test": laptop vs mac-mini copy of the repo) split 0.83 / 0.16 at confidence 0.73, which is the case where bizzi should ask. vLLM's default `--max-logprobs` (20) caps one pass at 20 options.
  - **Laya** (Convai Innovations, Apache 2.0, ModernBERT-large, 421M): speaks the `/v1/systemone` API (choice / score / noul, at most 100 options), tens of ms per question, CPU or GPU. Weak zero-shot (Banking77 42.5%), close to Jev only after fine-tuning and temperature fitting (79.4% vs Jev 80.0%), and it degrades above about 20 options. Needs our own labeled routes.
  - **razorback16/openjev** (Apache 2.0): a Jev-wire-compatible server on vLLM that can front Laya or other models, so the hub's client stays the same whichever model answers.
  - **A plain local LLM with constrained JSON output:** its probabilities are prompted estimates, not calibrated, so the confirm threshold must be stricter.
- **Choosing:** build a labeled set of about 300 real routing decisions (prompt → machine · workspace · agent) and compare hosted Jev, Qwen3.8-27B logit readout, fine-tuned Laya, and a 4B openjev variant on accuracy and calibration before picking a default.
- **Off:** steps 1–3 only, and you pick when they don't decide.

**Built (2026-11-23): the option-logit backend** (`@bizzi/routing`, `route.suggest { text }`):

- **Where:** the hub answers across every online machine; a node answers for its own workspaces (local mode). Configured with `BIZZI_ROUTER_URL`, `BIZZI_ROUTER_MODEL`, `BIZZI_ROUTER_API_KEY`, `BIZZI_ROUTER_BODY` (JSON merged into each request) and `BIZZI_ROUTER_THRESHOLD` (default 0.8), on `bizzi hub serve` and `bizzi serve`. Without a URL only steps 1 and the single-target case run.
- **Borrowed classifier:** the model often isn't reachable from the hub, only from one machine (a lab GPU behind that machine's VPN, a server on its LAN, or the machine itself). A node with `BIZZI_ROUTER_URL` advertises `MachineInfo.routing { model, maxOptions }` and answers `route.score { text, options }`; a hub without a URL of its own builds the catalog and confidence itself and sends only the readout to such a node over the node link. It tries the machine named by `BIZZI_ROUTER_VIA` first, then always-on machines, then the rest by name, at most two per suggestion (a machine that just went to sleep falls through to the next). `classifier.via` says which machine answered, and `ms` is the whole round trip. With none online, routing degrades to tokens and asking.
- **Order:** `@machine` / `#workspace` / `/agent` tokens (step 1), a single remaining target, then the classifier. Routing rules (step 3) run after the tokens since 2026-11-25; continuation (step 2) is the client's (below).
- **Tokens:** consumed only when they name something that exists, online or not (`#123`, `me@x.io` and paths stay in the text); trailing punctuation is fine (`on @mac-mini.`). `@` and `#` combine (`@mac-mini #acme-shop`). When real tokens can't all hold, routing stops with the reason rather than guessing elsewhere: "no workspace matches @mac-mini and #bizzi", "vps is offline". A token that leaves several targets (`#acme-shop` on two machines) goes to the classifier among just those; with no classifier, or when it fails or isn't confident, the client asks with them as the choices.
- **Catalog:** one target per workspace on an online machine, worktrees left out, most recently active first, at most 20 per pass (vLLM's default `--max-logprobs` and OpenAI's `top_logprobs` cap). Each line has the machine's tags, GUI / always-on, its description, the folder and the titles of the last three sessions there.
- **Request:** chat completions with `max_tokens: 1`, `logprobs: true`, `top_logprobs: 20`, options lettered A–T; letter probabilities are renormalized. Confidence is 1 − entropy/ln(N); `letterMass` reports how much probability fell on letters at all.
- **Result:** source (`explicit` / `single` / `classifier` / `none`), the top three candidates with probabilities, confidence, `confident` against the threshold, the agent from `/agent`, the text without routing tokens, the classifier's model, machine (when borrowed) and time, and a note when it didn't run or failed.
- **Measured (H200 Qwen3.8-27B through Bifrost, thinking off, 2026-11-23):** 94–408 ms per prompt, letter mass ≥ 0.99, five clear prompts all correct. Session titles matter: with machine facts and folders only, two clear prompts scored 0.69–0.76 and the ambiguous one 0.70; with titles the clear ones scored 0.89–0.98 and the ambiguous one 0.55 (`packages/routing/test/live.test.ts`, `BIZZI_LIVE=1`).
- **Cloud backends:** the same request works on any endpoint that returns logprobs. Through the company LiteLLM (checked 2026-11-23) only gpt-4.1, gpt-4.1-mini, gpt-4o and gpt-4o-mini do, and they put ~1.00 on their pick even for the ambiguous prompt, so their confidence can't decide when to ask. GPT-5.x on Azure and Claude on Bedrock reject `logprobs`; GPT-6 models on Bedrock accept it with `reasoning_effort: "none"` but return none.
- **UI:** built 2026-11-25, below.

**Built (2026-11-25): the one-pane composer, rules and recorded routes** (`#/ask`, the ✦ Ask button in the desktop sidebar header and the phone's bottom nav; `packages/ui/src/views/onepane/`, pure logic in `packages/ui/src/lib/onePane.ts`):

- **Composer:** typing pauses for 500 ms → `route.suggest`; the line under the composer shows the target, the agent and why ("mock/keywords 94%", "rule: prod → prod-access", "as named"). Enter sends only when the suggestion is `confident` and its machine is online; it starts a structured session there (`session.create` + `session.send`, title from the prompt's first line) with the routing tokens removed from the text, and the view moves to `#/ask/<session>`. Not confident (or "change"): the candidates as buttons, the `note` (or "not sure: 55% laptop · acme-shop, 41% mac-mini · acme-shop"), and "other…" (a filterable list of every workspace on an online machine, plus "New workspace…", which opens the folder picker). A server without `route.suggest` still works: you pick from "other…".
- **Agent:** `/agent` (or a rule's agent) if installed on the target machine, else the agent of the workspace's most recent session (the closest thing to a workspace default; there's no stored one), else a logged-in structured agent, else the first installed. A small select on the target line changes it; the shell is never offered.
- **Autocomplete** (client-side from the store): `@` lists machines, online first, offline disabled ("offline"); names with spaces insert the hostname. `#` lists workspaces (no worktrees), only the named machine's when the prompt has a `@machine`; a name on several machines shows the machine and inserts `@machine #workspace`. `/` lists agents and disables the ones not installed on the target (the `@` machine, else the `#` workspace's machine, else any online machine). Arrows, Enter/Tab, Escape.
- **Step 2, continuation (client):** in `#/ask/<session>` a follow-up goes to that session (send, or steer while it works) while it's live: not closed (`ended`), structured, machine online. A `failed` session resumes on the follow-up. Any real `@`/`#`/`/` token routes afresh, as does "New task". The `Noul` follow-up classifier isn't used.
- **Step 3, routing rules:** `RoutingRule { match, tag | machineId | workspaceId, agent? }`, stored where routing happens (hub: `hub.db`; node in local mode: `<data dir>/routing.db`), edited under "Routing rules and recorded routes" on the Ask page (`route.rules.get` / `route.rules.set`). A rule matches whole words or phrases, case-insensitive, `prod*` for a prefix, and is deterministic, so it runs before any classifier. The first matching rule narrows the targets: one left → `source: 'rule'`, confident; several → the classifier chooses among only those (with no classifier, the user picks); its machines offline → `none` with "rule "…": laptop is offline", never a silent reroute. `@`/`#` tokens skip rules. Decision: a rule leaving several targets does let the classifier see the prompt; point the rule at a machine or workspace when it must not reach a hosted one.
- **Recorded routes** (`route.record`, `route.decisions`): every routed send is recorded where routing happens, with the prompt as typed, the candidates offered, source, confidence, classifier model and machine, rule, the chosen machine · workspace · agent, `via` (suggested / picked / other) and `overridden` (chosen ≠ top candidate). All sends, not just overrides: accepted ones are labels too, `overridden: true` filters the strong ones. At most 10,000 kept. The rules panel shows the count and downloads them as JSON. After an override a hint offers "Make a rule…" with the chosen workspace filled in.
- **Mock:** `?mock=1` routes with a keyword "classifier" and a seeded `production, prod* → prod-access` rule; `#/ask?text=…` prefills the composer (also for launchers and share targets).
- **Left:** suggesting a rule from repeated overrides (only the per-send "Make a rule…" hint exists); a scratch workspace when nothing fits; "asleep" vs offline (§8); the Jev backend and its `Noul` follow-up question; an eval harness that replays the recorded routes against each backend.

**Privacy:** a hosted classifier sees the prompt and the catalog, including machine descriptions and paths. It is opt-in, per hub. Rules (step 3) run first, so a prompt your routing preferences already place (production investigations, say) never reaches a hosted classifier.

Reference: Browser Use's ultrafast mode uses Jev the same way: structured state with numbered options in, a typed choice out, one round trip per decision ([jev-ultrafast](https://github.com/browser-use/jev-ultrafast)).

**Confirm, don't guess:**

- The chosen target and its reason are shown before sending. Above a confidence threshold (the classifier's own confidence, or the gap between the top two probabilities), Enter sends; below it, bizzi shows the top two or three targets to pick from.
- Only online machines are offered; a sleeping laptop shows as "asleep" (§8), never as the silent choice.
- Overrides are recorded, and repeated overrides suggest a routing preference ("you always move prod questions to the laptop: make it a rule?").
- Where no workspace fits, offer "new workspace" (folder picker) or a scratch workspace on the chosen machine.

### 11.3 Several windows (later)

Desktop only. Like most editors, bizzi can open more than one window: **File › New Window** (⌘⇧N / Ctrl+Shift+N), **Open in New Window** on a session, workspace or machine (context menu, or ⌘-click a sidebar row), and **New Window** in the Dock menu and the menu bar bee. Examples: two sessions side by side on two screens, the Inbox on one screen and a session on the other, or one window on **All machines** and another on **This computer**.

- **Each window is a full client.** It has its own route (open session, page), its own sidebar view and its own connection target (hub or this computer). Each opens its own connection to the same local core or hub, which already serves many clients (desktop plus phone), so the protocol doesn't change. The cost is one more subscription and replay per window, which is acceptable.
- **Same session in two windows:** allowed. Both are live, as with desktop plus phone. Each window keeps its own composer draft, as it does today. Syncing drafts between windows would be new work, and nothing needs it.
- **Shared vs per-window state:** user-wide prefs (theme, fonts, density), per-device prefs (mode, folded sidebar sections) and the store cache stay app-wide (localStorage is shared by every window). Per window: route, sidebar view (tree / by state), split and panel layout, find bar, connection target. These live under a window id, not in plain localStorage.
- **Main process:** today it holds one `win`. That becomes a window registry, and each thing that targets "the window" gets a rule:
  - **Menu commands and hotkeys** go to the focused window.
  - **Update state and the new connection after a core restart** (`IPC_CONNECTION`) go to every window.
  - **Deep links and notification clicks** go to a window already showing that session, else the last-focused window. They never open a new window unless asked.
  - **`second-instance` / `activate`** shows the last-focused window, and opens one if none is left.
  - **Window state:** `window.json` becomes a list of windows (bounds, display, route, connection target). The windows are restored on launch in their last stacking order.
- **Seen and notifications:** a session counts as seen when it's open in a focused window (any one). A notification for a session that's in front of you in a focused window is skipped.
- **Closing:** closing a window never stops anything. The last window closing keeps today's behavior: on macOS bizzi stays in the menu bar, elsewhere it quits.
- **Unchanged:** test builds keep their separation, and smoke runs open exactly one window. The phone and the browser client stay single-window (a browser can open more tabs, and each tab already works as a client).
- **Later still:** dragging a pane (§11.1 Panes) out into its own window, and back.

### 11.4 Reply cards and what a session needs from you

Status: decided 2026-12-19, being built. It replaces the highlight and ask bar of §11.1 (`replyQuestions`). That detector guesses from the wording, so it flags questions meant for someone else (a phone script) and statements that quote one, misses asks without a question mark ("tell me when you've paired"), and shows questions that say nothing on their own ("Should I go ahead?").

**Kinds.** A finished reply can carry up to five cards:

| Kind | Means | Session waits on you |
|---|---|---|
| **Decision** | the agent can't or shouldn't go on until you choose | yes |
| **Question** | the agent needs a fact or a step from you | yes |
| **Answer** | the direct answer to what you asked, when the reply would bury it | no |

Optional offers ("want me to also…?") get no card and don't make a session wait. Each card has a title that makes sense without the reply, optionally one sentence of detail, up to four answer options, and the sentence of the reply it came from.

**Where cards come from.** The agent marks them itself:

1. The node adds short instructions to the agent's system prompt, through the same `systemPromptAppend` as rules (§9). Helpers don't get them, since their parent reads their replies; sessions handed off (`detached`) do, and terminal sessions don't.
2. The agent ends its reply with one fenced `bizzi-card` block: a JSON array of `{ kind, title, detail?, quote?, options? }`.
3. The node takes the block out of the text, while streaming too, so clients, the history index and parents never see it. It validates the items and drops invalid ones; a block that doesn't parse is dropped and logged.
4. Without a block (the agent forgot, or prompt injection is off), the node falls back to `replyQuestions`, skipping questions inside quotation marks, whether the whole sentence is quoted or a statement only mentions one. Those cards are Questions with no options. The sentence is the title, and what the reply says around it (the sentences before it, back to the heading when it opens a paragraph, and the rest of its paragraph) is the detail. A question that says nothing alone ("Yes?", "Want me to go ahead?") or goes on in lowercase from a ":" has the sentence before it in the title too, so lists and pushes, which show only the title, say what it is about.
5. A marked card whose title says nothing alone gets its title, and a missing detail, from the reply the same way.

A conversation continued outside bizzi shows the raw block. That's accepted.

**In the reply.** Each card's `quote` is marked in the text in the card's color, wherever it stands; a quote that isn't found is skipped and the card still shows. Clicking a card's title scrolls to its sentence and flashes it. Picking an option writes the answer into the message box, one numbered line per card when there are several, and nothing is sent until you press Send. While the session waits, a small pill above the message box names the cards that are out of view and leads to the first of them. Once answered or cleared, the cards stay in the reply, muted.

**Settings › Appearance › Reply cards:**

- **Style:** *Quiet* (a plain card with colored labels), ***Ranked*** (default: decisions filled and large, questions tinted, answers plain with a colored label), *Loud* (full color and large text for every kind).
- **Where cards go** (under Style, applies to all three): ***Together at the end*** (default) or *Where they come up*, each under the paragraph its quote is in. A card without a found quote goes to the end.

Kind is never told by color alone: every card and pill carries its icon (a fork, a question mark, a check) and the word. Colors are the theme's vivid state colors: waiting for decisions, working for questions, done for answers. Every pair must stay at least ΔE 18 apart under simulated protanopia, deuteranopia and tritanopia, as [theming.md](theming.md) §3 requires of state colors.

**In lists: what kind of feedback is waiting.** A waiting session keeps its warning triangle, and the "Needs you" pill gives way to one pill per kind, with a count when there are several ("2 decisions", "Question"). The text after them is the first item's title, in the normal text color.

| Pill | Color | When | Agent is stopped until you act |
|---|---|---|---|
| **Approve** | waiting | a tool approval or a plan gate | yes |
| **Log in** | waiting | the agent's login expired | yes |
| **Budget** | waiting | a budget stop | yes |
| **Decision** | waiting, like its card | a decision card | no, its turn is over |
| **Question** | working, like its card | a question card, or the agent's own question tool | only for the question tool |

Pills stand in this order, solid, with the icon and the word. A Question pill shares its color with the working state, so the row's triangle stays in the waiting color and keeps telling the state. The second line of a session row starts under the state symbol, not under the title, to leave more room for the text. Now, the by-state view, folded workspaces and push titles ("Decision: photo server") use the same names. A session that is done and not yet seen shows its Answer card's title as its line.

**Set aside and Clear.** For when you've looked and don't want to act, or not now. Both are on the row (on hover; in the ⋯ or long-press menu on touch), in the session's menu and on the cards. They replace **Dismiss question**.

- **Set aside:** the session stops counting as waiting: no pill, no pulse, not in any total or badge. Its triangle turns hollow, dashed and muted, and it moves to a folded **Set aside** section in the by-state view and on Now. It stays where it is in the tree. Works for every kind. An agent that is stopped stays stopped.
- **Clear:** the need is gone and the session is idle. Only for decisions and questions from a reply. An approval, login, budget stop or question tool has to be answered or declined, because the agent is still waiting.
- **Coming back:** Bring back undoes either one until the next turn. Anything new the session needs also makes it wait again. Sending a message ends the set-aside. Opening the session changes nothing.
- It is stored on the session's node, so every device agrees. No push is sent for a set-aside session until it needs something new.

**Protocol (additive).** `message.completed.cards?: ReplyCard[]` · `SessionInfo.needs?: { kind, title }[]`, with `asks` still sent for older clients · `SessionInfo.setAside?: { at }` · `session.setAside { sessionId, on }` · `session.dismissAsks` is Clear, and gains `undo`. Card style and placement go in `UserPrefs`, like the theme.

**Open:**

1. How reliably do OpenCode and agy write the block, and does every agent still do so late in a long session? Tried with 4 short prompts each on two Claude models and Codex: the kinds and quotes were right every time, except that Codex gave no card for a buried answer. The old detector stays as the fallback.

**Later:** reminders, so a session you set aside comes back by itself ("tomorrow morning"). Deliberately not in the first version.

### 11.5 Opening HTML files from a reply

Status: built 2026-12-19. Agents often answer with a file to look at (a report, a mockup), and today its path is plain text you have to copy into a browser.

- **What becomes a link:** a path ending in `.html` or `.htm` in a reply: absolute, `~/…`, or relative to the session's workspace, as plain text, inline code or a markdown link. Not inside code blocks.
- **Click:** opens the file in the default app for HTML files on the device you're using. The menu adds **Copy path** and **Show in Finder** (or the platform's file manager). Nothing opens without a click.
- **Same machine (desktop app):** the desktop shell opens the file itself. It resolves symlinks first and opens only a regular file whose real name still ends in `.html` or `.htm`, so a link can't launch an app or a script. Any folder is allowed, since agents write to `/tmp` too.
- **Another machine:** the desktop app fetches the file through the session's node (`fs.read`, so only inside the workspace) and opens a local copy. The page shows without the images, styles or scripts it loads from neighbouring files, and bizzi says so. A file outside the workspace, or over 6 MB, offers Copy path only. (A hub drops a connection with more than 16 MB waiting to be sent.)
- **Container workspace:** only the workspace folder is the same file outside the container, so a path elsewhere in it offers Copy path only.
- **Browser and phone:** Copy path only at first. Showing the page there needs an origin without access to bizzi: agent-written HTML must never run on the hub's own origin, where it could act as a paired device.
- **Missing file:** the click says the file is gone.

Open: should other files an agent names (images, PDFs, source) open too, in the Files tab or the default app?

**The Links tab.** Status: built 2026-12-30. The first tab of a session's side panel (a tab above the chat on narrow windows) lists what the agent's replies link to, so nothing has to be scrolled back to.

- **What's in it:** pull requests and issues (GitHub, GitLab), HTML files, and other web links, in that order; in each group the latest mentioned comes first and each target appears once. A web address in inline code counts, code blocks don't. Subagents' messages, tool output and your own messages are left out.
- **Row:** a click opens it as in the reply (files by the rules above). A button jumps to its latest mention in the conversation.
- **Where it comes from:** the client reads the timeline it already has (`lib/sessionLinks.ts`), so it covers old sessions too and needs nothing from the node. Terminal sessions have no replies, so no tab.

**Later:** showing an artifact in the panel itself, and a pull request's title and state.

### 11.6 Voice input

Status: built 2026-12-23. Tap the microphone in a message box, talk, tap again; the text lands at the caret, to edit and send. Nothing is sent by itself.

- **Where it runs:** on the machine that runs the session (Ask: the machine it would go to), so phones and browsers need nothing but a microphone and recordings stay on your machines. `voice.transcribe` takes 16 kHz mono PCM, 5 minutes at most (a hub drops a connection with more than 16 MB waiting).
- **Model:** Parakeet TDT 0.6B v3 (int8, CC BY 4.0) through `sherpa-onnx-node`, on the CPU. Chosen on 25 coding prompts in a real voice: as accurate as Whisper large-v3-turbo and several times faster. It isn't shipped: `voice.install` fetches it from Hugging Face, pinned to a commit and checked by hash, into `<data dir>/voice`. `voice.status` has the progress; nothing goes on the global channel, which is kept and replayed.
- **Own process:** the model takes 1–2 GB and decoding blocks, so it runs in a forked worker that quits after 5 idle minutes.
- **Your words:** the workspace's names (recently changed files, packages, scripts, branch) and common tools bias the recognizer. A fix-up pass then writes spoken forms as they're typed (`packages slash UI` → `packages/ui`). A workspace's own names need their separators said, so ordinary English isn't turned into file names.
- **Privacy:** recordings are never written to disk and what was said is never logged.
- **Microphone access:** the desktop shell allows audio capture only. The browser needs HTTPS. Android and iOS need an app build that declares the permission.

## 12. Orchestration

Three things that look alike:

| | Started by | What runs | Visible to you |
|---|---|---|---|
| **Subagents** | the agent, inside its own process (Claude's Task tool, Codex subagents) | same agent, same machine | as `subagent.*` events in the parent (§5.3) |
| **Fan-out** | you | N sessions, each in its own worktree, same task | N normal sessions plus a compare view |
| **Agent-to-agent** | an agent, through bizzi's MCP tools | a full bizzi session with any agent | a normal session: watch, steer, take over, stop |
| **Hive** | you, once per workspace | one session that turns each of your requests into a helper (§12.6) | the hive with its helpers nested under it |

Agent-to-agent is more than subagents: the helper can be a different agent (Claude asks Codex for a review), it is a first-class session (sidebar, inbox approvals, shared knowledge, you can type into it), and the parent waits on real states and reads structured results (final message, changed files with diffs, tool summary, stop reason) rather than screen text, which is the gap in terminal-based tools like Herdr ([landscape.md](landscape.md)). Fan-out and pipelines are built from the same primitives.

### 12.1 Agent-to-agent tools (same machine)

Node-local MCP tools, injected next to the knowledge MCP server:

- `session_start { agent, workspace?, worktree?, prompt, model?, effort?, scope: "child" | "detached" }` → `sessionId`
- `agent_models { agent, machine? }`: the models an agent offers and the effort levels of each (on another machine through the hub as `helper.models`)
- `session_send { sessionId, text }` → `delivery: "started" | "steered" | "queued"`, `session_interrupt { sessionId }`
- `session_wait { sessionId, until: "idle" | "waiting" | "done" | "ended", timeout }`
- `session_read { sessionId, since? }`: structured summary of events since a cursor
- `session_stop { sessionId }`, `sessions_list` (this session's helpers)
- `workspace_add { path, name?, create?, machine? }`: registers a folder as a workspace so `session_start` can run a helper there (a new repo, another project). Registering a known folder returns its workspace. A read-only caller can't use it, and `create` (making the folder) needs a caller that edits without asking. On another machine it goes through the hub as `helper.workspace`.
- `sessions_overview { workspace?, status?, agent?, updatedSince?, waitingOnly?, machine?, offset?, limit? }` and `session_peek { sessionId, since?, detail? }`: read-only views over **every** session on the node, not only helpers (below)

**Boundary: the machine.** Without `machine`, `workspace` must be on the parent's node, so the node serves these tools without the hub and they work offline. Helpers on other machines go through the hub (§12.4).

The helper records `spawned_by`. A `child` helper stops when its parent stops or ends; a `detached` one outlives it. `child` helpers appear nested under their parent in the session list and the sidebar, even when they work in another worktree, and count inside the parent's mark (§11.1). A `detached` session is a handoff: it is a top-level row of the workspace it runs in, with its own mark, and its header links back ("started by …"). The parent's page still lists it in its helper tree with what it cost, and it still counts against the parent's limits (§12.2).

### 12.2 Guardrails

- **Depth limit:** default 2 (parent → helper → helper's helper), configurable per workspace. `session_start` beyond the limit fails with a `BizziError`.
- **Concurrency:** max live helpers per parent and per machine; extra starts queue or fail, by setting.
- **Permissions:** a helper's permission mode is never looser than its parent's. When `session_start` names no mode, a helper of the parent's own agent starts in the parent's mode; another agent starts at its default, capped at the parent's level.
- **Approvals:** a helper's approvals go to you (inbox, push) by default. Letting the parent answer them is an explicit per-workspace opt-in.
- **Budget:** an optional spend cap per session tree, counted on `metered` providers only (§12.3).

### 12.3 Billing classes and budgetless providers

Each `ApiProvider` (and each logged-in agent account) has a billing class:

- **metered:** pay per token (API keys). Counts toward budget caps and spend warnings.
- **plan:** a subscription with usage limits (Claude Max, Codex Pro). Not money per call; show plan-limit usage instead of spend.
- **budgetless:** inference you already own, e.g. local H200/B200 boxes behind vLLM or a Bifrost gateway. Excluded from budget caps and spend warnings.

Context and spend per helper, `session_read` size limits, the fan-out preflight and the tree view are in [usage.md](usage.md) §2.

Budgetless doesn't mean unlimited: GPU capacity is the limit, so a provider can set `maxConcurrent` and helpers queue when it's full. Tokens are still recorded, and an optional notional rate lets reports show what the same work would have cost elsewhere. Helper defaults can prefer budgetless models (explorers and reviewers on the local model, OpenCode pointed at the gateway, §6.5). The UI tags sessions running on a budgetless provider, and session trees show metered spend only.

### 12.4 Cross-machine agent-to-agent, and later

- **Cross-machine agent-to-agent via the hub:** a parent on the laptop starts a helper on the Mac mini (Xcode build, screenshots) or the VPS (long test run). Needs nodes to send requests to the hub, an additive change to the hub contract (today the hub only acts as a client of nodes). A helper on an offline machine fails fast with `machine_offline`.

  Built (2026-11-25) on node → hub requests (§5.4):
  - **Tools.** `session_start` takes `machine`, a name or id (case-insensitive). This machine's own name or id means "here". A new `machines_list` tool shows each machine with its online state, OS, GUI, tags, description and workspaces. `session_send`, `session_interrupt`, `session_wait`, `session_read`, `session_stop` and `sessions_list` work the same on a remote helper. The parent's node keeps a record of each remote helper in node meta and routes these calls through the hub as `helper.*` on the target. `sessions_list` refreshes remote helpers from the hub index.
  - **You allow it first** (built 2026-12-29). `UserPrefs.askCrossMachine` (Settings › Agents, unset = on) lives with the user's prefs, and the hub sends it to every machine like `sessionExtras`. While it is on, `session_start` on another machine raises an approval in the calling session before anything is sent. bizzi raises and settles it itself (`Sessions.askUser`), so the agent's permission mode has no say in it, and it is `userOnly`: a parent with `parentAnswersApprovals` may deny it but not allow it.
    - **What it covers.** Every start: `child` or `detached`, fresh or `resume`, and starts by helpers. Follow-ups to a helper you allowed don't ask, nor does `workspace_add`, which runs nothing. "Allow always" lets that session start more on that machine; it is kept with the session and not passed on to its helpers.
    - **While you're away.** The tool call waits, with keep-alives. If the agent's client gives up on the call, the request stays: the same call again picks it up, and an answer given in between counts. It is withdrawn when the turn or the session ends.
    - **Both sides check.** The parent's machine marks an allowed start `approved`. A target with the setting on refuses a start without the mark, so a machine too old to ask can't start sessions on an updated one.
    - **Limit.** This stops agents using bizzi's tools. It isn't a sandbox: an agent with a shell runs as your OS user, and could reach another machine by other means such as ssh.
  - **A first-class session on B.** The helper is an ordinary session on the target machine, with `spawnedBy` (the parent's id) and `spawnedByMachineId`. It shows in the sidebar under its own workspace, and its header links to the parent. As with every helper, its approvals go to you.
  - **Default workspace.** Without `workspace`, the helper goes to the target's workspace linked to the parent's: the same `projectId`, else the same normalized `origin` URL (`git@github.com:Acme/App.git` matches `https://github.com/acme/app`). Failing that, it goes to the target's only workspace; with several, the start is `bad_request` and lists them. The helper sees the target's copy of the files. Carrying uncommitted work over is what fork-to-machine is for.
  - **Guardrails on both sides.** The parent's machine checks its depth limit, the budgets and the per-parent limit (local plus remote live helpers). The target checks its own depth limit and per-machine limit (with its `onLimit`). It clamps the permission mode against the parent's agent and mode, and stores that cap with the helper so `session.set` keeps it. Decision: a remote start over the per-parent limit always fails rather than queues, because the parent's machine can't hold a slot in another machine's queue.
  - **Budgets.** The helper's budget is capped, field by field, at what the parent's caps have left: its own, its ancestors' and `treeBudgetUsd` (`Sessions.remainingBudget`). Every `session_wait` and `session_read` brings the helper's spend back, and from then on it counts in the parent's tree, so the parent's caps see it at the next turn boundary. Decision: the spend counted is as of the last wait or read; it isn't streamed.
  - **Ownership.** The target serves `helper.*` only when `caller` (stamped by the hub) is the parent's machine and `parentId` is the helper's `spawnedBy`. Sessions on the target can't drive a remote parent's helper, and the reverse holds too.
  - **Cascade.** When the parent stops, ends, fails or is deleted, its `child` helpers on other machines are stopped through the hub. If the hub is unreachable at that moment, they're marked and stopped on the next link, including after a node restart. `detached` helpers carry on.
  - **Offline.** A start on an offline target fails with `machine_offline` before anything is sent; an unknown machine is `not_found`. If the target drops during a wait, the wait fails with `machine_offline`.
  - Left: queuing remote starts behind the per-parent limit; streaming remote spend instead of reporting it on wait and read; a machine picker for helper defaults in the UI.
- **Pipelines** (planner → implementer → reviewer across agents) and **watchers** (a cheap or budgetless model pings you only for real decisions). Shared knowledge keeps cross-agent work coherent. Designed in [pipelines.md](pipelines.md); pipelines built on one machine (2026-11-25: stages, templates, a shared worktree, gates in the inbox, run budgets), watchers designed only.

### 12.5 Implementation notes (M4, one machine)

- **Worktrees.** `worktree.create` adds a git worktree at `<repo>.worktrees/<branch>` next to the repository (slashes and unsafe characters in the branch become `-`; a numeric suffix avoids clashes) unless `path` is given, and registers a workspace of kind `worktree` under the repo workspace. A worktree of a worktree groups under the same repo workspace. If a registered worktree already has the branch, that workspace is returned. `worktree.remove` never deletes the branch. It refuses uncommitted or untracked changes unless `force`, refuses while any session that isn't ended or failed uses the worktree, and prunes a worktree whose directory is already gone. `workspace.remove` on a repo workspace that still has worktree workspaces is refused, so they are never orphaned.
- **Transport and caller identity.** `@bizzi/orchestration` serves the tools as the `bizzi-agents` MCP server over stateless Streamable HTTP, on a loopback port of its own. It never uses the client listener, which may be bound to `0.0.0.0`. Each structured session bizzi starts gets an `http` server spec with a bearer token minted when its agent process starts. The token identifies the caller, is replaced on every agent start, and is revoked when the session ends, fails or is removed. Terminal sessions and sessions at the depth limit get no tools. The injection composes with the knowledge hook: `NodeExtension.prepareStart` runs after `NodeOptions.prepareStart` and the results are merged.
- **Model and effort** (built 2026-12-30, `packages/core/src/model-choice.ts`). `session_start` checks both against `agents.models` on the machine the helper runs on, before anything is created. A name the agent doesn't list is `bad_request` with the valid ones (after one refresh of the cached list). A name that carries its effort is split: `gemini-4-carbon-high` (as `agy models` prints it), `provider/model#high` (OpenCode). The user's own defaults for a hive's helpers are never refused. Terminal and container helpers, and agents that list nothing, aren't checked; `notes` says so. If the agent then reports another model or effort than asked, `notes` of `session_start`, or of the next `session_wait`, says which.
- **Messages mid-turn** (built 2026-12-30). `session_send` uses the message box's own path: `Sessions.send` between turns, `Sessions.steer` during one. When the agent has no `steer`, or refuses it for this turn (Codex during a review), the message is held in `HelperOutbox` (`packages/core/src/outbox.ts`, kept in node meta) and sent when the turn ends; several go as one turn, in order. A helper with a held message doesn't count as `done` or `idle`. Stopping the helper drops them.
- **Notices to the parent** (built 2026-12-30, `packages/core/src/wake.ts`, generalised from the hive's). When a `child` helper ends its turn, fails, starts waiting on the user or is stopped by the user, bizzi starts an automatic turn in the parent (`Sessions.sendAuto`, text starting with `[bizzi]`). It needs nothing from the agent beyond taking a message, so it works for every structured agent; terminal sessions have no bizzi-agents tools and so no helpers. The rules are the hive's (§12.6): batched for 3 s, held until the parent's own turn ends, at most 20 in a row with no message from you. Also:
  - **Left out:** a helper the parent has waited on, read, interrupted or stopped since; a change that no longer holds when the notice goes out (you answered the approval, the helper is working again); `detached` sessions.
  - **Restarts.** Notices not given yet are kept in node meta. A turn a restart cuts off isn't reported; its continuation is.
  - **Who still has to `session_wait`:** a parent whose helper runs on another machine, and a pipeline stage, which must not carry on after its turn started the next stage. `session_start` returns `notify: false` for these. A helper with helpers of its own is told too, but should wait, since ending its turn reports it as done to its own parent; that notice says when helpers of its own still run.
  - **Not steered into a running turn.** The parent hears when its turn ends, not in the middle of it.
- **Ownership.** A session can only send to, wait on, read or stop helpers it started itself.
- **Seeing other sessions** (built 2026-11-27). `sessions_overview` and `session_peek` are read-only and see every session on the node, with the same trust the agent already has as the node's OS user (a paired device sees the same). Neither lets a session drive one it didn't start: `session_send`, `session_answer`, `session_interrupt` and `session_stop` keep the ownership rule. Core: `History` in `packages/core/src/history.ts` (`node.history`). The same listener serves bizzi-memory's session history on `POST /history`, with a separate per-session token ([knowledge.md](knowledge.md) §5).
  - **Overview entry.** id, title, agent, status, `updatedAt`, workspace (id, path, name, kind, branch: a worktree's own, a repo's from `git status`), `self` for the caller, `parentId` / `scope` / `helpers` for the helper relation, `turnOpen` (a turn in flight or about to start), `background` (work left running), the last user prompt (300 chars) and the last top-level assistant reply (500 chars). The last prompt skips turns bizzi sent itself (`auto`, `agent`, and text starting with `[bizzi]`, such as the continuation after a restart). Both come from a newest-first walk of the channel's key (`Store.latestOfTypes`), at most 400 events of those types back.
  - **Waiting on the user.** `waiting` lists pending approvals, questions and a budget stop, or the status `waiting_input` / `waiting_approval` when nothing is pending here (a login). As a labelled heuristic, `waiting.asks { heuristic: true, question }` marks an idle session whose last reply came after the last prompt and asks the user something, by the same heuristic as `SessionInfo.asks` (`replyQuestions`): the first question, with "(+n more)" when there are several.
  - **Filters.** `workspace` (id or path; a repo workspace includes its worktree workspaces), `status` (default: everything but `ended`), `agent`, `updatedSince` (ISO time or `90m` / `6h` / `2d` / `1w`), `waitingOnly`. Newest first, `limit` 20 by default and at most 50, `offset` / `nextOffset` for paging, and a page stops early past about 40 000 characters of JSON.
  - **Other machines.** With `machine` (name or id) and a hub link, the overview comes from the hub's index (`sessions.list`, `workspaces.list` through node → hub requests): titles, states, workspaces and helper relations, but no prompts, replies or pending details, and `waiting` is the status only (`source: 'hub-index'`). `session_peek` is this node only.
  - **`session_peek`** is `session_read`'s summary (`Orchestrator.summarize`) for any session on the node, plus its title, workspace, parent and last prompt. `waitingOn` lists what it waits on, never with answerable `items`.
- **Cascade.** A `child` helper stops when its parent is closed or deleted, recursively (§4.1). A parent whose agent crashed resumes, so its helpers keep running. `detached` helpers keep running. On node start, children of sessions that were closed are stopped.
- **Limits.** Live helpers (not ended, failed or queued) count toward `maxHelpersPerParent` (from the parent workspace's settings) and `maxHelpersPerMachine` (machine settings). With `onLimit: 'queue'` the helper is registered as `starting` with reason `queued: …` and starts when a slot frees up. Queued helpers end on a node restart.
- **Permissions.** Modes are compared on one scale:
  - 0 read-only: Claude `plan`, Codex `read-only`, OpenCode `plan`
  - 1 asks: Claude `default` and `dontAsk`, Codex `untrusted`, agy `default` and `plan` (agy's plan mode plans first but isn't read-only)
  - 2 edits the workspace: Claude `acceptEdits`, Codex `auto`, OpenCode `build`, agy `accept-edits` and `auto`
  - 3 unrestricted: Claude `bypassPermissions`, Codex `full-access`

  A helper gets its requested mode (or its agent's default), capped at the parent's level. An unknown parent mode counts as 1, and an unknown requested mode inherits the parent's. agy has no read-only mode and shell has no modes, so both are refused under a read-only parent. `session.set` keeps the cap: a helper's mode can be tightened later but not loosened beyond its parent's (`conflict`).
- **Approvals.** A helper's approvals and questions always go to you (inbox, push). By default the parent only sees them as the reason `session_wait` returns.
- **Parent answers approvals** (built 2026-11-25). With `parentAnswersApprovals` on for the parent's workspace, `session_start` records `parentAnswersApprovals: true` on the helper's `SessionInfo`. The parent may answer only while that flag is set *and* the setting is still on, so turning the setting off takes effect at once.
  - **Seeing them.** `session_wait` and `session_read` (`waitingOn.items`) list the helper's pending approvals and questions with their ids, the approval input (truncated), and `parentMay`: what the parent may do (`allow`/`deny` for approvals, `answer`/`cancel` for questions), with a `note` saying why when it may only deny. `until: "done"` also returns for a new item the parent may allow or answer, once per item, so a parent can unblock its helper without polling. Deny-only items don't wake `done`, and they stay with you.
  - **Answering.** `session_answer { sessionId, id, decision | answers | cancel, message? }`. You still see every approval and can answer first. Whoever answers first wins: a late `session_answer` returns `answered: false` with `alreadyAnswered: { outcome, by, bySessionId? }`. A late `approval.respond` / `question.respond` from you fails with `not_found`, saying who answered and how, with `data.alreadyAnswered`; it fails with `conflict` while the first answer is still being delivered.
  - **Who answered.** On these helpers, the core stamps `approval.resolved` / `question.resolved` with `by: 'user'` or `by: 'parent'` plus `bySessionId`. The UI shows "by parent" on the resolved card. Events of other sessions are unchanged: only you can answer them.
  - **What the parent may never decide for you** (enforced in core `Orchestrator.answer`; refusals are `conflict` with `data.goesToUser`):
    - `allow_always`, which saves a rule that outlives the helper.
    - Edited tool input.
    - An `allow` of anything its own permission mode would have to ask for. The levels are those of the permission scale: read needs level 0; edit, write and plan need 2 (`acceptEdits`, Codex `auto`, OpenCode `build`); shell, mcp, web and other need 3. So a usual `acceptEdits` parent may allow its helper's edits but not its shell commands.
    - An `allow` that touches any path outside the helper's workspace or worktree. Paths are collected from the tool input (`file_path`, `path`, `cwd`, `grantRoot`, Codex `changes`/`fileChanges`, OpenCode `resources`, …), resolved against the workspace with symlinks followed, and `~` counts as outside. A read, edit or write whose paths can't be found stays with you.
    - An `allow` while the helper is over its budget. Budget stops are never the parent's: raising a cap stays `session.set` / `treeBudgetUsd`.
    - `deny` and question answers are always the parent's to give once it may answer at all.
  - **Left open.** Shell commands aren't parsed, so an unrestricted parent may allow a command that writes outside the worktree. Only `cwd` is checked, and the parent could run the same command itself. Resolutions remembered for "already answered" are in memory: after a node restart a late answer gets a plain `not_found`. Cross-machine helpers (§12.4) will need the same path through the hub.
- **Settings.** `orchestration.settings.set` merges into the machine or workspace overrides (`null` clears a field). A worktree inherits its repo workspace's overrides, then applies its own.
- **Budgets.** Turns and tokens (input + output of each completed turn) always count; usd counts only when the session's `billing` is `metered`. Billing comes from the session environment: for Claude, `ANTHROPIC_API_KEY` means metered and `CLAUDE_CODE_OAUTH_TOKEN` means plan; for Codex, `CODEX_API_KEY` means metered. Otherwise it comes from the agent probe's `billing`, then from `account.usage` events; if none of these says, it stays unset. A session's `budget` bounds it and every helper below it, and `treeBudgetUsd` bounds the root's whole tree. After the turn that reaches a cap, the session goes `waiting_input` with `prompt: 'budget'`, and `send` and new helpers are refused. It resumes once back within budget. Raise `treeBudgetUsd`, or a session's own cap with `session.set { budget }` (`{}` clears it).

### 12.6 The hive

Designed and built 2026-12-10 (core: `packages/core/src/wake.ts`, the role in `Sessions`, helper defaults and limits in `Orchestrator`; the instruction in `@bizzi/orchestration`; UI: `packages/ui/src/lib/hive.ts`). Firing off many separate sessions in one workspace leaves each of them unaware of the others: two of them fix the same bug, and nobody can say what is still running. The **hive** is one session per workspace that you send every request to. It answers what it can answer at once, hands everything else to helpers (§12.1), replies in a line and ends its turn, so you can send the next request straight away. Because it started every helper, it is the one place that knows what is in flight, and it can turn down a duplicate or hold back a task that would clash with a running one.

The hive is an ordinary structured session with a role. It doesn't need a new kind of session, only three things: an added instruction, being woken when a helper finishes, and different defaults.

**Role.** `SessionInfo.role?: 'hive'`, set only by `session.create { role: 'hive' }`. A session is a hive from its first turn or never: `session.set` can't add or remove the role, so the instruction always sits in the system prompt from the start and nothing has to reach a running agent. Only structured sessions whose agent gets the bizzi-agents tools can be one; anything else is `bad_request`.

- **One per workspace.** A workspace has at most one hive that isn't `ended`. Creating or reopening a second is `conflict`, with `data.hiveId` naming the existing one, which the UI then opens. An ended hive doesn't count. A hive normally sits in the repo workspace and puts its helpers in worktrees, but a worktree workspace may have its own.
- **Depth.** A hive is a root session (depth 0). Its helpers are at depth 1, and with the default `maxDepth` of 2 they can still start one level of helpers of their own.

**Model and effort.** Each dispatch is a whole hive turn, so how long that turn takes is the delay between one request and the next. The hive decides things (what is this, does a helper already cover it, which worktree), and it hands anything that needs deep thought to a helper. So its own model and its helpers' model are set separately:

- **The hive** defaults to Opus 5.5 at `low` effort: the same judgment for spotting duplicates and clashes, without a thinking pass on every one-line dispatch.
- **Its helpers** default to the model and effort you normally use: your preferred profile for the helper's agent (`prefs.preferredProfiles`, else that agent's Default profile; for you, Opus 5.5 at `high`). The client fills these in as `hive.helperModel` / `hive.helperEffort` when it starts the hive, since your prefs may live on the hub; the node falls back to the prefs it has. The core fills these in when the hive's `session_start` names no `model` or `effort`, so a helper never inherits the hive's low effort by accident. The hive can still choose per helper (for example `xhigh` for a design question, `low` for a rename).
- **Where the defaults live:** `OrchestrationSettings` `hiveModel`, `hiveEffort`, `hiveHelperModel`, `hiveHelperEffort`, `hiveMaxHelpers` and `hiveOnLimit` (Settings › agent-to-agent, per machine with workspace overrides as usual). `hiveModel` and `hiveEffort` default to `opus` (Claude's alias for the latest Opus, Opus 5.5 today) and `low`, and the node fills them in on `session.create { role: 'hive' }` when the caller gives none; an empty string means the agent's own default. `hiveHelperModel` and `hiveHelperEffort`, when set, override the preferred profile for every helper of the hive. Model ids are an agent's own, so the model fields apply only when the agent matches (Claude, for the defaults); any other agent uses its own default model, with `effort` still applied where the agent has that level. The new session page prefills from these settings, and the choice is stored on the hive (`SessionInfo.hive { helperModel?, helperEffort? }`), so changing the settings later doesn't change a running hive.
- **Requests sent while it works** steer into the current turn, as with any session. The instruction tells it to handle several requests in one message, so nothing is lost when it is slower than you are.

**The added instruction** (about 200 tokens, from `prepareStart` as `systemPromptAppend`, for every agent including Claude, listed in `session.context` as "Hive instruction"):

> You are this workspace's hive: the user sends you requests quickly and wants each one under way, not done by you.
> - Answer straight away what you can answer from what you know or a quick read of a few files. Hand off anything that edits files, runs builds or tests, or needs long thought.
> - Before starting a helper, look at your helpers (`sessions_list`). If one already covers the request, `session_send` it there. If it would touch the same files as a running one, say so and start it when that one is done.
> - Start a helper with `session_start`: a self-contained prompt (it doesn't see this conversation), its own worktree when it edits files, and no `model` or `effort` unless the task needs a different one. Then reply in one line saying which helper took it, and end your turn. Never `session_wait` on a helper in the same turn.
> - A message may hold several requests; handle each one.
> - When bizzi tells you helpers finished or need something, read them with `session_read` and report briefly: what each did, and what it needs from the user. Follow up on your own only where the next step is clear.

**Woken when a helper finishes.** Built for the hive first; since 2026-12-30 every parent is told this way (§12.5). The core sends it an automatic turn (`#send(…, auto: true)`, text starting with `[bizzi]`, so it is left out of "last prompt" like the restart continuation) when one of its helpers:

- ends a turn and goes idle (done),
- starts waiting on the user (an approval, a question, a budget stop), or
- fails.

Rules:

- **Batched.** Events are collected for 3 s after the first one. If the hive is working, they wait until its turn ends. One message covers every helper in the batch, for example `[bizzi] 2 helpers changed: "Fix CI cache" (h_12) is done: "Opened PR #158, CI green…"; "Sidebar spacing" (h_14) is waiting on an approval: Bash npm run check.` Each line is capped at about 300 characters of the helper's last reply.
- **Already seen.** A helper drops out of the batch when the hive has called `session_wait` or `session_read` on it since the event.
- **Runaway guard.** At most 20 automatic turns in a row with no message from you in between. After that, the hive gets an error line ("bizzi stopped waking the hive: 20 updates in a row with no message from you") and waits.
- **Same machine first.** Helpers on other machines (§12.4) report their state only when the hive waits on or reads them. Waking for them needs node → hub state pushes and comes later.

**Limits.** A hive's helpers count against `hiveMaxHelpers` (default 8) instead of `maxHelpersPerParent`, with `hiveOnLimit: 'queue'`: a burst of requests queues instead of failing. `maxHelpersPerMachine` still applies, so the queue also absorbs the machine's cap.

**Closing.** Closing a hive that still has live helpers asks each time:

- **Stop them too.** The usual `child` cascade (§4.1).
- **Let them finish.** `session.stop { sessionId, helpers: 'detach' }` makes the hive's live `child` helpers `detached` before it stops, so they carry on. They become top-level rows in their workspaces, since a helper only nests under a live parent. Nothing wakes about them any more. Reopening the hive doesn't take them back.
- **Cancel.**

⌘W, End session and Delete… all ask the same question. Without `helpers`, `session.stop` behaves as today.

**UI.**

- **New session page** (the detailed form in the workspace view): a **Hive** switch. Switching it on prefills the model and effort with the hive defaults and adds a "Helpers use" row (model, effort). If the workspace already has a hive, the switch is replaced by "This workspace has a hive: Open".
- **Kind: Session · Hive** on the new session page is the switch above; the hive's own fields read "Hive effort" and the form's button "Start hive". A hive started from the form or ⌘J is titled "Hive" unless you name it, and runs in your profile's permission mode, since a helper's mode is capped at its parent's (§12.2).
- **⌘J / Ctrl+J** (File › Open Hive, switchable in Settings › Hotkeys like the others): opens the hive of the open workspace (the workspace page, or a session's), and starts one with the hive defaults when there is none, the way ⌘T starts a session.
- **Sidebar and workspace page:** the hive's row comes first among its workspace's sessions, with a small hive mark (a honeycomb cell) next to the agent mark, and the session header says "Hive". Its helpers nest under it as today.
- **Later:** suggesting a hive when a session starts its second helper; the Ask page sending to a hub-wide hive that can place helpers on any machine (§11.2, §12.4).

## 13. Phases

| Phase | Scope | Exit criteria | Status (Nov 2026) |
|---|---|---|---|
| **M0 local core** | core with node role; Claude + Codex adapters; event log; local UI | full session control for both agents on the laptop, offline | Built: node role, Claude (Agent SDK) and Codex (`app-server`) adapters, SQLite event log, the shared UI. |
| **M1 connected** | hub role behind Caddy; pairing-first login; headless install on a server; outbox + replay; browser/phone client; push (ntfy/Web Push) | start a session on the server from the phone, close the laptop, keep going; kill sockets mid-turn with no loss or duplicates | Built: hub relay and replica, Ed25519 pairing, node→hub link with outbox replay, Docker images and a Caddy example, ntfy and Web Push (Approve/Deny from the notification in Chrome and Edge). `npm run smoke:hub` covers the path offline. Open: a web app manifest (installable PWA; iOS needs it for push), native push for the desktop and phone shells. |
| **M2 provisioning + breadth** | install/update/login recipes; supported-version alerts, method migration, update policy, restart-on-new-version (§7); OpenCode adapter; terminal mode + agy; desktop + phone shells; headful Mac install; context bar, per-login usage meters, `http`/`command` widgets ([usage.md](usage.md) §5) | install and log in Codex on a fresh Linux box entirely from the phone; all four agents usable | Built: recipes with supported versions, adopted-install detection, `agent.migrate`, update/restart policies and install watching; OpenCode adapter; terminal mode (`@bizzi/pty`: agy, shell, OSC 7501); Electron and Capacitor shells; context bar, `usage.list`, `http`/`command` widgets; themes; restart-and-resume on a new agent version (updates.md §5, §8), including shared OpenCode servers, fallback to the previous version, resume after node restarts and an inbox item for `ask`. Open: restarting an external OpenCode service (updates.md §8). |
| **M3 knowledge** | rules + memory store, MCP server, injection, harvest, acceptance policy, inbox | a rule set in Claude applies to Codex in the same workspace, on another machine too | Built on each node: `@bizzi/knowledge` store, bizzi-memory MCP server, session-start injection, Claude/Codex harvest, acceptance policy and inbox (`knowledge.*`). Replication through the hub (`knowledge.sync.pull`/`push`, a hub copy, offline catch-up; [knowledge.md](knowledge.md) §9.4), the `tag` scope, `machine.set` and the machine card ([knowledge.md](knowledge.md) §9.1, §9.2), and the Claude-first iteration ([knowledge.md](knowledge.md) §8: harvest triggers, no double delivery, Add to AGENTS.md). |
| **M4 orchestration (one machine)** | worktrees as workspaces; agent-to-agent MCP tools (§12.1); guardrails (§12.2); billing classes and budgetless providers (§12.3); fan-out + compare view; helper budgets, preflight and tree view ([usage.md](usage.md) §2) | Claude asks Codex to review its change in a worktree on the same machine, waits, reads the findings and fixes them, while you watch both from the phone; local-model helpers don't count toward the budget | Built: `worktree.*`, `seen_through`, the bizzi-agents MCP tools (`@bizzi/orchestration`), guardrails and `orchestration.settings.*`, billing classes, session and tree budgets, helpers nested in the sidebar, the helper tree view, fan-out with session groups, context baselines, the preflight, the compare view, and a parent answering its helpers' approvals and questions (`parentAnswersApprovals`). `npm run smoke:v12` covers the one-machine flow offline. |
| **M5 later** | cross-machine agent-to-agent via the hub (§12.4), one-pane mode with routing (§11.2), pipelines/watchers, container workspaces, fork-to-machine, tool bridging, API chat, color/tags per machine and workspace (sidebar and headers), team (orgs, sharing, Postgres; deprioritized, decision 1) | | Built: cross-machine helpers through the hub and node → hub requests (§5.4, §12.4); fork to machine; the hive (§12.6: one dispatcher session per workspace, woken when its helpers finish); one-pane mode (§11.2: the Ask composer with `@` `#` `/` autocomplete, explicit tokens, routing rules, recorded routes, the option-logit classifier, borrowed classifiers); pipelines ([pipelines.md](pipelines.md)); container workspaces (`container.*`, docker exec, the dind compose profile); API chat (`@bizzi/adapter-api`); identity color, icon and tags per machine and workspace (§11.1). Open: watchers ([pipelines.md](pipelines.md) §5) and tool bridging ([topology.md](topology.md) §6.2), both designed, not built; several desktop windows (§11.3), arranging the usage bar ([usage.md](usage.md) §3.5) and a workspace directory in the machine card ([knowledge.md](knowledge.md) §9.2a), all designed, not built; a UI to create a container workspace; team (deprioritized). |

## 14. Open questions

1. Containers: worth it, and in which form ([topology.md](topology.md) §7)?
2. Ambient knowledge mode: on by default or opt-in?
3. Messages sent to a session on a sleeping laptop: reject, or queue for delivery on wake?
4. IdP (deferred).
