# bizzi on Linux: docker compose

Layout from [topology.md §2.2](../docs/topology.md) and [tech-choices D8/D11](../docs/tech-choices.md).

| File | What |
|---|---|
| `Dockerfile.node` | Debian slim (trixie) + Node 26 + the core + base toolset: git, curl, ca-certificates, python3, build-essential, ripgrep, Xvfb, tini, gosu |
| `Dockerfile.hub` | `FROM` the node image, runs `bizzi hub serve`, and serves the built web UI at `/` |
| `docker/entrypoint.sh` | PUID/PGID handling, chown of `/data` + `/home/bizzi`, Xvfb on `:99` (node only), then `gosu bizzi …`, through the core supervisor for `serve` commands |
| `Dockerfile.*.dockerignore` | per-Dockerfile ignore files (BuildKit); the build context is the repo root |
| `docker-compose.yml` | `hub`, `node`, `dind` (profile `containers`) and `updater` (profile `updater`) |
| `.env.example` | settings; copy to `.env` |
| `Caddyfile.example`, `swag/bizzi.subdomain.conf.example` | reverse proxy: WebSocket upgrade, long timeouts, machine/device endpoints outside forward-auth |

## Run

```sh
cd deploy
cp .env.example .env            # set BIZZI_PUBLIC_URL, PUID/PGID (id -u / id -g), paths
docker network create proxy     # skip if your proxy's network exists (set BIZZI_PROXY_NETWORK)
mkdir -p /srv/bizzi/workspaces  # create it yourself, otherwise Docker creates it as root
docker compose up -d --build
```

**Prebuilt images.** Releases publish `ghcr.io/neckbeard-io/bizzi-hub` and `ghcr.io/neckbeard-io/bizzi-node`
(amd64 and arm64; tags `latest`, `dev` and each version). To use them instead of building, set
`BIZZI_HUB_IMAGE`, `BIZZI_NODE_IMAGE` and `BIZZI_TAG` in `.env` (see `.env.example`), then
`docker compose pull && docker compose up -d --no-build`. Updating is the same two commands.

