# bizzi — knowledge: rules & memory across agents (draft 2)

Goal: a rule or memory saved once reaches every agent (Claude, Codex, OpenCode, agy) that works in the same place (global, machine, project or workspace), on every machine, offline too, and even in agent sessions bizzi didn't start.

## 1. What each agent does today (Nov 2026, verify per version)

| | Claude Code | Codex | OpenCode | agy |
|---|---|---|---|---|
| Project instructions | `CLAUDE.md`; reads `AGENTS.md` when no `CLAUDE.md` exists (≥ 2.1.277, configurable) | `AGENTS.md` (+ nested, `AGENTS.override.md`) | `AGENTS.md` (falls back to `CLAUDE.md`) | `AGENTS.md` + `GEMINI.md`, `.agents/rules/` |
| User instructions | `~/.claude/CLAUDE.md` | `~/.codex/AGENTS.md` | `~/.config/opencode/AGENTS.md` | `~/.gemini/GEMINI.md` |
| Skills (`SKILL.md`) | `.claude/skills/`, `~/.claude/skills/` | `.agents/skills/`, `~/.agents/skills/` | `.opencode/skills/`, `.claude/skills/`, `.agents/skills/` | `.agents/skills/`, `~/.gemini/antigravity-cli/skills/` |
| MCP servers | `.mcp.json`, `~/.claude.json`, SDK `mcpServers` | `config.toml` `[mcp_servers.*]` | `opencode.json` | `agy mcp add`, settings, ACP `mcpServers` |
| Learned memory | auto-memory `~/.claude/projects/<repo>/memory/` (per repo, machine-local) | `~/.codex/memories/` (opt-in, machine-local) | none native | unclear |

Instructions have converged on `AGENTS.md`, and skills mostly on `.agents/skills/`. **Memory and scoped rules haven't converged at all**, and nothing native shares them across agents or machines. That's bizzi's job.

## 2. Two kinds of knowledge, one scope model

| | **Rule** | **Memory** |
|---|---|---|
| What | prescriptive: "always use pnpm", "never touch `migrations/`, but only in this workspace" | descriptive: "the staging DB is on server-a:5433", "test X is flaky because Y" |
| Delivery | **always injected in full** into every matching session | **retrieved by relevance**: a ranked digest at session start + on-demand search via MCP |
| Typical author | you (or an agent you asked to "remember to always…") | agents, while working |

### 2.1 Scopes

```
global                     you, every project (on every machine only when shared, §9.6)
 └─ machine                one machine, every project ("on server-a, scratch space is /data")
 └─ project                one project, every machine and workspace
     └─ workspace          one directory on one machine ("always do this, but only here")
         └─ session        this session only (ephemeral)
(team / org — later)
```

Each item can also be limited to certain agents (`appliesTo: ["codex"]`, e.g. "Codex: run `just fmt` before finishing"). The default is all agents, which is what lets Claude and Codex in the same workspace or project share rules and memories.

### 2.2 Resolution

For a session of agent **A**, in workspace **W**, on machine **M**, in project **P**, the visible items are those whose scope is `global`, `machine=M`, `project=P`, `workspace=W` or `session=S`, and whose `appliesTo` includes A.

- **Rules conflict by specificity:** workspace > project > machine > global. Rules are injected in that order (general first, specific last) with a line stating that more specific scopes override.
- **Memories don't conflict**; they're ranked (scope specificity, recency, relevance to the prompt) and capped for the digest.

### 2.3 Model

```ts
interface KnowledgeItem {
  id: string;                              // ULID
  type: "rule" | "memory";
  scope: { level: "global" | "machine" | "project" | "workspace" | "session" | "team";
           machineId?: string; projectId?: string; workspaceId?: string; sessionId?: string };
  appliesTo?: AgentKind[];                 // default: all agents
  kind?: "fact" | "preference" | "decision" | "gotcha" | "procedure" | "reference" | "todo"; // memory only
  title: string;                           // one line: digests, dedupe, inbox cards
  body: string;
  tags: string[];
  source: { agent?: AgentKind; sessionId?: string; machineId: string;
            via: "ui" | "tool" | "harvest" | "extract"; userRequested?: boolean };
  status: "active" | "suggested" | "superseded" | "deleted";
  supersedes?: string[];
  noticeAt?: string; seenAt?: string;      // its change went live with a notice; you marked it as seen
  firstSavedAt: string;                    // first version written; carried through edits
  createdAt: string;                       // this version written
  updatedAt: string; hlc: string;          // bookkeeping: any write, including marking as seen
}
```

