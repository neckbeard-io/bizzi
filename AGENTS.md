# bizzi — agent & contributor guide

bizzi is a self-hosted agentic development environment that drives existing coding agents (Claude Code, Codex, OpenCode, agy) on your machines, reachable from any device. Design docs live in `docs/` — read `docs/spec.md` first, then `docs/tech-choices.md`. `docs/usage.md` covers context, per-login usage, budgets and widgets. `docs/updates.md` covers ADE updates, restarts and resume. `docs/pipelines.md` covers pipelines (stages, gates) and the watcher design. `docs/theming.md` covers themes. `docs/releasing.md` covers branches, release channels, the release workflow and the desktop self-updater. `docs/fleet-updates.md` covers updating every machine on a hub (tracks, fast builds, the hub as update server). `docs/landscape.md` covers comparable projects (Rex, Herdr) and the ideas backlog taken from them; check it before designing terminal status, agent-to-agent tools or multi-machine features.

## Layout

```
packages/
  protocol/          @bizzi/protocol      wire protocol + internal adapter contract (types only + tiny helpers)
  core/              @bizzi/core          node role: sessions, event store, client-protocol server
  adapter-claude/    @bizzi/adapter-claude    Claude Agent SDK adapter
  adapter-codex/     @bizzi/adapter-codex     `codex app-server` JSON-RPC adapter
  adapter-opencode/  @bizzi/adapter-opencode  `opencode serve` adapter
  adapter-acp/       @bizzi/adapter-acp       ACP agents over stdio (`agy acp`), official ACP SDK
  adapter-api/       @bizzi/adapter-api       plain model APIs (Anthropic, OpenAI-compatible): `api` chat agent + utility completions
  pty/               @bizzi/pty           node-pty terminal host + terminal-mode adapter (agy, shell, any TUI)
  knowledge/         @bizzi/knowledge     rules + memory store, resolver, policy, MCP server
  orchestration/     @bizzi/orchestration bizzi-agents MCP tools for agent-to-agent helpers (loopback HTTP)
  routing/           @bizzi/routing       one-pane routing: explicit tokens + option-logit classifier (route.suggest)
  containers/        @bizzi/containers    container workspaces: docker exec launcher, lifecycle, devcontainer.json (container.*)
  updater/           @bizzi/updater       bizzi-updater compose sidecar: image updates through the Docker socket (+ its client)
  provision/         @bizzi/provision     ADE detection, install/login recipes
  services/          @bizzi/services      node extensions: provisioning, secrets, login, knowledge methods
  hub/               @bizzi/hub           hub role: relay, replica, routing, device pairing/auth; node→hub link
  client/            @bizzi/client        protocol client + normalized store (no UI deps)
  ui/                @bizzi/ui            React app shared by every client
apps/
  cli/               @bizzi/cli           `bizzi serve [--connect]`, `bizzi hub serve`, `bizzi pair`, `bizzi status`
  desktop/           @bizzi/desktop       Electron shell
  mobile/            @bizzi/mobile        Capacitor shell (phones, client only)
deploy/                                   Dockerfiles, docker-compose.yml, proxy examples
scripts/                                  dev-desktop, smoke tests (smoke:hub, smoke:v12, smoke:live), gen-schema, fleet-publish, release/ (version, notes, desktop builds, fleet bundle)
```

## Conventions (Node packages)

- **Node ≥ 26, ESM only, TypeScript run directly by Node** (type stripping). No build step for Node packages.
  - Only erasable TS syntax: no `enum`, no `namespace`, no constructor parameter properties, no decorators. `tsconfig.base.json` enforces `erasableSyntaxOnly`.
  - Relative imports use the `.ts` extension: `import { x } from './x.ts'`.
  - Type-only imports use `import type`.
- Each package's `package.json` has `"type": "module"`, `"exports"` pointing at `./src/index.ts`, and scripts `typecheck` (`tsc -p .`) and `test` (`node --test`).
- Tests: built-in `node:test` + `node:assert/strict`, files in `test/*.test.ts`. Tests must pass offline without agent logins; live tests against real agents are gated behind `BIZZI_LIVE=1`.
- Storage: `node:sqlite` (`DatabaseSync`).
- Keep dependencies few and mainstream. Never vendor secrets; never write outside the repo or the data dir you're given.
- Errors crossing the protocol use `BizziError` from `@bizzi/protocol` with an `ErrorCode`.
- Logging: the `Logger` interface from `@bizzi/protocol` (structured, level + message + fields); no bare `console.log` in library code.

## Contracts

