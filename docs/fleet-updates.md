# bizzi — fleet updates through the hub (draft 2)

Status: ideation. Companion docs: [releasing.md](releasing.md) (channels, CI releases, the desktop
self-updater), [updates.md](updates.md) (draining, restarts, resuming sessions),
[topology.md](topology.md) (install kinds, hub and nodes).

## 1. Problem

Today every install updates on its own, from GitHub, on its own schedule:

| Install | How it updates today |
|---|---|
| desktop (macOS, Linux, Windows) | self-updater polls GitHub releases; `npm run install:local` on the one Mac that has the checkout |
| host (`install.sh --node`) | re-run `install.sh` by hand |
| container node, hub | edit `BIZZI_TAG`, `docker compose pull && up -d` by hand |
| phone (Android) | download the APK by hand (the ui now follows the hub, §6.4) |
| browser | follows the hub it's served from |

So development is tied to one machine (the only one `install:local` serves), a change reaches the
rest of the fleet only through a CI release about 10 minutes after the merge, and the hosts that aren't
desktop apps drift (compy's hub and node sat on `0.1.2-dev.22` while desktops were on `0.2.x`).
`install:local` used to put unmerged branch code on the installed app; the agent workflow now installs only after the merge.

Goals:

1. **Develop on any machine.** Any machine with a checkout can put a merged change on the fleet,
   without waiting for CI.
2. **One action updates everything**: every desktop, host, container node, the hub and the phones.
3. **The hub delivers.** Machines fetch updates from the hub over their existing authenticated link,
   not each from GitHub.
4. **Only merged code.** Nothing reaches an installed copy (desktop, host, container, hub, phone)
   before it is on `dev`.
5. **Safe**: drains and resumes like any restart (updates.md), tries one machine first, rolls back on
   its own when a new build doesn't come up.

Non-goals: changing GitHub releases for installs that aren't on a hub, iOS, and auto-updating agents
(handled per agent in updates.md).

## 2. Key observation: an update is three layers, and only one needs per-platform builds

| Layer | What | Platform-specific? | Share of code commits (Nov 20 – Dec 7) |
|---|---|---|---|
| **core** | `packages/*` (minus ui), `apps/cli`, production `node_modules`, Node runtime | only `node_modules` and Node, and both can be assembled on any machine (below) | ~1/3 |
| **ui** | `packages/ui/dist` | no | ~1/2 |
| **shell** | the Electron app (`apps/desktop` main + preload), the Android APK | yes: per-platform packaging and signing | ~1/6 |

The core needs no build step (Node runs the TypeScript), and every native dependency ships as a
prebuilt optional package with no install script (`@lydell/node-pty-<os>-<cpu>`; the Claude Agent SDK
binaries are left out anyway). So **any machine can assemble the core for every platform**: copy the
sources, `npm ci --omit=dev --os=<os> --cpu=<cpu>` into a staging dir, add the official Node build for
that platform (as `apps/desktop/scripts/stage.ts` already downloads and checksums). The ui layer is the
same everywhere. Only the shell needs CI or the platform itself (§6.1).

The desktop already keeps the core apart from the app: it runs the core from `~/.bizzi/core/<core id>/`
and restarts it only when the core id changes (releasing.md, "The self-updater"). Fleet updates build on
that: **most updates swap the core and/or ui layer and never touch the app.**

## 3. Builds

### 3.1 The bundle

A build is a **bundle**: a manifest plus layer artifacts, content-addressed.

```jsonc
// manifest.json
{
  "version": "0.2.1-dev.7",                     // CI; a fast build is "0.2.1-fast.<commit>" (§3.2)
  "commit": "a220b09",                          // always a commit on origin/dev
  "provenance": { "source": "ci" | "fast", "machine": "m_…", "device": "d_…", "builtAt": "…" },
  "protocol": "1.x",                            // wire protocol it speaks (additive, as today)
  "shellApi": 7,                                // the shell API the ui and core need at least (§6.1)
  "image": 3,                                   // the container image level the core needs at least (§6.3)
  "layers": {
    "ui":   { "id": "sha256:…", "size": 0 },
    "core": { "src": "sha256:…",                // platform-independent sources
              "deps": { "darwin-arm64": "sha256:…", "linux-x64": "sha256:…", "linux-arm64": "sha256:…", "win32-x64": "sha256:…" },
              "node": { "version": "24.x", "darwin-arm64": "sha256:…", … } },
    "shell": { "darwin-arm64": "sha256:…", "linux-x64": "…", "android": "…" }   // CI builds only
  },
  "signature": "…"                              // Ed25519: the publishing device's key, or the hub's for CI
}
```

Layers are content-addressed, so a ui-only change uploads one small tarball, `deps` is reused until
`package-lock.json` changes, and Node is reused until the Node version changes. The machine's core id
becomes `hash(src, deps, node)`, as today's core id is a hash of the core and its runtime.

### 3.2 Two sources, both from `origin/dev`

- **CI releases** (every machine): `release.yml` also publishes `manifest.json` and the layer tarballs
  as release assets. The hub polls GitHub releases once for the whole fleet, verifies them against
  `SHA256SUMS.txt`, mirrors them, and rolls them out by each machine's channel (Stable or Dev). These
  are the only builds that carry shell layers.
- **Fast builds** (`npm run fleet:publish`, only machines that opted in, §5): core and ui layers for
  the newest `origin/dev`, seconds after a merge instead of ~10 minutes. It refuses to run unless the
  tree is clean and `HEAD` is the current `origin/dev` commit, so only merged code goes out. It builds
  ui, packs the core sources, assembles `deps` for each platform the fleet has (the hub says which),
  signs the manifest with this machine's device key, uploads only the layers the hub doesn't already
  have, and starts the rollout. Any machine with a checkout can run it, which is what "develop on any
  machine" needs.

When CI's release of the same commit arrives, the hub matches it by `commit`: layers with the same hash
are already in place, so machines on fast builds only pick up what's new (normally just the shell) and
their version becomes the CI one (`0.2.1-dev.7`).

The agent workflow changes accordingly: no install before the merge (already the rule: checks before
merging use test builds and the headless smoke mode), and the `install:local` after the merge
becomes `fleet:publish` from a clean `origin/dev`. `install:local` stays for trying a shell change on
this Mac and is never part of the everyday flow.

### 3.3 Built (2026-12-07): the bundle builder, release layers, `fleet:publish`

- **Builder**: `scripts/release/bundle.ts` (`npm run fleet:bundle -- --version <v>`) writes
  `dist/fleet/<version>/manifest.json` (unsigned) and `dist/fleet/<version>/blobs/<sha256 hex>`. Layers:
  `ui` (packages/ui/dist as `.tar.gz`), `src` (the core's git-tracked sources, the same file list
  stage.ts copies, from `scripts/release/core-layout.ts`), `deps` per platform (`npm ci --omit=dev
  --os --cpu [--libc=glibc] --ignore-scripts` in a scratch dir with only the package files, pruned as
  stage.ts prunes: no `@bizzi` links, `.bin` or Claude Agent SDK binaries; paths under `node_modules/`
  only, to extract over `src`), and `node` per platform. `src` doesn't carry the version: the applier
  stamps `manifest.version` into `apps/cli/package.json`, so a version-only build reuses every layer.
  The `src` + `deps` of a platform hold exactly the files of the desktop's staged core, and that tree
  starts on its own.
- **Node layers are the official nodejs.org archives, unchanged** (`node-v<v>-<os>-<arch>.tar.gz`,
  `-win-<arch>.zip`), so their hash is the one in SHASUMS256.txt. A hub that lacks one fetches it from
  nodejs.org (`nodeDistUrl` in `@bizzi/protocol`) and checks the hash; the applier takes `bin/node`
  (or `node.exe`) out of it. Version: `FLEET_NODE_VERSION` in `scripts/release/core-layout.ts`.
- **Determinism**: a small tar writer (`scripts/release/tar.ts`): sorted entries, fixed mtime,
  uid/gid 0, modes 0644/0755, gzip with no time and a fixed OS byte. gzip's output changes between
  Node releases (zlib updates; not between CPUs), and npm comes with Node too, so the builder
  compresses and runs `npm ci` with the official build of `FLEET_NODE_VERSION` (downloaded once into
  `.cache/node`), whatever Node the machine runs. Checked: a Mac on Node 26.0.0 and the Linux CI runner
  produce identical hashes for every layer of the same commit. Bumping `FLEET_NODE_VERSION` changes
  every layer once. `deps` is cached in `.cache/fleet` by platform + lockHash + that version, so it is
  installed once per lockfile.
- **Release assets** (`release.yml` job `fleet`, then `scripts/release/fleet-release.ts` in the release
  job): `fleet-manifest.json` (with `layers.shell`: the macOS `.zip`, the AppImages, the Windows
  installer and the APK, each with its existing asset name as `file`) and `fleet-<sha256 hex>` for `ui`,
  `src` and every `deps`. All are in `SHA256SUMS.txt`. Existing asset names are unchanged.
- **Sizes** (Dec 2026, Node 26.13.1): ui 1.7 MB, src 0.8 MB, deps 8.4 MB per macOS/Linux platform
  and 10.5 MB per Windows one: about 57 MB more per release. The Node archives (35–60 MB each, about
  307 MB for all six) are not uploaded.
- **`npm run fleet:publish`** (`scripts/fleet-publish.ts`, flags `--dry-run`, `--platforms`, `--hub`,
  `--data-dir`): checks the tree, builds `<next X.Y.Z>-fast.<short commit>` for the platforms
  `machines.list` reports (`build.platform`; all when none does), signs with the machine's
  `<data dir>/hub-credential.json` key (Ed25519 over `manifestSigningBytes`, `sig` base64url, `keyId` the
  device id), calls `updates.publish`, PUTs each `missing` blob, then `updates.rollout` on `dev-fast`.
  It connects to `/ws` with the token from the usual challenge exchange, which the hub accepts only
  for a machine on its publishers list (§4, "Publishers"): an owner device adds it once with
  `updates.publishers.set`. Like install:local it skips (exit 0, `--force` overrides) in a helper session and
  when nothing the app runs changed since the last build this machine published (`<data dir>/fleet-publish.json`,
  compared with `affectsApp`): a publisher credential can't read `updates.list`, so the machine keeps its own
  record. Otherwise fleet:publish says so, and it says "doesn't support fleet updates
  yet" when `updates.*` or the blob route is missing. The hub reports Node archives as `missing` like
  any layer, so the first fast build per Node release uploads them (35–60 MB each); later ones don't.

## 4. The hub as update server

- **Store**: `<hub data>/updates/blobs/sha256-…` and `/updates/builds/<version>.json`, with a cap on
  disk use; it keeps the current target of each channel, the previous one, and whatever is pinned.
- **HTTP**: `GET /api/updates/blob/<hash>`, bearer token from the existing device/node auth. Machines
  download from the hub, never from each other or from GitHub.
- **Protocol** (additive):
  - `MachineInfo` gains `build: { version, commit, coreId, uiId, shellApi?, shellVersion?, image? }`, so
    the hub knows exactly what each machine runs.
  - `updates.publish` (manifest; blobs over HTTP), `updates.list`, `updates.rollout`, `updates.pause`,
    `updates.rollback`.
  - node side: `update.apply { manifest }` over the node link; the node answers with `update.progress`
    events (downloading, staged, draining, restarted, healthy, rolled-back, failed, needs-shell,
    needs-image).
- **UI**: a Fleet page on the hub: every machine and phone, what it runs, what's behind and why
  (pinned, offline, needs an app update, needs a new image, failed and rolled back). One
  **Update all**, per-machine **Update** and **Pin**, and **Roll back**.

**Built (2026-12-08): the update server.** Code: `packages/hub/src/fleet*.ts`, tests
`packages/hub/test/fleet-*.test.ts`.

- **Store**: blobs in `<hub data>/updates/blobs/<hex>`; builds, track targets (with the previous one),
  rollouts and the publishers list in `hub.db` (`fleet_*` tables). Cap `maxBytes` (CLI
  `BIZZI_FLEET_MAX_GB`, default 10 GiB). Pruning never drops a track's target or previous target, the
  build of a running rollout, a pinned machine's version (`pinnedVersion`, else what it runs) or a build
  younger than an hour; orphan blobs go first, then the oldest other builds, keeping layers still shared.
- **HTTP**: `GET|HEAD /api/updates/blob/<hex>` for any paired device or node. `PUT` for publishers only,
  and only for a layer of a build already published (`updates.publish` first); streamed to a temp file,
  hashed on the way, renamed into place only if hash and size match (400 on mismatch, 413 over the size).
- **Methods**: `updates.list` (also `previous`, `publishers`, `hubKey`), `updates.publish` (fast builds
  only; Ed25519 over `manifestSigningBytes`, `keyId` = the caller's device id, checked with its stored
  key; `commit` must be on `dev` per the GitHub compare API, cached; republishing the same build is a
  no-op), `updates.rollout` (also `canary`), `updates.pause`, `updates.rollback`, `updates.approve`, and
  `updates.publishers.set` (owner devices). `update.apply` / `update.status` from a client are refused.
- **Publishers**: owner devices, plus the node credential of a machine on the publishers list. That
  credential gets onto `/ws` for exactly `machines.list`, `updates.publish`, `updates.rollout` (fast
  builds on `dev-fast`) and the blob `PUT`; everything else, `subscribe` included, is refused, and
  taking the machine off the list cuts an open connection off at the next call.
- **CI mirror** (CLI default on; `BIZZI_FLEET_MIRROR=0`, `BIZZI_FLEET_MIRROR_MINUTES`, `BIZZI_FLEET_REPO`,
  `GITHUB_TOKEN`): one poll for the fleet. The newest pre-release and release that carry
  `fleet-manifest.json` (or `manifest.json`): every asset must match `SHA256SUMS.txt`; layers are
  `fleet-<hex>`, shells their own asset names (mirrored only for platforms whose desktop app is in the
  fleet), Node archives from nodejs.org checked against `SHASUMS256.txt` (only the fleet's platforms; others
  are fetched when a machine needs one). The manifest is signed with the hub's key
  (`<hub data>/updates/hub-key.json`, `keyId` = the hub's machine id) and becomes the target of `dev` or
  `stable`; a `dev` release of the commit `dev-fast` is on becomes that track's target too.

## 5. Rollout

Each machine has two settings, on its machine page and the Fleet page (`MachineUpdatePrefs`):

| Track | Gets | For |
|---|---|---|
| **Stable** | CI stable releases | default |
| **Dev** | every CI dev release (~10 min after a merge) | trying what's coming |

| When to update | Does | For |
|---|---|---|
| **Ask first** (`ask`) | an update pill under the sidebar header ("Update ready on \<machine> · Update now"), on every client of the hub; the machine updates once someone clicks it (`updates.approve`), at its next safe point. **Later** hides the pill until the next version | default |
| **Fast** (`now`) | restarts onto each update at the next safe point without asking. On **Dev** it also takes the fast builds of every merge (core + ui within seconds; the shell from the CI release that follows) | people developing bizzi on bizzi |
| **Pinned** | stays put | |

Fast and the track are independent: Stable + Fast means stable releases with no prompt. The hub keeps
`dev-fast` as the rollout track of fast builds, and a machine is on it when it is on Dev with Fast
(`effectiveTrack`); prefs that still say `dev-fast` (older clients) are stored as Dev + Fast. Rollouts on
`dev` reach Dev + Fast machines too, except the mirror's own rollout of a CI dev build that is older than
their last fast build (GitHub's compare API decides); a CI dev build at or after it also becomes the
`dev-fast` target. A Dev + Fast machine that links catches up to whichever of the two targets was set last.

**Never backwards on its own.** A rollout skips a machine already on a newer build ("runs a newer build"),
and a machine that links never catches up to an older target. Newer is SemVer precedence
(`isNewerBuild`); a fast or local build is only ordered by its `X.Y.Z`. Only a rollback, or a rollout a person
starts from the Fleet page (`RolloutInfo.downgrade`), moves machines back. A machine that reaches the
rollout's version some other way (an app update, a new container image) counts as done.
An older rollout that is still going skips a machine whose track has since moved on to another build
("its track moved on to …"); a Dev + Fast machine follows whichever of `dev-fast` and `dev` was set last. A
machine that took a rollout's build and later runs something else gets it again when it links. The CI release
of the commit a fast build already brought has the same core (`fleetCoreId`): the update client renames the
running core to the release (its `build.json`, then `MachineInfo.build`) and answers `healthy` without a
restart, so the hub and the desktop app's updater see the release. When the release also has a ui the
desktop app doesn't show yet, the client downloads that and has the app switch to it, still without a restart.

Order of a rollout:

1. **Canary**: the publisher's machine first (for CI builds, the first machine on that track to come
   online, or one the user picks). It must come back healthy (§5.1) before anything else moves.
2. **The rest of the track.**
3. **The hub last**, once every node on the track it can reach is healthy. Nodes and clients reconnect
   on their own. The protocol stays additive, so an older node works with a newer hub, and the other
   way round, while the rollout runs. The hub's own track is Stable or Dev, never fast.
4. **Offline machines** pick up their track's target when they next link.

A machine applies an update the way a core restart works today: download and verify every layer,
stage it next to the running one, drain at a safe point (no restart mid-turn), start the new core,
continue cut-off turns ("[bizzi] bizzi restarted…").

### 5.1 Health and rollback

A new core is healthy once it listens, has linked to the hub, and reports the expected `build` within
60 s. If not, the node (or the desktop app, for its own core) goes back to the previous core dir, which
it keeps, and reports `rolled-back` with the new core's last log lines. A failed canary stops the
rollout. **Roll back** on the Fleet page makes the previous build the target and runs the same rollout.

**Built (2026-12-08): the rollout engine** (`packages/hub/src/fleet.ts`). A rollout takes the machines on
its track (`MachineInfo.update.track`, default stable); `pinned` ones and those already on the build are
`skipped`, offline ones stay `queued`. The canary is the one passed in, else the publisher's machine for a
fast build, else the first online machine (mode `now` before `ask`). It gets `update.apply { manifest,
signer }` over the node link (`signer`: the key the signature verifies with, the publishing device's or the
hub's). It is confirmed once it reports `healthy` **and** its `MachineInfo.build.version` is the build's;
`failed` or `rolled-back` fails the rollout; `skipped` (e.g. `update.apply` answered `unsupported`) passes
the canary on to the next machine. Then the rest, two at a time (`concurrency`). Mode `ask` shows
`waiting` until `updates.approve`. A machine sent an update that doesn't come back healthy within 15 min
(`stepTimeoutMs`) counts as failed. The rollout is `done` when every machine is finished or offline; an
offline machine, or one that joins the track later, gets the target when it next links. A new rollout on a
track supersedes a running one. The hub's own step is recorded on `RolloutInfo.hub` (`queued`, "pending")
and not performed yet. Nodes report `update.progress` on their global channel; the hub folds it in and
emits `rollout.updated` (download progress at most once a second) and `updates.changed`.

**Built (2026-12-08): the update client**, the node's side (`packages/hub/src/update-client.ts`, wired in
`apps/cli/src/serve.ts`; per-kind staging in `packages/core/src/fleet/`; tests
`packages/hub/test/update-client.test.ts`, `packages/core/test/fleet-install.test.ts`,
`apps/desktop/test/switch.test.ts`).

- **Who may ask.** The link client hands `update.apply` / `update.status` to the update client and never to
  `node.dispatch`; the hub refuses to relay them from clients, so on the node link they come from the hub
  itself. Locally, `update.status` answers and `update.apply` is refused. A node without the client (older
  cores, `bizzi serve` without a hub) answers `unsupported`.
- **Accepting** (answered at once with `{ state }`): `validateManifest`, then `signer.keyId ===
  signature.keyId` and `verifyManifest` (else `unauthorized`, and the status says `failed`). An install that
  can't switch cores answers `unsupported` with why (a desktop app older than this, a host `bizzi serve` that
  isn't `install.sh --node` under systemd, a container without the supervisor). Already on the version:
  `healthy`, "already runs it". No deps or Node for the machine's platform: `failed`. A container below
  `manifest.image`: `needs-image`; `bizzi serve` asks bizzi-updater (`requestImageUpdate { minImageLevel }`)
  to pull a newer image and recreate the containers when it's configured, and the message says what
  happened or the command to run by hand. A
  desktop below `manifest.shellApi`: the core updates, the ui doesn't, and the final state is `needs-shell`
  instead of `healthy`. A second `update.apply` for another version replaces one still downloading; once
  draining it answers `conflict`.
- **Downloading** `src`, `deps[platform]`, `node.dists[platform]` (and `ui` where it will be activated) from
  `GET <hub>/api/updates/blob/<hex>` with the link's node token (`HubLink.token()`), streamed to
  `<dataDir>/updates/blobs/<hex>` with size and sha256 checked; a mismatch fails the update and keeps
  nothing. Layers already there are reused, so deps and Node download once per lockfile and Node release;
  layers the new build doesn't use are dropped. A core id already staged skips the core layers. Progress
  (`downloading { done, total }`) at most once a second.
- **Staging** (`assembleCore`): `src`, then `deps`, into `<id>/core/`; `bin/node` (or `node.exe` from the
  Windows zip) into `<id>/node/`; the version stamped into `apps/cli/package.json`; `build.json`
  `{ version, commit, source }` and `core-id`; and `node_modules/@bizzi/*` linked to the workspace packages
  (junctions on Windows), so every launcher runs `apps/cli/src/main.ts` with or without the workspaces hook.
  The id is `fleetCoreId`: the first 16 hex of sha256 over the src, deps and node hashes. Extraction refuses
  absolute paths, `..`, symlinks that leave the tree and writes through them.
- **Restarting.** `staged`, then it waits up to 7 min for a moment with no turn running, still accepting
  messages (a turn waiting for the user's answer doesn't count: it continues after the restart), makes the
  new core the next to start (`installer.switchTo`), drains for at most 5 s (no message is accepted then; the
  refusal carries `restarting: true` and clients send it again), reports `restarting`, and shuts
  down as for SIGTERM but exits 75 (`CORE_SWITCH_EXIT_CODE`). Turns the drain cut off continue on the new
  core as after any restart.
- **Health.** The state is kept in `<dataDir>/updates/client.json`, so `update.status` answers across the
  restart. A new core that runs the version waits for the hub link (its hello carries `MachineInfo.build`)
  until 60 s after its start: then `healthy` (the installer drops the trial and old cores). Otherwise it
  reports `rolled-back` ("not linked to the hub within 60 s") and goes back: a supervised core removes its
  own `.complete` and exits 75, so its supervisor falls back to `previous`; a host core points `current`
  back. A previous core that comes back after a fallback reports `rolled-back` with the supervisor's
  `lastFailure` (reason and output) or, on a host, the journal tail. Events written by a core that never
  linked reach the hub through the next one, which shares the event log.
- **The desktop ui** (`packages/core/src/fleet/ui-layer.ts`, `DesktopUiLayers`): unless the build is
  core-only (`needs-shell`), the client downloads `layers.ui` too and stages it with the core, in the app's
  layout under `<dataDir>/ui/<id>/`. Once the new core is linked it writes `ui/request.json` and waits up to
  30 s for `ui/state.json`. A ui that doesn't load is the app's to fall back from; the update still ends
  `healthy`, with the reason in its message (or "shows when the app next opens" when no app took the request).
- **Not yet:** re-sending the build to a container once bizzi-updater has recreated it on a new enough image
  (the hub keeps `needs-image` as final), the hub updating itself, Android.

## 6. Per install kind

### 6.1 Desktop (macOS, Linux, Windows) and the shell

- **core**: fetched from the hub and written to `~/.bizzi/core/<id>/`; the app restarts the core as it
  does after an app update. The app itself doesn't restart. When the app then updates to that same build
  (version and commit), it keeps the core that runs instead of restarting onto its own copy of it.
- **ui**: the app serves `app://bizzi` from `~/.bizzi/ui/<ui id>/` when the active build has one,
  falling back to the ui inside the bundle. The window moves onto the new ui with a reload that keeps
  the route and drafts.
- **shell**: from CI releases only, through the hub, installed by today's per-method installers
  (`apps/desktop/src/update/install.ts`) fed from the hub instead of GitHub.

**Why CI is enough for the shell.** Only merged code goes out, and every `dev` merge produces a CI
release with every platform's shell anyway, about 10 minutes later. A fast build gets core and ui to the
fleet at once; the shell follows with that release. Building shells on other machines (a Linux machine
packaging the AppImage, a Windows machine the installer) would save those 10 minutes for the ~1/6 of
changes that touch the shell, at the cost of signing keys and toolchains on every builder. Not worth it.

**The shell API level** keeps a machine whose shell hasn't caught up working. The shell exposes an
integer `shellApi` on `window.bizzi`, bumped when preload or IPC changes in a way the ui or core
relies on. Rules:

- The ui feature-detects the bridge (as it already does: `window.bizzi?.onConnection?.(…)`) and keeps
  working, with that feature missing, on shells up to N levels older.
- A build sets `shellApi` above a machine's shell only when that can't be done. Then the machine takes
  the core layer (the core doesn't depend on the shell) but keeps its current ui, and shows **needs an
  app update** until the CI release brings the shell.
- Shell changes need a CI build to try on a Mac before merging: `install:local` (this Mac only) or a
  test build.

**Keeping the shell thin**, so fewer changes need a shell at all. Recent shell commits were mostly:

| Kind | Examples | Plan |
|---|---|---|
| menu entries for new ui features | Find in Session, Go to, tabs, close session with ⌘W, group by state, hotkeys | the ui sends its menu (labels, accelerators, command ids) over one IPC call; the shell renders it. New entries become ui changes |
| window chrome | traffic lights in the header row, tab strip | the ui reports the layout (`setChrome` already exists); keep the main process generic |
| the core manager | hand over to a new core, keep the core across quits | moves into the fleet updater once, then rarely changes |
| the bridge (preload/IPC) | move the window onto a restarted core, hub list, logging | genuine shell changes; bump `shellApi` when the ui depends on them |
| the updater | clear earlier downloads, install methods | becomes the hub-fed updater (phase 2) |

With menus and chrome driven by the ui, most of that ~1/6 becomes ui changes that a fast build delivers.

**Built (2026-12-07): the ui-driven menu and `shellApi` 1.** The ui sends its menu entries with
`window.bizzi.setMenu(menu)` (renderer → main `bizzi:menu`, fire and forget). `menu` fills sections of the
shell's frame, `{ file?, edit?, view?, go?, help?: entry[] }`, where an entry is
`{ label, command | route, accelerator?, registerAccelerator?, enabled?, checked? }` or
`{ type: 'separator' }`. Main validates it (`parseUiMenu`, `apps/desktop/src/shared/menu.ts`: command ids,
`#/…` routes, accelerator syntax, size limits; the shell's own keys such as ⇧⌘W or ⌘C stay the shell's) and
rebuilds the menu. A click on a `route` entry opens it (`bizzi:navigate`); on a `command` entry it sends the
id back (`bizzi:command`), which the preload re-dispatches as a `bizzi:command` window event. The shell keeps
the app menu (About, Check for Updates, Settings, Hide, Quit), the Edit roles, reload/zoom/full screen,
Back/Forward, Close Window, the Window menu and Help's own items. Until the page sends its entries, and for
older uis that never do, it shows a built-in copy (`DEFAULT_UI_MENU`) whose commands are the six every ui
keeps handling; a full page load resets to it. The ui's entries live in `packages/ui/src/lib/appMenu.ts`.
`window.bizzi.shellApi` is `SHELL_API` in `apps/desktop/src/shared/ipc.ts` (1: `setMenu`). Window chrome
(`setChrome` reporting the layout) is not done yet.

**Built (2026-12-08): serving a downloaded ui layer.** The core's update client stages a build's ui here
and asks for it through `ui/request.json` (§5.1). Code: `apps/desktop/src/ui-layer/` (`store.ts` and `tar.ts`, both Electron-free;
`host.ts`, the window side), wired in `main/index.ts`; tests in `apps/desktop/test/ui-layer.test.ts`.

- **Layout** under `<dataDir>/ui/` (test builds: their own data dir): `<id>/` holds the layer's files,
  `<id>/.complete` (`{ shellApi, stagedAt }`) is written last, `<id>.tmp-*` is staging in progress.
  `<id>` is the sha256 of the layer's `.tar.gz` (`layers.ui.hash` without `sha256:`), and staging checks
  the file against it. `state.json` is `{ current, previous, appVersion?, lastFailure, updatedAt }`,
  where `current`/`previous` are `{ id, shellApi }` (null: the bundled ui) and
  `lastFailure` is `{ id, reason, at }`.
- **API** (`UiLayerApi`, the `uiHost` object in `main/index.ts`): `stageUi(id, tarPath, { shellApi })`
  extracts into a temp dir (paths outside the dir, links and devices are refused), requires
  `index.html`, writes `.complete` and renames the dir into place. `activateUi(id)` switches and reloads
  the window. `revertUi()` goes back to `previous`, or the bundled ui. `pruneUis()` keeps current and
  previous. `activeUiId()` and `state()` read the state. Errors are `UiLayerError` with a `code`:
  `bad-id`, `hash-mismatch`, `invalid-layer`, `not-staged` or `needs-shell`. A ui whose `shellApi` is above
  `SHELL_API` is never activated.
- **From another process** (say, an update client in the core): write `ui/request.json`
  (`{ "action": "activate", "id": … }` or `{ "action": "revert" }`) to a temp file and rename it into
  place. The app watches the dir, consumes the file, and the outcome shows in `state.json`.
  `apps/desktop/scripts/ui-layer.ts` does all of this by hand (`stage`, `activate`, `request`, `state`).
- **Held while the app updates itself.** In Fast mode a CI build brings a new app right after the core. A ui
  requested then isn't shown first (the reload would blank the window seconds before the app quits anyway):
  the app keeps it as `held: { id, version }` in `state.json`, and the core reports that the app brings it.
  The updated app drops it at launch. If the app's check, download or install fails, or 10 minutes pass, or
  the old version starts again, the held ui is shown after all (`UpdateController.appUpdateTo`, `onGiveUp`).
- **Serving.** `app://bizzi` reads the active dir on every request. The window moves with a reload of
  the same URL, so the hash route stays, and drafts stay because localStorage belongs to the
  `app://bizzi` origin whichever dir serves it. `BIZZI_UI_URL` and `BIZZI_UI_DIR` turn layers off.
- **Fallback.** Every load of a downloaded ui is on trial until the page calls `setMenu`, `setChrome` or
  `log` (every ui calls one as it starts). The page falls back to the bundled ui, and the window reloads,
  when the main frame fails to load, the renderer dies, or 20 s pass (`BIZZI_UI_READY_TIMEOUT_MS`). The
  reason goes into `lastFailure` and the log (`component: "ui-layer"`). A missing dir or `index.html`
  falls back at start-up or before the next load. An app update goes back to its own bundled ui (the
  state remembers the app version a ui was activated under), and that isn't counted as a failure.
- **Reported** as `uiId` in `desktop-build.json` (§4), rewritten when the active ui changes. With
  no layer active, the bundle's stamp stays. That stamp is `hashTree` of the dir, not the tarball's sha256,
  so a machine on its bundled ui never matches a manifest's `layers.ui.hash`, even for the same commit.

**Built (2026-12-08): the desktop app switches its core** (`apps/desktop/src/core/switch.ts`, `manager.ts`).
The app is the supervisor, with the container contract's files in `<dataDir>/core/` next to its own core
copies: a fleet core is staged as `<id>/{core,node,.complete}`, the core asks with `candidate.json` and exits
75, and the app keeps `state.json` (`current`, `previous`, `base`, `trial`, `lastFailure`, `lastSwitch`;
`current` null is the bundled core).

- **Handshake.** desktop-build.json gains `coreId` (the bundle's), `coreSwitch: 1` and `appPid`. Without
  `coreSwitch` (older apps) the core answers `unsupported`, so the hub skips the machine until the app is
  updated once. The core only exits to switch while `appPid` is alive; otherwise it leaves `candidate.json`
  and reports `staged` ("moves onto the update when it next opens"), and the relaunched app restarts onto it
  (its attach check compares the running core with `switcher.wanted()`).
- **Switching.** Exit 75 restarts at once, no backoff, onto `switcher.next()`; an attached core whose pid is
  gone is replaced at the next health poll. A candidate gets 60 s for its ready line; once ready it becomes
  `current` and the old one `previous`. One that fails to come up, or exits within 60 s, is recorded in
  `lastFailure` with the tail of core.log and the previous core starts again. A trial still open at a launch
  (the app quit mid-switch) counts as failed. A `current` without `.complete` (it gave itself up) falls back
  to `previous`, then to the bundled core.
- **App updates win.** `base` is the bundled core id the fleet core was taken under; an app update with
  another core drops the fleet core. A fleet core reports its own `build.json` (its core id differs from the
  app's `coreId`); the app's shell version and API level still come from the app. Pruning keeps `current`,
  `previous`, a pending candidate and temp dirs younger than an hour.
- **Not yet:** shells through the hub.

**Built (2026-12-10): the hub decides the app's version too.** On a hub that runs fleet updates
(`node.welcome` lists `fleet.updates`), the core keeps `<dataDir>/updates/policy.json` (`FleetPolicy`: the
machine's track, mode and pinned version, and the version and source its core runs), rewritten at each
welcome and whenever the machine's info changes; off such a hub it removes it. The app's GitHub updater
reads it at every check (and checks again when it changes): it then offers only the release of the CI
version the hub put on its core, when that is newer than the app, and nothing while the core runs a fast
build or the machine is pinned. **Ask first** shows the usual app update; **Fast** downloads and installs
it without asking. Settings › Updates shows the hub's track and mode in place of the channel picker.
Shells still download from GitHub; through the hub comes later.

### 6.2 Host (`install.sh --node`)

Same core and ui layers, written to `~/.local/share/bizzi-node/core/<id>/`. `bizzi-node` points at
the current one, and the node restarts itself through systemd (`systemctl --user restart` after
draining). No more re-running `install.sh`.

**Built (2026-12-08)** (`HostInstaller`, `packages/core/src/fleet/installers.ts`). Only for a core that runs
from `~/.local/share/bizzi-node` under its systemd service (`INVOCATION_ID`). Switching stages
`core/<id>/`, points `previous` at what `current` pointed at and `current` at `core/<id>`, writes `trial`,
and exits 75: the unit's `Restart=on-failure` starts `bizzi-node serve` again, now on the new core. The
`bizzi-node` wrapper counts starts in `trial` and, on the third start of a trial nobody confirmed, points
`current` back at `previous` (a core that crashes at start-up). A core that starts but doesn't link within
60 s points `current` back itself and exits 75. Once healthy, `trial` goes and only the cores `current` and
`previous` point at stay. The update rewrites an older install.sh wrapper (recognised by its marker line)
with the new one (`HOST_WRAPPER`, kept equal to install.sh by a test); re-running install.sh clears `trial`.

### 6.3 Container node and hub (first class)

**Decided (2026-12-10): containers update by image only.** A core swapped inside a container made the
image tag and the running version disagree. Now the update client hands every CI build to bizzi-updater
(`tag` = the release version) or answers `needs-image` with the `BIZZI_TAG=<version> docker compose pull
&& docker compose up -d` command; fast builds are `skipped` (they reach containers with the next CI
image). The images run the supervisor with overlays off (`BIZZI_CORE_OVERLAYS=1` turns them back on): it
always runs the image's core and drops a core an older image left in `/data/core`. The overlay design
below stays for reference.

Containers get the same updates, the same tracks and the same Fleet page controls as every other
install. Two parts:

- **The overlay (core and ui, no image pull).** The image's entrypoint is a small supervisor: it runs
  the core from `/data/core/current` when that exists and last came up healthy, else the core baked
  into the image. A fast or CI build writes its layers into the volume and the supervisor restarts the
  process inside the container after draining, so the container is never recreated. The hub container
  works the same way (it serves the ui layer it was updated with). The `deps` layer for
  `linux-<arch>` uses glibc, which the images already are.
- **Image updates (OS packages, the tools agents use).** The image has a level (`image` in the
  manifest), bumped when `Dockerfile.node` or `Dockerfile.hub` changes something the core relies on.
  When a build needs a newer image than a container runs, it is recreated from the CI release's image:
  - with **bizzi-updater**, an optional sidecar in `deploy/docker-compose.yml` with the Docker socket,
    the hub asks it to pull the image and recreate the containers. The compose file uses the track tag
    (`:latest` / `:dev`, not a pinned version) so a later `docker compose up` doesn't go back;
  - without it, the Fleet page shows **needs a new image** and the exact command to run.

Only bizzi-updater gets the Docker socket, never the node itself, so agents in the container stay
sandboxed.

**Built (2026-12-07): the supervisor, the switching contract and the image level.** Not wired into an
update flow yet; the update client calls the helper. Code: `packages/core/src/overlay/`
(`contract.ts`, `supervisor.ts`, `switch.ts`), tests in `packages/core/test/overlay.test.ts`.

- **Start.** `deploy/docker/entrypoint.sh` runs any `node … serve` command (node and hub) as
  `node /app/packages/core/src/overlay/supervisor.ts <command>`. The supervisor always runs from the
  image (`/app`), never from an overlay. `BIZZI_SUPERVISOR=0` runs the command directly, as before.
- **Layout** under `/data/core` (`BIZZI_CORE_ROOT`): `<id>/core/` is a core tree laid out like `/app`,
  `<id>/node/bin/node` is an optional Node runtime (without it the image's `node` runs), and
  `<id>/.complete` is written last. Ids are 8–64 lowercase hex characters, like the desktop's core ids.
  `current` is a symlink to the current dir, for people looking around; `state.json` is what counts.
- **Which core runs.** `state.json` `current` when that dir is complete and has the command's entry
  file, else `previous`, else the image's core. The command's working dir becomes `<id>/core`. The
  core gets `BIZZI_SUPERVISED=1`, `BIZZI_CORE_ROOT` and `BIZZI_CORE_ID` (`image` for the baked core).
- **Switching.** The core stages `<id>/` (`stageCore`: temp dir, then rename), writes
  `candidate.json` `{ core, requestedAt, reason? }` (`requestCoreSwitch`), drains, and exits with
  **75** (`CORE_SWITCH_EXIT_CODE`). Exit 75 without a candidate just restarts the same core. Any other
  exit drops a leftover `candidate.json`. A candidate found at start-up (the container stopped
  between the request and the restart) is honoured.
- **Health.** Every start gets **60 s** (`BIZZI_CORE_HEALTH_TIMEOUT` seconds) to answer
  `GET /healthz` with 2xx on the command's `--host`/`--port` (`127.0.0.1:7777`; `BIZZI_HEALTH_URL`
  overrides) while the process is alive. This is the local half of §5.1. Linking to the hub and
  reporting the expected `build` is for the update client to check.
- **Outcomes.** If the candidate is healthy, it becomes `current`, the old one becomes `previous`
  (`null` = image), and other dirs are pruned, along with `<id>.tmp-*` leftovers older than an hour.
  If it exits or isn't healthy in time, the supervisor sends SIGTERM, then SIGKILL after 15 s, starts
  `current` again, and records `lastFailure`. A `current` that fails at start-up falls back to
  `previous`, then to the image. A trial cut off by `docker stop` (or still marked in `state.json` at
  start-up) counts as failed and isn't retried. The image's core has nothing to fall back to, so it
  just restarts with a backoff (1 s doubling to 30 s).
- **`state.json`**, written only by the supervisor, atomically:
  `{ current, previous, trial: { core, startedAt } | null, lastFailure: { core, at, reason, exitCode,
  signal, output } | null, lastSwitch: { from, to, at } | null, updatedAt }`. `output` is the last
  60 lines the core printed. `readCoreState()` reads it for `update.progress` (`rolled-back`).
- **Signals.** SIGTERM/SIGINT are forwarded to the core (every time, so a second one hurries the
  drain) and supervision ends with the core's exit code. A core that exits on its own is restarted.
- **Image level.** `BIZZI_IMAGE_LEVEL=1` (env) and the label `io.github.neckbeard-io.bizzi.image-level`,
  set in `Dockerfile.node` and inherited by the hub image. Bump it when the image changes something a
  core relies on, including this contract.
- **Not yet:** the hub container's ui layer (the hub still serves `/app/ui`), reporting
  `state.json` in `MachineInfo`.

**Built (2026-12-08): bizzi-updater, for image updates.** Not wired into rollouts yet; the update client
calls the helper when a build's `image` is above `MachineInfo.build.image`. Code: `packages/updater`
(`@bizzi/updater`: Docker Engine API over the socket, registry lookups, recreate and rollback, HTTP server,
client), the `updater` service in `deploy/docker-compose.yml` (profile `updater`), and the helper in
`@bizzi/core` `imageUpdates.ts`. Setup and API: deploy/README.md "Image updates".

- **Sidecar.** Runs from the node image with the entrypoint `node /app/packages/updater/src/main.ts`, as
  root with `/var/run/docker.sock`, on the `internal` network only, port 7780. It needs
  `BIZZI_UPDATER_TOKEN` (32+ characters, compared in constant time, never logged) and finds its compose
  project from its own labels. It manages that project's `node` and `hub` services, in that order.
- **API.** `GET /v1/status`, `POST /v1/update { tag?, services?, minImageLevel?, healthTimeoutSec?, force? }`
  (202; the update runs in the background because the caller may be one of the containers it
  recreates), `GET /v1/updates/<id>`, `GET /healthz`. Types in `packages/updater/src/api.ts`.
- **Update.** Tag the running images `:bizzi-previous`, pull every image (refusing below `minImageLevel`)
  before touching anything, then per service: stop (compose's grace period), rename to
  `<name>_bizzi-previous`, create from the old config without what the old image contributed (env,
  labels, entrypoint, workdir, healthcheck…), keep anonymous volumes, connect every network, start, and
  wait for `healthy` (or 10 s running without a healthcheck). Success removes the old container. A
  failure keeps its last 60 lines, removes the new container, renames and starts the old one, points the
  tag back at the previous image, and leaves later services alone. `com.docker.compose.image` gets what
  compose would record (the image id, or the platform manifest digest on the containerd store), so a
  later `docker compose up -d` doesn't recreate the containers. On the containerd store an image whose tag
  moved can disappear while its container runs; then the new image stands in for the old one when
  telling apart the container's own env and labels, and the operation says so (`warnings`).
- **Fleet side.** `holdUpdaterEnv()` (called by `bizzi serve` and `bizzi hub serve`) takes
  `BIZZI_UPDATER_URL` and `BIZZI_UPDATER_TOKEN` out of the process environment so agents don't inherit
  them. `updaterStatus()`, `requestImageUpdate({ tag?, services?, minImageLevel? })` and
  `imageUpdateResult(id)` return `{ configured: false, command }` without an updater (the Fleet page's
  "needs a new image" shows `command`), `{ ok: false, status, error }` when it can't be reached or
  refuses, else its answer.
- **Not yet:** private registries (pull auth), updating the updater itself (it moves on the next
  `docker compose up -d`), and calling it from rollouts and the Fleet page.

**Built (2026-12-08): wired into the update client** (`ContainerInstaller`). A node under the supervisor
stages into `BIZZI_CORE_ROOT`, calls `requestCoreSwitch` and exits 75 after draining. The supervisor's
`/healthz` check is the local half; the core's own 60 s hub-link check is the rest: failing it, the core
removes its `.complete` and exits 75, and the supervisor falls back to `previous` or the image. A container
started with `BIZZI_SUPERVISOR=0` answers `unsupported`. Staged cores carry their own `node/bin/node` and
`node_modules/@bizzi` links. The hub container doesn't update itself yet.

### 6.4 Phones (Android)

- **ui**: the app downloads the ui layer from the hub and points its WebView at it (Capacitor's
  `WebView.setServerBasePath` / `persistServerBasePath`; built below), falling back to the bundled ui.
  The `shellApi` rules apply to the native bridge too.
- **shell**: the hub serves the APK from the newest CI release; the app offers to install it (Android
  asks for "install unknown apps" once, and every APK update needs a tap). Same signing key as today, so
  it installs over the old one.

**Built (2026-12-08): ui layers on Android and the native API level.** Not wired into an update flow
yet; the update client calls `window.bizziNative.ui`. Code: `apps/mobile/src/bridge/ui.ts` (the facade
and the "came up" signal) and `apps/mobile/android/app/src/main/java/dev/bizzi/app/` (`BizziUiPlugin`,
`UiLayerStore`, `UiLayerTar`, `BridgeInjector`, `MainActivity`). Tests: `apps/mobile/test/native.test.ts`
and `bundle.test.ts` (node), and `android/app/src/test/…/UiLayerStoreTest.java` (JUnit, run by the release
workflow's android job). Verified on an emulator (API 37): staging over HTTP, activation with the
route and localStorage kept, persistence across launches, the `shellApi` gate, revert, prune, and both
fallbacks below.

- **API**: `window.bizziNative.shellApi` (`NATIVE_API` in `src/bridge/bridge.ts` = `BizziUiPlugin.NATIVE_API`,
  1). On Android, `window.bizziNative.ui` has `stage({ id, url, headers?, shellApi })` (the plugin
  downloads, checks the sha256 and unpacks), `activate(id)`, `revert()`, `prune()` and `state()`. Rejections
  carry the desktop's codes, plus `download-failed` and `io`. iOS has `shellApi` but no `ui`.
- **Layout** under `<files>/ui/`, as on the desktop, with `state.properties` instead of `state.json` (adds
  `trial`). A layer is the plain `packages/ui/dist`, so staging adds the APK's own `native-bridge.js`
  and its `<script>` tag (`BridgeInjector`, a Java copy of `scripts/inject.ts`). The bridge in a staged ui
  is always the shell's own.
- **Pointing the WebView at it** (verified in Capacitor 8's source): while running,
  `bridge.getLocalServer().hostFiles(dir)` (or `hostAssets("public")` for the bundled ui) and a
  `webView.reload()`, which keeps the URL. For later launches, the `CapWebViewSettings/serverBasePath`
  preference, which the WebView plugin's `persistServerBasePath` writes and `Bridge` applies at start-up.
  `MainActivity` sets it in `BizziUiPlugin.prepareLaunch` before `super.onCreate`. Capacitor clears it by
  itself after an APK update, and the store also goes back to the bundled ui then.
- **Fallback**: after `#root` gets content, `native-bridge.js` calls the plugin's `ready()`. The bundled ui
  is served again, with the reason recorded, when a downloaded ui doesn't call `ready()` within 20 s of
  its page starting, when its renderer dies first, or when a newly activated ui's trial is still open at
  the next launch (the app died before the ui came up). The same happens when its dir is unusable at
  launch. The WebView listener has to be added on `bridgeBuilder` in `MainActivity`:
  `Bridge.Builder.create()` replaces the listener list after plugins load.
- **Not verified on a device**: the renderer-death path (the app process goes down with it, and the next
  launch falls back), and a real APK update over an active layer.

**Built (2026-12-09): the phone follows an update track** (`packages/ui/src/lib/phoneUpdates.ts`, started in
`views/Shell.tsx`, Settings › Updates in `views/settings/PhoneUpdateSettings.tsx`; tests
`packages/ui/test/phoneUpdates.test.ts`). The phone isn't a machine on the fleet: the ui itself is the update
client, in the Android app only (`window.bizziNative.ui`), on a hub connection.

- **Track**: Stable, Dev, or Dev, fast once the hub has a fast build; kept on the phone (localStorage
  `bizzi.phoneUpdates.track`). Default: Dev when the APK is a dev release (`appVersion`, the APK's versionName
  in `ui.state()`), else Stable.
- **Checks**: when the connection first opens, when the app comes back to the foreground, every 10 minutes
  while it is visible, on `updates.changed`, and from Settings. Each reads `updates.list`, takes the track's
  target build and its `layers.ui`, and stages it from `GET /api/updates/blob/<hex>` with the device's hub
  token (the native side checks the hash).
- **Which builds**: only those whose manifest carries `nativeApi` (the phone's `NATIVE_API`, stamped by
  `bundle.ts` from `apps/mobile/src/bridge/bridge.ts`); older builds' uis have no updater, so a phone
  switched to one could never move on. Never a downgrade below what runs (the bundled ui's `appVersion`, or
  the active layer's build). A build whose `nativeApi` is above the app's says it needs a newer app; one
  whose ui already failed here (`lastFailure`) isn't retried.
- **When it switches**: a ui staged within 30 s of a start, resume or manual check is activated at once
  (the page has only just appeared). One staged while the app is in use waits for the next resume, or
  **Reload now** in Settings, so the page doesn't reload under the user's fingers.
- **Not yet**: the APK through the hub, phones on the Fleet page, iOS.

### 6.5 Browsers

Served by the hub, so they follow it. A client sees the hub's ui id change in `hello` and offers a
reload.

## 7. Trust

A build runs code on every machine, so who may publish matters:

- Only **owner devices** (and nodes acting for them through `fleet:publish`) may call
  `updates.publish`. Every manifest is signed by the publishing device's existing Ed25519 key (CI builds:
  the hub's key, after checking `SHA256SUMS.txt`), and every layer is checked against its hash before
  anything is staged.
- The hub checks that a fast build's `commit` is on `origin/dev` (GitHub API) before rolling it out.
- *Built (2026-12-08):* "nodes acting for them" means the node credentials of machines an owner device
  put on the publishers list (`updates.publishers.set`), limited to publishing (§4). The hub sends each
  node the key a manifest verifies with (`update.apply { signer }`): the publishing device's while it isn't
  revoked, or the hub's own for CI builds (also in `updates.list` `hubKey`).
- In this model the hub is trusted to say which device keys are valid. That adds no new power: a
  paired device can already open a shell terminal on any machine through the hub. If that changes
  (restricted devices, shared hubs), nodes can pin a publisher key list when they join and require
  approval on the machine itself for a new publisher.

## 8. Phases

1. **See the fleet**: `MachineInfo.build`, the Fleet page with versions and drift. Useful on its own.
   *Built (2026-12-07).* Builds stamp `build.json` (version, commit, source, ui id) next to the core:
   `apps/desktop/scripts/stage.ts` for desktop and host installs (`install:local` marks it `local`, CI
   `ci`), `deploy/Dockerfile.node` for the images. The desktop app passes its own build, shell version and API
   level (`SHELL_API`) and ui id to its core in `<data dir>/desktop-build.json`; the hub hashes the ui it serves; containers
   add `BIZZI_IMAGE_LEVEL` (`@bizzi/core` `build.ts`). Track and mode are stored by each node
   (`machine.set { update }`). The Fleet page (Settings › Fleet) compares each machine with its track's
   target from `updates.list`, or with the newest CI version on the fleet when the hub doesn't answer it.
2. **Hub-delivered CI releases**: layer assets in `release.yml`, the hub mirror, desktop and host
   apply core and ui layers, shells through the hub, canary, health, rollback, **Update all**.
3. **Fast builds**: `fleet:publish`, per-platform `deps`, the "Dev, fast" track, the workflow change
   (§3.2), the shell API level, and menus and chrome driven by the ui.
4. **Containers and phones**: the entrypoint supervisor and overlay, image levels, bizzi-updater, the hub
   updating itself, Android ui overlay and APK delivery.

## 9. Decided

- Fast builds are an opt-in track per machine, hidden until a fast build exists.
- Containers are first class: overlay updates plus image updates through an optional sidecar.
- Only commits on `origin/dev` reach installed copies; `install:local` leaves the everyday workflow.
- Shells come from CI releases only; the shell API level and a thinner shell cover the gap.