**Dates.** Every date is absolute (ISO, UTC) and means one thing. Screens show `firstSavedAt` ("saved") and, once edited, `createdAt` ("edited"), as a date and time in the reader's time zone. Lists sort and memories rank by `createdAt`. `updatedAt` moves on every write, so it is never shown or ranked by: it used to be, and marking 15 changes as seen made them all look saved a minute ago.

Replicated through the hub with tombstones for forgets ([topology.md](topology.md) §5.1, §9.4 below): every node has a copy of what belongs on it (§9.6) and resolves visibility locally, so everything works offline.

## 3. Control across agents: one pipeline, whichever agent

The agent never decides what's shared. Every write goes through the same bizzi pipeline, and every read comes from the same resolver; agent differences live only in thin projection adapters.

```
 WRITES                                                       READS
 agent calls memory_add / rule_add (MCP) ─┐                    session context (A, W, M, P)
 agent saves native memory → harvester  ──┼─▶ policy ─▶ active │        │
 transcript extraction (cheap model)    ──┤    engine   or     │   resolver (§2.2)
 you, in the UI / CLI                   ──┘  (your     suggested│        │
                                             settings)   │      │  ┌─────┴──────────────┐
                                                         ▼      │  inject rules + digest │ bizzi-memory MCP
                                              replicate to all nodes  (per-agent adapter) │ search/add/history
```

### 3.1 Acceptance policy (a user setting)

What goes live immediately vs. becomes a suggestion waiting for your OK is configurable per source and target scope. The default asks one thing: was it your idea? What you asked for goes live with an undo; a rule an agent came up with waits.

| Source → target scope | session / workspace | project | machine | global |
|---|---|---|---|---|
| You (UI/CLI) | live | live | live | live |
| Agent rule, `userRequested` ("you told me to always…") | live + notice (undo) | live + notice | live + notice | live + notice |
| Agent rule, unprompted | suggested | suggested | suggested | suggested |
| Agent memory, explicit save (`memory_add` or native) | live | live | live | suggested |
| Extracted from transcripts | suggested | suggested | suggested | suggested |

The global column is for changes to items that are already global. An agent can't save a new one there, and moving one there (`knowledge_promote`) is always a suggestion, whatever the preset (§3.3).

Presets for quick switching: **trusting** (everything live, prune later), **balanced** (the table above), **strict** (only you write live). Overridable per project.

### 3.2 Review UX

**Where:** suggestions are on the Now page and pinned at the top of Knowledge › Library, the same cards with the same buttons; answering in one clears both. They come from every online machine, whichever is selected, and each card names its machine when there are several (`state.knowledgeInbox`, `mergeInboxes`). An answer goes to the machine the item waits on. Machines that share knowledge hold copies of each other's items, so the machine that wrote one has the say: if it no longer lists the item, it was answered. Suggestions count in the Now badge with everything else that waits on you. The Knowledge list itself shows one machine's live items; its machine picker says which.

Batched cards, one per finished session ("3 suggested memories, 1 rule"); accept / edit scope / reject, in bulk; no push notifications for knowledge. 

**Changes.** "Live + notice" items are already in effect, so they never sit above things that need you. They have their own tab, Knowledge › Changes (`#/knowledge/changes`, `knowledge.changes`), and the Now page has one line at the bottom linking there while some are unseen. They don't count toward the Now or Knowledge badge. A row opens in place with the full text (an edit is compared word by word with the version it replaced), Edit, Undo and the session it came from. **Mark all as seen** clears the count; seen changes stay listed and undoable for 30 days (`SEEN_CHANGES_DAYS`). An edit stands for the versions it replaced: only the newest is listed, Undo steps back one version, and marking it as seen covers the whole chain. A machine on an older version lists only its unseen changes.

### 3.3 Scope of agent writes (the default is a user setting)

- **Who decides:** the agent picks the scope on each save, from the guidance in the tool description (`SCOPE_GUIDE`: "workspace = only this directory on this machine; …; prefer the narrowest scope that holds"). Nothing else classifies it.
- **The machine is the boundary** (2026-12-20): the write tools offer machine, project, workspace and session, never global (`AGENT_WRITE_LEVELS`). Global used to be offered for "you, in every project", so agents sent personal preferences and work-machine rules there alike. Preferences now go to machine scope. Only you widen something, in the knowledge editor or by accepting an agent's `knowledge_promote`. Agents still see and search global and tag items, and can correct them in place. Existing global items stay as they are.
- When the agent omits it: the user setting decides, default **workspace** (the narrowest scope that outlives the session; it was `project` until 2026-12-11, and nothing sets project ids yet).
- An older default of `global` counts as `machine`.
- Optional: a cheap model reclassifies (e.g. absolute paths → workspace; personal style → machine) and flags its change on the card.

### 3.3a On/off (user settings: every machine, and per machine)