- **Wire protocol:** `packages/protocol/src/{envelope,methods,events,model,capabilities}.ts`. Changing it affects every package; keep changes additive. After a change run `npm run schema` and commit `docs/protocol.schema.json` (the published JSON Schema; `npm run check` fails when it is stale).
- **Adapter contract:** `packages/protocol/src/adapter.ts`. The core owns `seq`/`ts` and turn bookkeeping; adapters only emit `SessionEventBody` values.
- **Hub contract:** `packages/protocol/src/hub.ts` (HTTP pairing/auth, node link). The node link reuses the client protocol with roles flipped: the node dials out, the hub acts as a client.
- **Node extensions:** `NodeExtension` in `@bizzi/core` lets packages such as `@bizzi/services` own groups of methods (`agent.*`, `knowledge.*`).
- **CLI ↔ desktop contract:** `bizzi serve` prints exactly one JSON line `{"event":"ready",...}` to stdout when listening (see `ServeReady` in `packages/protocol/src/model.ts`).

## Tooling notes

- Don't drive the Playwright MCP tools in this environment (extension mode blocks). **Check UI changes headlessly with the desktop smoke mode; never open a visible test build unless the user asks for one.** `npm run build:ui`, then `BIZZI_SMOKE_MS=4000 BIZZI_SMOKE_ROUTE=/settings BIZZI_SMOKE_EVAL='document.body.innerText.includes("Appearance")' BIZZI_SMOKE_OUT=<dir> npm run dev -w @bizzi/desktop`. A smoke run is headless: the page renders offscreen, with no window, Dock icon or focus change, so it doesn't disturb the user, and several can run at once. It opens the route, waits until the page has settled that long after its last load, runs the check (an expression, awaited; a throw or `false` fails it), and writes `smoke.png` (read it to see the page) and `smoke.json` (`ok`, the check's value, page text, console errors, core state) to `<dir>` (default: the data dir). It exits 1 when the check fails. Also: `BIZZI_SMOKE_SIZE=1440x900`, and `BIZZI_UI_URL=…` for the Vite dev server. To watch a test build without it taking focus, launch it with `BIZZI_BACKGROUND=1`: it opens behind the app you're in, with no Dock icon (the menu bar bee brings it forward).
- **A test build is not the installed app.** The bizzi in `/Applications` (or `~/.local/share/bizzi`), put there by `scripts/install.sh`, is the one used day to day: never build into it, copy over it, quit it or update it. Anything run from this checkout (`npm run dev -w @bizzi/desktop`, `npm run dev:desktop`, a packaged build in `apps/desktop/release`) is a test build and keeps apart on its own: data in `.bizzi-dev/data`, Electron profile in `.bizzi-dev/electron`, secrets under the `bizzi-dev` keychain service, widgets in `.bizzi-dev/widgets`, no `bizzi://` registration and no self-update (`testBuildFor` in `apps/desktop/src/core/runtime.ts`). It never attaches to the installed app's core. It also looks different and stays out of your way: its Dock and window icon carry a red TEST ribbon (`assets/icon-test.png`, from `npm run icons -w @bizzi/desktop`), its menu bar bee says "test", dev runs are named "bizzi test", and its window opens behind the app you're in instead of taking focus. Explicit `BIZZI_DATA_DIR` / `BIZZI_USER_DATA_DIR` still win; `BIZZI_TEST_BUILD=0` opts out. To try the real install path, install into a scratch folder: `bash scripts/install.sh --dir <tmp> --no-launch`. The one exception: `npm run install:local` builds this checkout and swaps it into the installed app (quit, replace, relaunch) without CI; when to run it is in [Workflow for agents](#workflow-for-agents). See [docs/releasing.md](docs/releasing.md#installing-a-local-build).
- Fresh clone: `npm run setup` (strict install + fetches the Electron binary, which Electron 45 otherwise downloads on first use). `npm run check` = typecheck + schema check + tests + UI build. `npm run smoke:hub` and `npm run smoke:v12` run a real hub and node offline (fake adapters) in a few seconds. Install scripts are allow-listed in the root `package.json` (`allowScripts`); CI fails on unreviewed ones. See CONTRIBUTING.md.

## Workflow for agents

Every change, from start to finish:

0. **Check for overlap first.** Several sessions often get quick prompts about the same thing. Before investigating, look at `sessions_overview` (bizzi-agents tools) for a session already on the same feature, file or PR, and at `gh pr list --base dev` plus `git log origin/dev -10` for work just merged. If one covers it, say so and point to it instead of starting over; build on merged work rather than redoing it.
1. Cut a branch from `origin/dev` in its own worktree: `git worktree add ../bizzi-<topic> -b <type>/<topic> origin/dev`, then `npm run setup` there.
2. Make the change, run `npm run check`, commit, push, `gh pr create --base dev`. Check UI and desktop changes with a test build (the headless smoke mode above), never by installing the branch: only code merged to `dev` goes into installed copies.
3. `gh pr checks <n> --watch`, then `gh pr merge <n> --squash` once green. Auto-merge is disabled on the repo, so `--auto` fails.
4. After the merge, ship it from the latest `origin/dev`, not your branch, so you never drop work another session already merged: `git fetch origin && git checkout --detach origin/dev && npm run setup && npm run fleet:publish`, in your own worktree (don't make another checkout for it). This publishes a fast build to the hub, and every machine on the **Dev, fast** track (Settings › Fleet) moves onto it within seconds, this one included. **Helpers skip this step:** in a fan-out, the session that started the helpers publishes once, at a checkpoint when a meaningful batch has merged (`fleet:publish` skips itself in a helper session, where bizzi sets `BIZZI_PARENT_SESSION_ID`). It also skips when nothing the app runs changed since the last publish from this machine (docs, tests, CI, deploy, release scripts). Every publish restarts the cores on Dev, fast and cuts off their running turns, so don't publish for nothing; `--force` overrides both checks.
   Use `npm run install:local` instead (same checks, this machine only) when fast builds can't carry the change or can't reach this machine: the change is in the desktop shell (`apps/desktop/src` main process or preload; fast builds carry only the core and the ui, and the shell follows with the CI dev release about 10 minutes later), this machine isn't on the hub's publishers list (`fleet:publish` says so), or there is no hub.
5. Delete the remote branch with `git push origin --delete <branch>`, then remove your worktree with `git worktree remove ../bizzi-<topic>`. You can do this right after the publish or install: `install:local` copies the built app out of the checkout before it swaps it in. Every worktree holds about 2 GB of `node_modules` and builds, so never leave one behind.

Gotchas:
- **Don't use `gh pr merge --delete-branch`.** It merges, then fails to check out `dev` locally (the main clone has it), and leaves the branch behind.
- **Never pipe `gh pr checks` or `gh pr merge` into the next step** (`… | tail -5 && …`): the pipe returns `tail`'s exit status, so a failed check or merge carries on. Before deleting a branch, check that `gh pr view <n> --json state` says `MERGED`; deleting the head branch of an open PR closes it for good.
- **Restarting bizzi is fine.** An install cuts off running turns and background work, in your session and others, and bizzi continues them with a "[bizzi] bizzi restarted…" message listing what stopped. Don't hold back an install because sessions are busy. If you're the one cut off, check what already got done and re-run what you still need.
- **Several agents work in this repo at once.** Work only in your own branch and worktree. Never commit, stash, reset or delete another session's files, branches or worktrees (other `../bizzi-*` worktrees belong to other sessions).

## Branches and releases

- **Every change goes on a branch off `dev` and through a PR against `dev`,** however small: code, docs, chores and agent-guidance edits alike. `dev` reaches `main` through a promotion PR; never merge feature branches into `main`.
- **Never push to `dev` or `main` directly.** A push to `dev` publishes a `vX.Y.Z-dev.N` pre-release that every Dev-channel install offers to update to, and CI runs on the PR, not on `dev`.
- **A merge into `main` publishes the stable `vX.Y.Z`** from the closed `## vX.Y.Z — <date>` section of `CHANGELOG.md`; the release fails without it. Docs-only changes publish nothing.
- **Never bump `version` in a `package.json`.** Builds stamp the version in.
- **Release asset names are a contract with installed copies** (`assetSuffix` in `apps/desktop/src/update/github.ts`). Don't rename them casually.

Channels, promotion, manual runs, local builds, the updater and signing: [docs/releasing.md](docs/releasing.md).

## Changelog

Every user-visible change adds a line under `## Unreleased` in `CHANGELOG.md`, under `### Added`, `### Changed`, `### Fixed` or `### Removed`, in the same PR as the change. Dev release notes are exactly those lines, so write them for someone using bizzi: what they can now do or what stopped going wrong, one line each, no internals. Refactors, tests, CI and docs get no line.

## Commits

Conventional Commits for commit messages and PR titles (`feat(ui): …`, `fix(core): …`, `docs: …`, `chore: …`): imperative, lowercase subject. Commit with the identity configured in the clone and never override it. No AI/tool attribution lines or trailers.