Point your reverse proxy at `hub:7777` (see [Reverse proxy](#reverse-proxy)) so that
`BIZZI_PUBLIC_URL` (e.g. `https://bizzi.example.com`) reaches the hub.

## First run: pair your browser, then the node

Nothing is paired after the first `up`. The hub accepts only paired devices, and the node needs a
one-time code before it can link to the hub.

1. **Read the setup code** from the hub's log (it is printed on every start until the first device
   pairs, and also written to `/data/setup-code`):

   ```sh
   docker compose logs hub | grep -i 'setup code'
   # or: docker compose exec hub cat /data/setup-code
   ```

2. **Pair your phone or browser** with it: open `BIZZI_PUBLIC_URL`, choose *Pair this device*, and
   enter the code (format `ABCD-EFGH`; case, dashes and spaces don't matter). This first device
   becomes the **owner**. The setup code works once.

3. **Create a node pairing code**, either in the UI (*Devices → Pair a machine*, which calls
   `pairing.create { kind: 'node' }`) or on the hub host:

   ```sh
   docker compose exec -u bizzi hub node apps/cli/src/main.ts hub code --kind node
   ```

   UI codes are valid for 10 minutes and CLI codes for 60 (`--ttl <minutes>`). Each works once.

4. **Give the code to the node** and recreate it:

   ```sh
   echo 'BIZZI_PAIR_CODE=WXYZ-2345' >> .env     # or edit the existing BIZZI_PAIR_CODE= line
   docker compose up -d node
   docker compose logs -f node                  # look for "paired with hub", then "hub link connected"
   ```

   On start the node pairs with that code, saves its key to `/data/hub-credential.json` (mode 0600,
   on the `node-data` volume), and dials `ws://hub:7777/ws/node`. From then on it reconnects by
   itself and ignores `BIZZI_PAIR_CODE`, so you can delete the line.

5. The machine now shows up as online in the UI. To pair more phones or browsers, create a
   `device` code from a paired device (*Devices → Pair a device*) and enter it on the new device.

To re-pair a node (e.g. after losing `node-data`), create a new node code and repeat step 4. The
hub revokes the node's previous key automatically. To revoke a device, use *Devices* in the UI
(`device.revoke`). Its open connections are closed immediately.

## More machines

Machines come in three kinds ([topology.md](../docs/topology.md) §0): **desktop** (the bizzi app),
**host** (a headless install on the machine as your user) and **container** (the node image, sandboxed).
This file covers the last two.

- **Agent-only Linux machine (container):** use the same compose file without the `hub` service. Set
  `BIZZI_HUB_URL=wss://bizzi.example.com/ws/node` and `BIZZI_PAIR_CODE=<node code>` in `.env`, then
  `docker compose up -d node`.
- **Host install, not in a container** (Linux): for machines whose agents should work on
  the machine (its compose stacks, logs, crashes, other services) rather than in a sandbox. See
  [Host install](#host-install-no-container) below.
- **A Mac:** install the desktop app; it is a machine on its own and can join the hub. For a Mac
  without the app (or any other non-container install): `bizzi pair https://bizzi.example.com <node code>` once,
  then `bizzi serve` (it connects with the saved credential), or `bizzi serve --connect <url>`.
- **Container workspaces** ([topology.md](../docs/topology.md) §7): set `BIZZI_DOCKER_HOST=tcp://dind:2376`
  in `.env`, then `docker compose --profile containers up -d`. The `dind` sidecar is the node's own
  Docker daemon (TLS, client certs on the `dind-certs` volume); the node never gets the host's Docker
  socket, and agents never see any daemon. dind mounts the workspaces directory at the same
  `/workspaces` path as the node, so a workspace is bind-mounted into its container by that path.
  `container.create { path, image?, network?, lifecycle?, idleMinutes? }` makes a workspace of kind
  `container`; its first session builds `bizzi/workspace:latest` (`packages/containers/image`, Claude Code
  + Codex) into dind unless the repo has a `devcontainer.json` or you gave an image. Agent logins: put a
  long-lived token in the agent's secrets (`agent.setSecret`, e.g. `CLAUDE_CODE_OAUTH_TOKEN` from
  `claude setup-token`, or `OPENAI_API_KEY`) or in the node's environment; they are passed per `docker
  exec`, never stored in the container. If the node can't read `/certs/client/key.pem`, make it readable
  for `PUID` (dind creates it as root).
- **Upgrades:** `docker compose pull && docker compose up -d` (or `--build`). On SIGTERM the node
  drains for up to `stop_grace_period` (2 min). Fleet updates will also replace the core in place,
  without a new image (see [Core updates without a new image](#core-updates-without-a-new-image)). Events produced while the hub is down or restarting
  stay in the node's log and are uploaded when the link comes back, with no gaps or duplicates.
- **More tools:** write a small Dockerfile `FROM bizzi/node` + `RUN apt-get install …` and point
  `node.build` at it. Per-user installs (ADEs, `mise` toolchains, logins) go on the `node-home` volume
  and survive image upgrades.

## The hub container

- Runs `node apps/cli/src/main.ts hub serve --host 0.0.0.0 --port 7777 --data-dir /data` as user
  `bizzi`, with `BIZZI_PUBLIC_URL` from `.env`. It serves:
  - `POST /api/pair`, `POST /api/auth/challenge`, `POST /api/auth/token`: pairing and tokens
  - `/ws`: the client protocol for paired devices
  - `/ws/node`: node links
  - `GET /healthz`
  - the web UI at `/` (built into the image from `packages/ui`)
- `/data` (`hub-data` volume) holds `hub.db`: devices, hashed pairing codes and tokens, machines, the
  replica of every node's session events (so the phone can read history while a laptop sleeps), and
  the hub's merged global log.
- **Push (optional):** set `BIZZI_NTFY_URL` (e.g. `https://ntfy.sh/<secret-topic>`, or your own ntfy
  server, plus `BIZZI_NTFY_TOKEN`). The hub notifies about approval requests, agent questions, and
  turns that ran longer than 20 s. Bursts are debounced per session, and tapping a notification opens
  `BIZZI_PUBLIC_URL/#/s/<session>`.
- **Web Push (on by default):** browsers turn it on per device under Settings → Devices & machines →
  Notifications. The hub keeps its VAPID key in `/data/vapid.json`; set `BIZZI_VAPID_SUBJECT`
  (`mailto:you@example.com`) for Safari, or `BIZZI_WEBPUSH=0` to turn it off.
- No published ports. It sits on the `proxy` network (for the reverse proxy) and on `internal` (for the
  node). For a quick try without a proxy, uncomment `ports: ["7777:7777"]` and use
  `http://<host>:7777`.
- Healthcheck: `curl http://127.0.0.1:7777/healthz`.
- **What the hub enforces itself** (the proxy is defense in depth): `/ws` accepts only device
  credentials, and a machine's credential works only on `/ws/node`. Failed pairing and sign-in
  attempts are limited per client address (10 per 10 minutes) and hub-wide (200), and the hub-wide
  limit never blocks a paired device. Each failure is logged at `warn` as `auth failed` with the client
  address. A WebSocket that hasn't signed in may send 64 KB, and each address may hold 16 of them open
  (256 in all). The web UI is served with a strict Content-Security-Policy. The client address comes
  from the last `X-Forwarded-For` entry when the peer is on a private network, so the proxy must
  append to that header (nginx: `$proxy_add_x_forwarded_for`) and the hub should share a network only
  with the proxy and its node.

## Host install (no container)

The node container keeps agents away from the host: they see only `/workspaces`, their own home, and no
Docker socket. Sometimes that's the opposite of what you want, e.g. "why did sonarr crash", "add a
service to docker-compose.yaml", "free up disk space". A host install runs agents directly on the machine as
your user, with your files, your tools and logins (`~/.local/bin/claude` and friends), and your Docker:

```sh
curl -fsSL https://raw.githubusercontent.com/neckbeard-io/bizzi/main/scripts/install.sh \
  | bash -s -- --node --hub https://bizzi.example.com --code <node code> [--name compy] [--dev]
```

- Unpacks the core and its Node 26 runtime from the release AppImage into `~/.local/share/bizzi-node`
  (no FUSE, no system Node needed), adds `~/.local/bin/bizzi-node` (`serve`, `pair`, `status`), pairs,
  and starts the systemd user service `bizzi-node.service` with lingering on, so it runs while you're
  logged out. Data lives in `~/.bizzi`.
- The service gets the `PATH` you installed from (plus `~/.local/bin`), so agents find the same tools you do.
- Update: re-run the same command (without `--hub`/`--code`); the node drains running turns, then
  restarts on the new version. The previous version stays next to it for a rollback. Remove:
  `--node --uninstall`.
- Logs: `journalctl --user -u bizzi-node -f`.
- **There is no sandbox.** Agents can do anything your user can, and with the `docker` group that is
  root-equivalent. Keep approvals on for sessions there, and pick which machine a session runs on on
  purpose. A machine can run both: a host install for admin work and the node container for untrusted
  work, under different names.

## The node container

- Runs `node apps/cli/src/main.ts serve --host 0.0.0.0 --port 7777 --data-dir /data --name $BIZZI_MACHINE_NAME --connect $BIZZI_HUB_URL`
  as user `bizzi` (uid/gid = `PUID`/`PGID`).
- Volumes: `/data` (node sqlite, whose event log doubles as the outbox, and `hub-credential.json`),
  `/home/bizzi` (ADE installs + logins), and `/workspaces` (bind mount from the host).
- No published ports. It is only on the `internal` network and dials the hub. Its own `/ws` endpoint
  takes `BIZZI_TOKEN` if you set one, and a random token otherwise. Clients normally go through the hub.
- `init: true` plus `tini` reap agent and PTY children (`TINI_SUBREAPER` is set because tini isn't
  PID 1 under `init: true`). `shm_size: 1gb` is for headless browsers.
- `DISPLAY=:99` (Xvfb) is started by the entrypoint. Disable it with `BIZZI_XVFB=0`. Browser
  libraries aren't in the base image yet. Install them per project (e.g. `npx playwright install --with-deps`
  in an extending Dockerfile).