Two switches turn off everything bizzi adds to agent sessions: the rules, the memory digest, the machine card, and the bizzi-memory and bizzi-agents MCP servers (with their notes). A session gets these only when both switches are on.

- **Every machine:** `UserPrefs.sessionExtras` (default on). It lives with the user's prefs, on the hub when there is one. The hub sends it to each node when the node links and whenever it changes (`prefs.set`, only this key), and the node keeps the last value it got, so the switch holds while the hub is away and reaches machines added later. A node without a hub uses its own prefs.
- **This machine:** `KnowledgeSettings.enabled` (default on). Off also stops Claude harvest on that machine; switching back on runs the start-up harvest to catch up.

The node core applies both in one place (`composePrepareStart`, which merges the start hooks): while either is off, a session keeps what its agent needs to run (env, a container launcher) and gets no prompt text and no bizzi MCP servers. The store, the Knowledge page and the methods keep working. It applies when an agent starts or resumes, since that's when injection happens.

### 3.4 Native memory (a user setting, per agent)

Native stores are per agent and per machine, so sharing between Claude and Codex in the same workspace requires bizzi to sit in the middle:

- **Mirror (default):** native memory stays on; the harvester imports what each agent saves natively (one-way, deduped by content hash + provenance) and pushes it through the policy engine. The other agents receive it via injection/MCP.
  - Claude auto-memory is per repo per machine → imported at **project** scope by default, or **workspace** scope if it references local paths. Never wider than the repo it came from (earlier versions widened memories mentioning paths outside the repo to machine scope, so one repo's notes reached every project on the machine; harvest moves those back). Sharing across projects is an explicit promotion.
  - Codex memories are user-wide → imported as **suggested** at machine scope, or at project scope when they clearly reference the project.
- **bizzi-only:** sessions bizzi launches get native memory disabled where possible; the bizzi store is the single source.
- **Ignore:** native memory on, not imported.

bizzi never writes into native memory directories (that would loop).

## 4. Delivery: launch mode and ambient mode

### 4.1 Launch mode (sessions bizzi starts)

The adapter injects at launch; nothing is written to the repo:

| | Claude (SDK) | Codex (app-server) | OpenCode (serve) | agy (ACP) |
|---|---|---|---|---|
| rules + memory digest | `systemPrompt.append` | per-session instructions config override | `instructions` → generated file | `_meta.antigravity.systemPrompt.append` on `session/new` / `session/resume` |
| bizzi-memory MCP | `mcpServers` | `-c mcp_servers.bizzi…` | config | ACP `mcpServers` (stdio; bizzi-agents over HTTP) |
| skills (`.agents/skills`) | symlink into `.claude/skills/` (excluded) | native | native | native |

agy in terminal mode (its TUI) gets neither: its launch flags take no instructions or MCP servers. Use a structured agy session when it should see bizzi's rules and tools.

### 4.2 Ambient mode (opt-in): agent sessions bizzi didn't start

Your plain `claude` in a terminal, the Codex IDE extension, the Antigravity GUI, in any directory. This is how bizzi "straddles" directories and other ADE sessions:

- **Directory → context:** the node maps a cwd to a workspace by longest registered path prefix (worktrees resolve to their main workspace). Unregistered directories get global + machine items only, plus an offer to register them.
- **Reads:**
  - bizzi registers its MCP server once in each agent's **user-level** config (`~/.claude.json`, `~/.codex/config.toml`, `opencode.json`, agy settings) as a managed entry. The server resolves scope from the process cwd / MCP roots on each call.
  - Rules are projected into files those agents read: global rules into managed blocks in user-level instruction files; project/workspace rules into local-only files.
- **Writes:** MCP calls and native-memory harvest go through the same policy engine. (Transcripts of ambient sessions aren't in bizzi's event log until one is resumed in bizzi, which imports its history: spec §4 "Resuming the agent's own conversations".)

**File projection rules (both modes):**

1. Only touch user-level files inside a managed block:
   ```md
   <!-- bizzi:begin (managed; edits inside are overwritten) -->
   …
   <!-- bizzi:end -->
   ```
2. Never dirty a repo: generated files go in paths listed in `.git/info/exclude` (local-only ignore).
3. **Never create a `CLAUDE.md` or `CLAUDE.local.md` where only `AGENTS.md` exists**: Claude would then stop reading `AGENTS.md`. For Claude, project and workspace rules go through launch injection, or (ambient) a file imported from an existing `CLAUDE.md`, or the MCP server's instructions.
4. If a repo has both `CLAUDE.md` and `AGENTS.md`, warn and offer to add `@AGENTS.md` to `CLAUDE.md`.

## 5. bizzi-memory MCP server

Runs on every node (stdio for local agents), backed by the local replica, so it works offline.

| Tool | Purpose |
|---|---|
| `memory_search(query, scope?)` | ranked search (FTS5; embeddings later) across visible scopes |
| `memory_add(title, body, kind, scope?, appliesTo?)` | save a memory, then the policy engine decides |
| `rule_add(title, body, scope, appliesTo?, userRequested)` | propose a rule |
| `knowledge_update(id, …)` / `knowledge_forget(id)` | edit or retire an item (creates `supersedes` / tombstone); on a pending suggestion the same session made, amend or withdraw it without review |
| `knowledge_list(type?, scope?, kind?, tags?, status?, mine?, offset?, limit?)` | browse visible rules and memories, newest first, trimmed bodies, paged; includes suggestions this session or its agent proposed |
| `rules_in_effect()` | the rules applying to this session, from the same resolver as injection, general → specific, with ids |
| `knowledge_get(id)` | one item in full, with its version history (`supersedes` both ways) |
| `knowledge_promote(id, scope, userRequested?, dryRun?)` | move an item to a wider scope (e.g. workspace → project) as a new version, through the acceptance policy |
| `history_search(query, scope?, role?, sessionId?, offset?, limit?)` | full-text search over this project's past sessions on this machine (prompts and replies, any agent), best match first, with session id, title, seq, time and a snippet |
| `handoff_brief(sessionId)` | a compact brief of any session in this project: what it was asked, what it did (files changed, PRs mentioned), where it ended, what is still open |

The server's instructions tell agents when to save, and which scope means what.

**Session history** (built 2026-11-27). `history_search` and `handoff_brief` read session history, which lives in core's event store (`node.db`), not in the knowledge replica.
- **Index.** `history` holds one row per user prompt (`turn.started` / `turn.steered`, except turns bizzi sent itself: `auto`, `agent`, or text starting with `[bizzi]`) and per top-level assistant reply (`message.completed`, not subagent text), capped at 20 000 characters. Images aren't indexed; file inputs are indexed as `[file path]`. `history_fts` is an external-content FTS5 table over it (`porter unicode61 remove_diacritics 2`), kept in step by triggers. `Store.insertEvent` adds rows as events are appended, and deleting a session drops them with its events. Node 26's `node:sqlite` has FTS5; without it the same rows are matched as substrings, newest first, and results say `fullText: false`.
- **Backfill.** When the store opens and meta `history.indexed` isn't the current version, one scan of `events` filtered to those three types fills `history` in a transaction. On a 24.6 MB `node.db` (21 000 events) that indexed 631 rows in about 20 ms, grew the file by about 0.5 MB, and a search took about 1 ms. Bumping the version rebuilds the index.
- **Queries.** Words are ANDed. `"quoted phrases"`, `word*` prefixes and `OR` work, and every term is quoted before it reaches `MATCH`, so user text can't be a syntax error. Ranking is bm25, newest first on ties, and snippets mark matches with `[ ]`.
- **Seam.** Node methods `history.search` (`query`, `workspaceId` with its worktrees, `projectId`, `sessionId`, `role`, `limit`, `offset`) and `history.brief` (`sessionId`) serve clients. The bizzi-memory server is a stdio process with no node connection, so it uses a loopback route on the bizzi-agents listener instead: `POST /history { method: 'search' | 'brief', params }`. The route takes its own per-session bearer token, separate from the MCP one, minted at each agent start and revoked when the session ends or is removed. bizzi hands the URL and token to the server in `BIZZI_HISTORY_URL` / `BIZZI_HISTORY_TOKEN` (the spec's `env`, never argv). Without them, as with an older bizzi or `--no-agents-mcp`, both tools say they're unavailable.
- **Scope.** The node scopes each call from the caller's session (`History.searchFor` / `briefFor`). The default `project` scope covers the caller's repo workspace (the one a worktree was made from) with every worktree, plus every workspace on this node with the same `projectId`. `workspace` covers only the caller's own workspace and, for a repo, its worktrees. `handoff_brief` refuses sessions outside the project with `not_found`.
- **Brief.** `handoff_brief` reuses `session_read`'s summariser (`Orchestrator.summarize`: turns, tools, changed files, stop reason) and adds the first prompt and the last five later ones, PRs mentioned (GitHub pull URLs, or `#n` from "PR #n" / `gh pr … n` when no URL covers it, from prompts, replies, tool titles and output), the branch, the last reply, and what's open: pending approvals and questions, a budget stop, or the heuristic for a last reply that asks the user something. It comes as structured data plus markdown text, without a transcript.
- **Left.** Other machines: history is per node, and nothing is searched through the hub yet. No embeddings; tool output isn't indexed.

What a session can reach: reads never leave the scopes the session sees (the same scope test as resolution). Besides live items, a session sees the pending suggestions it made and those made by other sessions of the same agent kind, so it can tell a proposal is already waiting (or duplicates a live rule) before making it again. It can amend or withdraw only its own; another session's suggestion is refused with a `conflict` that says so, and other agents' suggestions are not visible. `knowledge_get` also reads earlier versions in visible scopes, so an agent can follow an id from its prompt to the current version. `knowledge_promote` writes a new version at the wider scope that supersedes the old one once live; when the policy wants review it waits in the inbox and the old item stays live. An identical item already at the target is reported instead of duplicated. Decision: there are no accept, reject or approve tools. Approving suggestions is the user's, in the inbox.

## 6. Other shared layers

| Layer | Canonical | Notes |
|---|---|---|
| Instructions committed with the repo | `AGENTS.md` | team-shared via git; bizzi reads it but doesn't own it |
| Personal/scoped rules | bizzi store (§2) | never committed unless you "promote to AGENTS.md" |
| Skills | `.agents/skills/` + a bizzi user library | projected per §4 |
| MCP servers | bizzi config at global / machine / project scope, secrets from per-machine env profiles | injected at launch; ambient via managed entries |
| Roles / subagents | bizzi role definitions | generated into `.claude/agents/`, `.codex/agents/`, `.opencode/agent/` (excluded) |

## 7. Consolidation

A periodic job (cheap model) merges duplicates, marks superseded items, flags rules that contradict each other in the same scope, and keeps digests sharp. Every change is an item update with `supersedes`, so it's auditable and reversible.

## 8. Claude-first iteration (2026-11-11)

Scope for now: **Claude first, OpenCode second** (to discuss), Codex and agy off. Decisions:

1. **`AGENTS.md` is native.** A workspace's root `AGENTS.md` reaches every agent without bizzi; nested ones are picked up as agents work in those directories. bizzi never copies `AGENTS.md` into its store.
   - Claude Code (docs, checked 2026-11-11): the fallback is **project-level only**: `AGENTS.md` in the working directory and its parents when there's no `CLAUDE.md`; a subdirectory's `AGENTS.md` loads when Claude reads a file there, unless that directory has a `CLAUDE.md`, `.claude/CLAUDE.md` or `CLAUDE.local.md`. `@path` imports inside `AGENTS.md` are expanded. Setting: `/config` → Project instructions (`claude-md-or-agents-md` default, `claude-md-and-agents-md`, `claude-md`, `managed-only`).
   - **Unverified for the Agent SDK**, which is what bizzi uses: the SDK docs cover `CLAUDE.md` through `settingSources` but don't mention the `AGENTS.md` fallback. Spike §11.6.
   - Auto-memory is loaded by the SDK regardless of `settingSources`.
2. **Claude memories are observed, not converted.**
   - Claude already reads its own auto-memory natively (the adapter starts sessions with `settingSources: ['user', 'project', 'local']`), so bizzi adds nothing for Claude.
   - The harvester mirrors each Claude memory into the bizzi store **as a memory** (never a rule suggestion), so other agents get it through the digest and `memory_search`. Under the balanced preset these are live at project scope: no inbox items.
   - Harvest runs when a workspace is added, on node start, and on a watch of the memory directory (so memories from a plain `claude` in a terminal aren't missed), not only when a bizzi Claude session ends.
   - Claude sessions don't get Claude-harvested memories from the same machine in their digest (they'd see them twice).
   - **"Add to AGENTS.md…"** (one-time, explicit): pick memories, preview the diff to the workspace's `AGENTS.md` (appended under a heading you choose), write. bizzi never commits; the picked memories get a `promoted` tag so they aren't offered again.

**Built (2026-11-25):**

- **Harvest triggers.** The knowledge extension (`@bizzi/services`) harvests Claude auto-memory for every workspace of the node on start (catching up on what changed while it was down), when a workspace is added (`workspace.created`), when a Claude session ends (as before), and on a watch of each workspace's memory directory (`MemoryDirWatcher` in `@bizzi/knowledge`). A memory directory usually doesn't exist until Claude's first memory there, so a missing one is watched through its deepest existing ancestor, never above `~/.claude`; when it appears it is watched itself and harvested. A slow re-check (60 s) covers directories that appeared without an event. Options: `watch`, `watchDebounceMs` (1 s), `watchRearmMs`.
- **Memories, live, no inbox.** Harvest already wrote memories only (never rules) through the `agentMemory` policy row, so under balanced they're live at project scope (workspace scope when they mention local paths) and make no inbox cards. Tested.
- **No double delivery.** `buildKnowledgeDigest` drops memories that `isNativeToSession`: harvested from Claude, on the session's machine, from the session's workspace, when the session is Claude. Decision: matching on the workspace, not just the machine as written above, because Claude only loads the memory directory of its own working directory; a memory harvested from another clone of the same project on the same machine is new to it and stays in the digest. Other agents, and Claude on other machines, get every memory. `memory_search` still returns them (on demand, not injected). `includeNative: true` turns the filter off.
- **Add to AGENTS.md.** `knowledge.promote.preview { workspaceId, ids, heading? }` returns the unified diff, the file path, a `baseHash` and skipped items; `knowledge.promote { …, baseHash? }` appends, tags the items `promoted` (a plain tag change, so provenance stays and it replicates) and returns the path. Both run on the workspace's machine (the hub routes by `workspaceId`). The UI has an "AGENTS.md…" button on the Knowledge page: pick a workspace and memories (active, reaching that workspace, not yet promoted; most specific scope first), set the heading, preview the diff, write. Decisions:
  - Append only: the user's text is never rewritten. Bullets go under `## <heading>`; when the file already ends with that section (an earlier promotion), they join it instead of repeating the heading. A heading elsewhere in the file isn't reused, to keep the change a single trailing hunk.
  - Format: `- **Title**: body`, multi-line bodies indented under the bullet. Default heading "Notes from bizzi memory".
  - A missing `AGENTS.md` is created. If the workspace has a `CLAUDE.md` (or `.claude/CLAUDE.md`) that doesn't import `@AGENTS.md`, the preview warns that Claude won't read the file (§4.2 rule 4); bizzi doesn't edit `CLAUDE.md` itself.
  - The preview's `baseHash` makes the write fail with `conflict` if the file changed in between.
  - The node accepts any active item it can see from the workspace (rules too, for §10 later); the UI offers memories only, as specified.
  - Promoted memories stay live and stay in digests (the file and the digest may repeat them); "not offered again" is the only effect of the tag.
- **AGENTS.md stays native.** Nothing reads `AGENTS.md` into the store: the harvester only reads the auto-memory directory. The Agent SDK fallback (§11.6) has a codeword test behind `BIZZI_LIVE=1` (`packages/adapter-claude/test/live.test.ts`); it hasn't been run yet.
- **Left:** run the §11.6 live test and record the result; OpenCode (second in line) gets nothing Claude-specific here; Codex and agy still receive launch-mode injection as before (this iteration didn't turn it off: the decision above is about where work goes, and removing a working feature wasn't needed for it). The memory directory is derived from the workspace path, as before; if Claude shares one directory across a repo's worktrees, a worktree workspace's own directory simply never appears.

## 9. Machine and global rules

Rules above the project level, which only bizzi can provide because native instruction files are per machine and per agent.

Example: the laptop has production access (kube contexts, VPN, prod credentials), and production investigations always happen there. The mac mini has a GUI (Xcode, simulators, headed browsers) and will never have production access. Some rules hold everywhere ("never push to main without asking").

### 9.1 Scopes

| Scope | Applies to | Example |
|---|---|---|
| `global` | every machine, every project | "Never add AI attribution to commits." |
| `tag` | every machine with that tag | `prod-access`: "Prod clusters: read-only kubectl, always pass `--context`." |
| `machine` | one machine, every project | mac-mini: "Use the iPhone 17 simulator for UI checks; take screenshots of what you build." |
| `project`, `workspace`, `session` | as before (§2.1) | |

- **Tags** are user-set labels on a machine (`MachineInfo.tags`), set with `machine.set { tags?, description? }` from the machine page. A tag is lowercase letters, digits, `.`, `_` and `-` (at most 64 characters, at most 32 per machine). The node stores them and they survive restarts. The machine page suggests tags from facts (`gui` when headful, `always-on`), but a tag like `prod-access` is yours to set: bizzi can't detect it.
- **Who writes tag items:** only you (Knowledge page, `knowledge.add` with `scope: { level: 'tag', tag }`). Agents see tag rules and memories but can't write at that scope, because a machine can have several tags and the agent can't know which one you mean. For the acceptance policy, `tag` uses the `global` row.
- **Machine × project** ("on the mac mini, in acme, use the iPhone 17 simulator") is a `workspace` rule: a workspace is one project on one machine.
- Order of injection, general first: global → tag → machine → project → workspace → session, with the existing line that more specific scopes override. Tag rules are grouped by tag name.
- **Built (2026-11-11):** the `tag` scope in the store (schema v2 adds `machine_tag`; older databases migrate on open), visibility from the machine's tags (passed to the bizzi-memory MCP server as `--machine-tag`), `machine.set`, the tag picker in the knowledge editor, and tags and description on the machine page. Tags are read when a session starts, so a running session keeps the tags it started with.

### 9.2 Machine card (generated, not a rule)

Every session gets a short generated block about where it runs, built from facts the node already has: machine name, OS, GUI or headless, always-on, tags, and the user's one-paragraph machine description (a free-text field on the machine page, at most 2000 characters). This answers "where am I?" without the user writing a rule, and keeps it current when facts change.

Built: `renderMachineCard` in `@bizzi/knowledge` puts it first in the launch-mode digest (`## This machine`, before the rules). It says "always on" only when the node reports it. The node never detects whether a machine sleeps (`alwaysOn` is false unless set), so the card doesn't claim that it does.

### 9.2a Workspace directory (later)

The machine card says where a session runs, but not where the user's other work is. An agent asked about a sibling project ("check how the api repo calls the model server") has to look for it, often with `find ~` or `grep -r ~`. That's slow, and on a Mac it walks into Desktop, Documents, Downloads, Music and the Photos library, so macOS shows a privacy prompt for each, repeated for every search. bizzi already knows the answer: the sidebar lists each machine's workspaces with their paths.

- **What:** a generated list in the machine card, one line per workspace on this machine: name, path, and `git` or `dir`. For example: `api: ~/repo/api (git)`. Optionally, the other machines' workspaces from the hub's index as `machine: name → path`, so "acme runs on the mac mini" doesn't need a search either.
- **Cheap by design:** names and paths only, about 10 tokens a line, so 15 workspaces cost about 150 tokens. Cap it (say 40 lines, most recently used first, then "and N more"). The rest come from a tool call.
- **Doesn't leak knowledge:** it lists where projects are and nothing from inside them. Rules, memories and history stay scoped as in §2.1, and a session in one workspace still can't read another workspace's memories. A workspace can be left out of the list (a per-workspace setting), and the list follows the on/off switch (§3.3a).
- **Doesn't forbid searching:** agents can still search the home folder when that's what the user wants. The list only means they rarely need to.

### 9.3 Capabilities: what a machine is for

"No production access" on the mac mini isn't a restriction to enforce; it's a fact about the machine, like "has a GUI". Facts decide **where work goes**; rules decide **how work is done** once it's there.

- A machine's capabilities are its tags plus its description: `gui`, `always-on`, `gpu` (suggested from facts) and ones only you know (`prod-access`). The mac mini simply doesn't have `prod-access`.
- **Routing preferences** live on the user, not on a session: "production investigations → the machine tagged `prod-access`", "UI work and screenshots → `gui`", "long test runs → `always-on`". They're used by one-pane mode ([spec.md](spec.md) §11.2) and, later, by cross-machine helpers (spec §12.4).
- The machine card (§9.2) tells an agent what its machine is for, so an agent on the mac mini asked for a prod investigation can say "that belongs on the laptop" instead of trying.
- **Built (2026-11-25):** routing preferences as `RoutingRule`s (words or phrases → a machine tag, a machine or a workspace, optionally an agent), kept by the hub (or the node in local mode) rather than in the knowledge store, since they steer routing rather than an agent; edited on the one-pane Ask page; `route.rules.get` / `route.rules.set`. How they apply: spec §11.2 "Built (2026-11-25)". Not used by cross-machine helpers yet.

### 9.4 Replication (built 2026-11-11)

Every node has its own knowledge store; the hub replicates it, so a global rule written on the laptop reaches the mac mini.

- **The hub drives it over each node link**, as the client it already is there:
  - `knowledge.sync.pull { since, limit }` returns the node's items changed after the HLC `since`, oldest first, tombstones included, plus the store's `storeId`.
  - `knowledge.sync.push { items }` merges items from other machines; last writer by HLC wins (`applyRemote`), and the node recomputes the content hash rather than trusting it. Invalid records are skipped and logged, so one bad record can't stall the rest.
- **The hub keeps a copy** (`knowledge_items` in `hub.db`): each item at its newest clock, plus `rseq`, the hub's own arrival order. Nodes are fed by `rseq`, not HLC, so an item that reaches the hub late with an old clock still goes out to everyone. Per machine, the hub stores the newest HLC it pulled, the last `rseq` it pushed and the store id.
- **When it runs:** pull and push when a node links; a pull on every `knowledge.changed` the node emits; a push to every other linked node when a pull brought something new. Work is serialized per link. A version is never pushed back to the machine it came from.
- **Offline:** a node works from its local copy, and its store is its outbox. Edits made while it's offline are pulled when it reconnects. Edits made elsewhere wait in the hub's copy until it reconnects.
- **Replaced store:** a new `storeId` (fresh data dir, restored backup) makes the hub pull everything from the node and push everything to it, the node's own old items included.
- **Each node gets what belongs on it** (§9.6). The hub keeps every item; with knowledge isolation off, every node gets every item too and visibility scopes them at read time.
- Not replicated: the acceptance policy and other store settings, and harvest bookkeeping. Both stay per node.
- An older node without `knowledge.sync.*` answers `unsupported`; the hub leaves it alone.

### 9.6 Isolation and machine groups (built 2026-12-11)

One person's machines aren't one pool: a work laptop and personal machines on the same hub shouldn't see each other's knowledge, in either direction. Ids already keep scoped items apart (a workspace is a random `w_…` id on one machine, so two workspaces with the same name on two machines never match), but `global` items applied everywhere, and every node stored every other node's items.

- **`UserPrefs.knowledgeIsolation`** (unset = on): knowledge stays on the machine that wrote it. A machine holds and sees its own items, `global` and `project` items written on machines in its group, `tag` items (the user's, applied by tag), machine items written elsewhere for it, and `global` items the user shared with every machine. Off: every machine gets everything, as before.
- **`UserPrefs.machineGroups`**: user-made sets of machines that share their global knowledge (e.g. compy + the laptop at home, apart from the work laptop). A machine is in at most one group. None by default.
- **Shared with every machine:** the reserved tag `bizzi:all-machines` on a `global` item, set only from the knowledge editor ("Share with every machine"). Agent writes can't add or remove `bizzi:` tags; an agent's edit keeps the ones the item had.
- **Home:** the machine a `machine` item names, else the one that wrote the version (`source.machineId`). `knowledgeBelongsOn` in `@bizzi/protocol` is the one rule both sides use.
- **Hub:** keeps every item; pushes each node only what belongs on it. The prefs live with the hub's prefs and go to each node on link (before knowledge sync starts) and on change, like `sessionExtras`; a change to isolation or groups resends from the start of the hub's log, filtered by the new reach.
- **Node:** on start and whenever the prefs change, drops what doesn't belong on it from its own store (a hard delete without a tombstone or a clock tick, so nothing replicates and the hub keeps its copy). It also refuses incoming items that don't belong, so an older hub that sends everything doesn't undo it. It never drops what it wrote.
- **Agents:** the default write scope is `workspace` and the widest is `machine` (§3.3), so nothing an agent saves applies on another machine, except `project` items where the project is shared (a group, or isolation off).
- **Older nodes** ignore the prefs; the hub still filters what it pushes them, and they drop other machines' items once they update.

### 9.5 Delivery

- **Launch mode** (sessions bizzi starts): global, tag, machine and narrower items, plus the machine card, injected via `systemPrompt.append`. Built.
- **Native sessions** (plain `claude` in a terminal; opt-in): project global + tag + machine rules into a managed block (§4.2) in the machine's user-level instruction file, so they apply outside bizzi too. The file is **`~/.claude/CLAUDE.md`**: Claude reads it, and OpenCode uses it as its global file when there's no `~/.config/opencode/AGENTS.md`. `~/.claude/AGENTS.md` isn't a documented user-level file for Claude (checked 2026-11-11), so bizzi doesn't rely on it. The user's own text outside the block is never touched.
- **Where you author:** global and tag rules on the Knowledge page; machine rules and the machine description on the machine page.

## 10. Team (later)

`team` scope; project rules and memories shared with members; personal ones stay personal; team-scope writes always go to review by a maintainer. Promote a personal project rule to team or to `AGENTS.md` with one action.

## 11. Spikes

1. Claude via the SDK: `systemPrompt.append` + injected MCP + skills symlink; what auto-memory files look like for the harvester.
2. Codex: per-session instruction + MCP injection without touching `~/.codex` (`-c` overrides vs a `CODEX_HOME` overlay).
3. Ambient MCP: does each agent spawn user-level MCP servers with the project cwd, or send MCP roots, so scope resolution works?
4. agy: answered for structured sessions (2026-11-30): instructions through `_meta.antigravity.systemPrompt.append` and MCP through ACP `mcpServers`, both checked live (`smoke:live agy`). Open for terminal mode: `.agents/rules/*.md` pickup or `--settings`.
5. Adoption: how often each agent calls `memory_search` / `memory_add` unprompted, and which tool-description wording works best.
6. Claude Agent SDK: with `settingSources: ['user', 'project', 'local']`, does a session load the project `AGENTS.md` fallback (no `CLAUDE.md`) and nested `sub/AGENTS.md` on read? Codeword test, `BIZZI_LIVE=1`. **To verify:** the test is written (`live: AGENTS.md fallback without CLAUDE.md, root and nested` in `packages/adapter-claude/test/live.test.ts`, 2026-11-25) but not run yet. It logs `agents.md spike: {root, nested, …}`; record the answer and the Claude Code version here.
7. OpenCode: does it expand `@path` imports in `~/.claude/CLAUDE.md` (e.g. `@RTK.md`) when it uses that file as its global fallback?
