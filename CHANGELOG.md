# Changelog

What changed in each release, written for someone using bizzi rather than reading the diff.
Entries are added with the change, not reconstructed at release time; the rules are in
[AGENTS.md](AGENTS.md#changelog), and how releases are cut is in [docs/releasing.md](docs/releasing.md).

## Unreleased

### Added
- Press Esc to stop the agent while it works, like the Stop button: from the message box or anywhere in the session. Esc still closes an open menu, dialog or find bar first, and stays with the program in a terminal session.
- A session whose reply ends by asking you something ("Which ones do you want me to take on?") now shows as waiting on you, in amber with the question as its reason, in the sidebar, the Inbox and the waiting counts, and sends a phone notification. It stays that way after you look at it, until you reply or choose **Dismiss question** from the session's menu.
- Find text in the open session with ⌘F (Ctrl+F on Windows and Linux) or Edit › Find in Session: every match is highlighted, with a count and Enter / ⇧Enter to step through them, including text inside collapsed tool calls, thoughts and long prompts, which open while you're on them. In a terminal session it searches the scrollback.
- Jump anywhere with ⌘K (Ctrl+K) or the search button in the sidebar: type part of a session, workspace or machine name, on any machine, including ended sessions. From three letters it also finds sessions by what was said in them, and opening one takes you straight to the matching text.
- Search a workspace's ended sessions from the box above its **Ended** list, by name or by what was said; each match shows the text that matched.
- Grant macOS permissions before a run instead of being interrupted by prompts mid-run: Settings › Permissions (and each Mac's machine page) lists Accessibility, Screen Recording, Full Disk Access, App Management, Automation, the Desktop, Documents and Downloads folders and the local network, shows which are already allowed, and asks for each one with a button, or all of them at once. Where macOS has no prompt, it opens the right System Settings pane and shows bizzi in Finder to drag in. Works for a remote Mac through the hub; prompts appear on that Mac's screen.
- Run a node directly on a Linux server instead of in a container, for agents whose job is the machine itself (docker compose, logs, crash investigation): `install.sh --node --hub <url> --code <code>` installs it as a systemd user service with your files, tools, logins and Docker. Re-run it to update; `--node --uninstall` removes it. The container node stays the isolated option, and a machine can run both.
- A machine whose bizzi node runs in a container (such as the Docker node image) now says so: its page shows **container** next to the platform, and the Agents section explains that agents are installed and signed in inside the container, so tools on the host don't count. Agents on it are told the same.
- The desktop app can connect to your hub: Settings › Connection › Disconnect, choose **Hub**, and pair with a code from a device that's already paired (Settings › Devices › Pair a device). You then see and drive every machine on the hub from the app, and **This computer** switches back. The app only lets its window talk to hubs you've paired with.
- agy sessions now open as a regular chat instead of a terminal: streamed replies and thinking, tool cards with diffs, approvals and questions you answer in bizzi, model, thinking level and mode (Default, Accept edits, Auto, Plan) pickers, steering while it works, Stop, slash commands, context usage, and resuming agy conversations from **Resume**. agy also gets bizzi's rules, memory and helper tools. Terminal mode still runs agy's own TUI. Needs agy 1.5.15 or later; run `agy update` on older installs.
- A message you send while the agent is working now shows whether the agent has read it yet: the bubble carries the time you sent it and then "Waiting for Claude to read it", "Read by Claude" with the time, or "Not read" if the turn ended first. While one is still unread, a strip above the message box keeps it in view even after it scrolls off, and tells you briefly once it's been read. Works with Claude, Codex and OpenCode.
- Resume a Claude Code or Codex conversation in bizzi, including one started outside it: **Resume** on a workspace page lists the conversations recorded in that folder, newest first, and opens the one you pick as a bizzi session. Its earlier prompts, replies and tool calls show above the new messages. Agents can do the same with the new `native_sessions_list` tool and `session_start`'s `resume` option.
- See which MCP servers a Claude or Codex session has loaded: an **MCP** chip in the session header counts them and flags any that failed, need a login or are still starting. Click it for each server's status, tools, error and where it's configured, with bizzi's own servers marked. Adding or changing servers from bizzi isn't supported yet.
- The sidebar can list sessions by state instead of by workspace: **Needs you**, **Failed**, **Working**, **Done** and **Idle**, each with a count, sessions from every workspace and machine mixed in, and each row showing which workspace (and machine) it belongs to. Switch with the Workspaces / By state toggle at the top of the sidebar, ⌘G (Ctrl+G on Windows and Linux) or View › Toggle Sidebar by State. Fold any section; a long Idle starts folded.
- Agents can search what earlier sessions in the same project were asked and answered, with any agent and including ended sessions, using bizzi-memory's `history_search`. `handoff_brief` sums up any one session: what it was asked, the files it changed, the PRs it mentioned, where it ended and anything still open.
- Switch a session's model and effort right from the message box: both sit in a slim toolbar inside the box, next to the attach button, with token use and cost alongside, wherever the agent can change them mid-session.
- bizzi keeps a Mac awake while its agents work, so it doesn't fall asleep mid-turn (the display still sleeps). Choose on the machine page whether that's only while a turn runs (the default) or also while an agent watches background work, and whether it applies only on a power adapter (the default) or on battery too. A small sun in the sidebar shows when it's holding the machine awake. Linux and Windows aren't supported yet.
- Agents can see every session on the machine, not just the helpers they started: the new `sessions_overview` tool lists each session's last request and reply, and flags any that are waiting on you, and `session_peek` reads any one of them. Both are read-only.
- Sessions whose agent is waiting on work it left running in the background, such as a command it's watching or a subagent, now show as still active in the sidebar: the mark bobs up and down, and the row names what's running.
- Choose the interface font and the code font (code blocks, diffs and terminals) in Settings › Appearance; the choice applies on every device. The code font is now JetBrains Mono by default, included with bizzi so it works everywhere without installing it.
- Paste, drop or attach images in the message box; large images are scaled down before sending, and sent images show in the conversation.
- Slash commands in the message box: type `/` for a list with the agent's own commands (Claude's `/compact`, `/review`, …) and bizzi's `/clear`.
- `/clear` (also `/new`, `/reset`) starts a fresh conversation in the same session with any agent, so the agent forgets everything so far while the session's history stays visible.
- Long pasted text collapses into a `[Pasted text 1 · 40 lines]` placeholder you can expand or remove before sending, and shows collapsed in the conversation.
- Hotkeys: ⌘N (Ctrl+N on Windows and Linux) adds a workspace on the machine you're on, and ⌘T (Ctrl+T) starts a session with the default profile in the open workspace. Switch each one on or off in Settings › Hotkeys.
- ⌘W (Ctrl+W on Windows and Linux) ends the open session instead of deleting it: the agent stops, the history is kept, and you land on the next session in that workspace. It only asks while the agent is working, and Undo shows at the right end of the bottom bar, out of the way of the message box. On other pages of the desktop app ⌘W closes the window, and Close Window moved to ⌘⇧W / Ctrl+Shift+W. The red trash button still deletes a session for good.
- Ended sessions leave the sidebar and wait under **Ended (n)** on their workspace's page: click the workspace to find them. Open one to read it, and reopen it (its ↻ button, Reopen on its page, or Reopen session in its menu) to pick the conversation back up.
- agy's plan usage in the bottom bar and usage panel: the 5-hour and weekly limits for its Gemini pool and its Claude/GPT pool, checked without spending any quota.
- Your prompt stays pinned at the top of the conversation once it scrolls out of view, so you can see what the agent is working on while it runs. Click it to read the whole prompt, or use the arrow to jump back to it.
- Agents can list the rules and memories that apply to them with their ids, read one in full with its history, see the suggestions they made that are still waiting for your review (and amend or withdraw their own), and propose moving a workspace or project item to a wider scope. Approving suggestions stays with you.
- Sessions you don't name get a short title from the gist of your first message ("I'd like shorter titles for sessions instead of…" becomes "shorter titles for sessions") instead of staying "Untitled session". This includes sessions started from the one-pane composer, which used to take the whole first line. A moment later it is replaced by a few-word summary of the task ("Short titles for sessions"), written by Claude Haiku through your own Claude Code login, so there is nothing to set up; choose a different title model with `utilityModel` in `api-providers.json` or `BIZZI_AUTO_TITLE_MODEL` (`off` turns summaries off). Your own names, and titles the agent picks, always win.

### Changed
- macOS: the window's close, minimize and zoom buttons now sit in the sidebar's header row, level with the page header, instead of a separate empty band above it, so the sidebar and the page start at the top of the window. Drag the window by either header; in full screen, where the buttons hide, their space goes away too.
- The sidebar takes less room: a workspace no longer gets a line of its own for how far its branch is ahead of or behind the remote, or for its unused worktrees. Both are still on the workspace's page.
- Logging an agent in on a machine no longer adds a **Home** workspace and a "Log in to …" session to the sidebar: the login runs only on its login page, closes itself once it finishes or when you go back, and finished logins are cleaned up the next time you log in. Adding your home folder as a workspace yourself still works as before.
- Agents start with less in their context: memories that apply to every project on a machine (or everywhere) are only brought in when they match the session's workspace, title or first message, and Claude sessions no longer get the bizzi-memory instructions twice.
- When an agent tries to save a rule or memory that says much the same as one that already exists, bizzi points it at the existing one to update instead of saving a second copy; it can still save it if it's genuinely different.
- A hub's web page no longer offers the demo: no **Try the demo** link or demo hub on its sign-in screen, and `?mock=1` is ignored there. The desktop and phone apps keep it.
- The effort chip in a Claude session's message box now shows the effort Claude Code actually uses (for example **high**) once a turn has run, instead of a generic "effort", and the default model chip shows just the model name, such as **Opus 5.5**, without its description.
- The context bar at the top of a session now looks like the usage meters in the bottom bar: a green, amber or red fill with the percentage in bold, and ⚠ when it gets close to compacting.
- The usage panel is easier to read at a glance: each login shows its agent's colored tile, meters and percentages use the same bright colors as the bottom bar with ⚠ near a limit and ✕ when limited, and reset times stand out.
- Long lines in code blocks now wrap instead of making you scroll sideways. To scroll instead, switch it in Settings › Appearance (per device).
- The bottom bar is taller and easier to read: bigger, brighter usage meters (green, amber with ⚠ near a limit, red with ✕ when limited), each login's agent in its own color, and a divider between logins. Messages such as Copied or errors now show at its right end instead of over the message box.
- A helper an agent starts with the same agent now works in that agent's permission mode unless it asks for another, so a session running without prompts no longer gets helpers that stop to ask before every command. Helpers of other agents still start at their own default, and no helper is ever looser than the session that started it.
- Session states in the sidebar are easier to tell apart, including for colorblind users: each state has its own symbol (a spinner while working, a dotted ring for background work, a warning triangle when it waits on you, a check when done, a cross when it failed, a hollow dot when idle) in bright colors chosen to stay distinct with red-green color blindness. Rows waiting on you also say **Needs you**. State colors no longer follow your theme's accent color unless the theme sets them itself.
- Each agent has its own color and glyph in the sidebar (Claude orange, Codex violet `Cx`, OpenCode green, agy blue, shell silver, API chat pink), so you can tell a Claude session from a Codex one at a glance.
- The sidebar uses color for identity: workspace tiles and machine stripes use brighter colors (neon in dark themes) that are easier to tell apart, including with red-green color blindness. Workspaces without a color get their own automatically, and worktrees share their repo's. Each session row shows how long ago it was last active ("now", "4m", "2h", "3d"). Context bars stay grey until they fill up, then turn amber or red, and the selected row is highlighted in grey instead of the theme color.
- Sessions you didn't name keep up with the conversation: after `/clear`, your next message renames the session, and the title is refreshed now and then from your original request plus your latest messages.
- The sidebar is a file tree: each workspace lists its open sessions (and then its worktrees) with guide lines, and each session shows its state, name and how full its context window is. Fold a workspace to get the old one-line summary back.
- Helpers in the sidebar sit right under the session that started them, even when they work in their own worktree, with the branch shown on the helper's row. A session with helpers shows how many and folds them away with its caret. Worktrees get their own "Worktrees" heading and only show up for sessions you started in them, and leftover worktrees nothing uses fold into one "unused worktrees" line you can remove them from.
- In the desktop app's File menu, ⌘N / Ctrl+N is now New Workspace and New Prompt moved to ⌘⇧N / Ctrl+Shift+N.
- A session's delete button is red, and the separate End button is gone from its header; End session is still in the session's ⋯ menu.
- The bottom bar's usage meters stack the 5-hour limit over the weekly limit as two bars, always in that order, instead of one bar that switched to whichever window was fuller.
- Quitting, updating or reinstalling the desktop app no longer stops running sessions: the core keeps running and the relaunched app reconnects to it. The core restarts only when an update actually changes it. To stop everything, use **Quit and Stop Sessions** in the menu bar.
- Sessions only end when you close them. If an agent exits or crashes, the session stays open and your next message picks the conversation back up. A terminal session restarts its process when you press a key.
- A helper keeps running when its parent's agent crashes; helpers stop only when their parent is closed.
- The desktop app opens on a plain logo while bizzi starts, instead of a status line and a "Connect to something else" link; the link to connect elsewhere only shows if starting takes longer than 10 seconds.
- When bizzi has to restart while an agent is mid-turn, the agent picks its work back up on its own once bizzi is back, instead of waiting for your next message. After three crashes in a row with no message from you it waits for you instead; a run of ordinary restarts (updates, local installs) gets ten.

### Fixed
- Typing in a long message no longer makes the conversation above jump up; when you're at the bottom, the latest output stays in view as the message box grows.
- The prompt a Claude session gives a foreground subagent no longer shows up as if you had typed it: it now appears collapsed as "Prompt to subagent" under the agent call, and the subagent's replies and thoughts are indented there too. It is also no longer pinned at the top as your last prompt.
- When an agent asks you a question, pressing Enter in the answer box now sends your answer. Typing your own answer to a single-choice question also replaces an option you picked earlier, instead of the typed text being dropped.
- The sidebar no longer flickers through old sessions and states when bizzi starts or reloads: it shows the current sessions right away instead of replaying their whole history first.
- Clicking a link in a terminal, such as the sign-in link `claude` prints when you log in on another machine, opens it in your default browser again instead of doing nothing after the confirmation popup.
- Approving an agent's suggested edit to a rule or memory that was changed again since no longer leaves two live versions of it: bizzi says the suggestion is outdated and names the current version, so you can reject it.
- A hub no longer lets a machine's credential sign in as a device. Before, anything running on a machine connected to a hub, such as an agent, could use that machine's hub credential to start sessions and terminals on your other machines.
- Someone repeatedly failing to sign in to your hub from many addresses can no longer lock your own devices and machines out of it: the hub-wide limit on failed attempts now applies only to devices and codes it doesn't know.
- A hub can no longer be run out of memory by connections that never sign in: they may send only a little before signing in, and each address may hold only a few such connections open.
- A hub's web page now carries a strict Content Security Policy, the same rules as the desktop app, so the page can only load its own code and only talk to the hub. The hub also logs failed sign-in attempts with the client address, and its public health check no longer reveals its version.
- A hub whose first pairing was a machine (with a code from `bizzi hub code --kind node`) still offers its setup code, so you can pair your first phone or browser as the owner afterwards. Before, it stopped offering one and no device could become the owner.
- The hub's Docker image (`bizzi-hub`) serves the web UI again: recent images were built without it, so opening the hub in a browser returned "not found".
- The sidebar no longer marks a session as done when nothing new happened in it: an agent restarting or reporting status after you'd looked no longer brings the checkmark back, and a session you never sent a message in never gets one.
- The empty part of usage and context meters stays visible when you hover the usage bar at the bottom of the window, instead of blending into the highlight.
- Opening a session, new or not, puts the cursor straight in the message box on desktop, so you can start typing without clicking into it first. The same goes for the one-pane prompt.
- Replies render as formatted markdown while they stream in, instead of as raw text until the turn finishes.
- Agent sessions and terminals no longer inherit npm's script settings when bizzi was started from an `npm` script (such as `npm run dev` or a local install). An `npm` command an agent ran in another workspace could act on bizzi's own checkout, and that checkout's `node_modules/.bin` came first on the agent's PATH.
- bizzi no longer picks up an agent CLI that a project installs as a dev dependency (a `node_modules/.bin/codex`, for example) in place of the one you installed. Starting bizzi from an `npm` script used to trigger this, and it led to spurious "codex 0.167.0 → 0.172.0 installed" notices and needless session restarts. Switching to a different copy of an agent now says which binary it runs instead of calling it an upgrade.
- Starting a helper when the helper limit is reached no longer leaves an empty worktree in the sidebar.
- Long waits on a helper no longer fail after five minutes in Claude sessions; they return early and can be called again.
- Finished install and update notices on a machine's agent cards (such as "codex 0.166.0 → 0.172.0 installed") no longer come back every time bizzi restarts or the window reloads. Once dismissed, they stay gone.
- After an update or a restart that replaces the core, the desktop app reopens the page you were on and shows your sessions right away, instead of starting over on the machine page.
- When Claude picks its work back up on its own after a background task finishes, the session shows as working and can be stopped, and the timeline marks it "continued on its own". Before, that work ran unseen, and a restart during it left its last command spinning forever.
- A command still spinning after a restart, from work that ended without being recorded, now shows as cancelled.
- The prompt pinned above the timeline is always one you wrote: bizzi's "[bizzi] bizzi restarted…" note and turns Claude started on its own no longer replace it.
- Sessions are no longer named "[bizzi] bizzi restarted while you were…": bizzi's own continue message never names a session, and sessions it already renamed, or that were left "Untitled session", take their name from your first message again.
- A Claude session's context bar now keeps up during a long turn, updating after each response and tool result instead of only when the turn ends.
- The desktop window reopens where you left it, at the same size and position (and maximized or full screen if it was), instead of resetting on every restart or update.
- Quitting, restarting or updating bizzi no longer ends your Claude and Codex sessions. Sessions that an earlier version ended this way reopen the next time bizzi starts.
- Text you've typed but not sent stays in the composer, per session, when bizzi reloads, restarts or updates.
- After a restart or an update, bizzi opens on the page you were on (the session, workspace or settings page) instead of the machine page.
- The slash-command list shows aliases: typing `/n` offers `/new` (same as `/clear`), and `/clear` lists its other names.
- Rules and memories an agent saved because you asked no longer look like they wait for approval: the inbox lists them under "Recent knowledge changes" as already live, with Dismiss and Undo, and the Knowledge badge counts only real suggestions.
- Editing a rule more than once leaves one entry in the inbox for its newest version instead of one per version.
- A session you renamed keeps its name after bizzi restarts, instead of taking the agent's title again.
- A Claude session you opened but never sent a message to works after bizzi restarts, instead of failing with "No conversation found with session ID".
- Restarting the desktop app onto a new core is quick and lands back on your sessions: the window opens right away and shows "Starting bizzi…" while the old core hands over, instead of showing the connect screen and a second broken window for up to 30 seconds. Turns the old core was running continue on the new one.

## v0.1.1 — 2026-11-26

### Added
- One-line installer for macOS and Linux: `curl -fsSL https://raw.githubusercontent.com/neckbeard-io/bizzi/main/scripts/install.sh | bash`, the recommended way to install.

## v0.1.0 — 2026-11-26

### Added
- Desktop builds for macOS (Apple Silicon and Intel), Linux (AppImage and .deb, x86_64 and arm64) and Windows (experimental), published on the releases page.
- The desktop app updates itself: Settings › Updates picks the Stable or Dev channel, checks GitHub every few hours, and restarts into the new version.
- Docker images for remote machines: `ghcr.io/neckbeard-io/bizzi-node` and `ghcr.io/neckbeard-io/bizzi-hub`.
- Right-click menus for machines, workspaces and sessions.
- Rename a session; your name sticks even when the agent retitles it.
- Remove a workspace from bizzi (worktrees are deleted with it).

### Fixed
- Updating no longer leaves the downloaded installer (about 160 MB) behind in the temp folder.
- The sidebar header shows the whole connection status ("connected") instead of cutting it off.