- Healthcheck: `curl http://127.0.0.1:7777/healthz`.

Build only the images:

```sh
docker build -f deploy/Dockerfile.node -t bizzi/node:latest .          # from the repo root
docker build -f deploy/Dockerfile.hub  -t bizzi/hub:latest  .          # uses bizzi/node:latest
```

`npm ci --omit=dev --workspace @bizzi/cli` installs only the CLI's production dependency tree (which
includes `@bizzi/hub`), and native addons compile in the image against Node 26. The node image is about
1.2 GB, almost all of it the base toolset (build-essential, python3, Xvfb). If the UI build stage fails in a
local build, the hub image is still built and serves the API only; release builds
(`BIZZI_REQUIRE_UI=1`) fail instead.

## Core updates without a new image

Both images start the core through a small supervisor (`packages/core/src/overlay/supervisor.ts`,
run by the entrypoint for every `node … serve` command). Fleet updates use it to swap the core
inside a running container instead of recreating it ([fleet-updates.md §6.3](../docs/fleet-updates.md#63-container-node-and-hub-first-class)):

- It runs the core from `/data/core/<id>/core` when a fleet update installed one and it came up
  healthy, else the core baked into the image (`/app`). `/data/core/state.json` says which one
  (`current`, `previous`, and `lastFailure` with the tail of a failed core's output). `/data/core/current`
  is a symlink to it.
- A new core is installed next to the running one, which then exits with code 75. The supervisor
  starts the new core. If that core doesn't answer `/healthz` within 60 s, the supervisor stops it and
  starts the previous core again. The previous core dir is kept for a rollback; older ones are deleted.
- If a core crashes, the supervisor restarts it. `docker stop` still drains: SIGTERM/SIGINT go to the
  core, and the container exits when the core does.
- `docker compose logs` shows the core's output as before, plus `bizzi-supervisor:` lines.
- Settings: `BIZZI_SUPERVISOR=0` runs the command directly (always the image's core, no in-place
  updates). `BIZZI_CORE_HEALTH_TIMEOUT` (seconds, default 60) and `BIZZI_HEALTH_URL` (default from
  `--port`) tune the health check.
- To go back to the image's core by hand: `docker compose exec -u bizzi node rm /data/core/state.json`,
  then `docker compose restart node`.
- **Image level.** Each image carries `BIZZI_IMAGE_LEVEL` (env, starting at 1) and the label
  `io.github.neckbeard-io.bizzi.image-level`. It goes up when the image changes something a core relies
  on (OS packages, tools agents use, the entrypoint or this supervisor). A core that needs a higher
  level than the container has needs a new image (`docker compose pull && docker compose up -d`).
  Check yours with `docker inspect -f '{{ index .Config.Labels "io.github.neckbeard-io.bizzi.image-level" }}' <image>`.

## Image updates (bizzi-updater)

Most updates swap the core inside the running container (above). When a build needs a newer **image**
(a higher image level), the containers have to be recreated from a new image. Without help that's
`docker compose pull && docker compose up -d` by hand. The Fleet page will show **needs a new image**
with that command. The optional **bizzi-updater** sidecar can do it when the hub asks
([fleet-updates.md §6.3](../docs/fleet-updates.md#63-container-node-and-hub-first-class)).

**Enable it.** In `.env`:

```sh
COMPOSE_PROFILES=updater                 # or containers,updater with container workspaces
BIZZI_UPDATER_URL=http://updater:7780
BIZZI_UPDATER_TOKEN=<openssl rand -hex 32>
BIZZI_TAG=latest                         # a track tag (latest or dev), not a version: see below
```

then `docker compose up -d`. `docker compose logs updater` should say `bizzi-updater listening`.

- **Only the updater gets the Docker socket.** The node and hub never do. They reach the updater over
  the compose project's `internal` network (no published port) with the shared token. The core takes
  the token out of its environment at start, so agents and terminals don't inherit it. The updater
  never logs the token. It only pulls new tags of the repositories the hub and node already run from,
  and only recreates this compose project's `node` and `hub` services (`BIZZI_UPDATER_SERVICES`;
  drop `hub` on agent-only machines). It runs from the node image, so there is nothing extra to pull,
  and it moves to a new image on your next `docker compose up -d`.
- **What an update does.** It tags the running images `:bizzi-previous`, then pulls every image first,
  so a failed pull changes nothing. Then it recreates the node, then the hub, the way compose would:
  same name, labels, env, command, volumes (anonymous ones too), networks and host settings, on the
  new image. Env vars and labels that came from the old image are dropped, so the new image's
  `BIZZI_IMAGE_LEVEL` applies. The old container is stopped (draining, with `stop_grace_period`),
  renamed `<name>_bizzi-previous`, and removed once the new one is healthy. If the new container
  isn't healthy within 5 minutes (`BIZZI_UPDATER_HEALTH_TIMEOUT`, or `healthTimeoutSec` per request),
  it's removed, the old one is renamed back and started, the tag points at the previous image again,
  and the hub is left alone. A container a crashed updater left renamed gets its name back when the
  updater next starts.
- **Track tag, not a pinned version.** Name `latest` or `dev` in your compose file. The updater pulls
  that tag, or the release the hub asks for, and then points the tag at the image now running and
  records it the way compose does. A later `docker compose up -d` then sees nothing to change and
  leaves the containers alone. The updater reads the tag from its own container, so give it the same
  `BIZZI_TAG` as the hub and node. With a pinned version (`BIZZI_TAG=0.2.1`) the
  updater can still pull another tag, but compose would put the pinned image back on the next `up`.
  The trade-off: with a track tag, a `docker compose pull` by hand also moves you to the newest image
  of the track, and which version you run is whatever the tag named when it was pulled. Pin a version
  when you want to choose every update yourself, and then skip the updater.
- **API** (for the hub and node; `Authorization: Bearer $BIZZI_UPDATER_TOKEN` on every `/v1` call):
  `GET /v1/status` (managed containers, their image, image level and version, and what the registry's
  tag points at now: digest, level, version, newer version tags; add `?refresh=1` to skip the 10-minute
  cache), `POST /v1/update` `{ tag?, services?, minImageLevel?, healthTimeoutSec?, force? }` (202 with an
  operation that runs in the background; 409 while one runs), and `GET /v1/updates/<id>` (`running`,
  `succeeded`, `unchanged`, `rolled-back` or `failed`, per service with the old and new image, the
  error and the last lines a failed container printed). `GET /healthz` needs no token.
- Settings: `BIZZI_UPDATER_REGISTRY_CHECK=0` stops it asking the registry (status then has no
  "available"), `BIZZI_UPDATER_PROJECT` overrides the compose project it found from its own labels.
  Only public images can be pulled for now (ghcr.io's are).

## Reverse proxy

The hub must be reachable from the proxy as `hub:7777` (shared `proxy` network). The web UI can sit
behind forward-auth once an IdP is chosen. **Machine and device endpoints must not** (`/api/*`, `/ws`,
`/ws/node`), because the hub authenticates those requests itself with per-device keys and short-lived
tokens (D8), and nodes and phone apps can't follow an SSO redirect.

- **Caddy** (`Caddyfile.example`): WebSockets work out of the box, with no read timeout on upgraded
  connections.
- **SWAG** (`swag/bizzi.subdomain.conf.example`): goes in `/config/nginx/proxy-confs/`. It writes
  out the upgrade headers and sets `proxy_read_timeout 1h` explicitly instead of including
  `proxy.conf`, which already sets a 240 s timeout (nginx rejects duplicate directives). The hub pings
  every WebSocket every 30 s.
