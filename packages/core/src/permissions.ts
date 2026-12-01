// macOS privacy permissions (TCC) for the agents a node runs (spec §8.2).
//
// macOS grants Accessibility, Screen Recording, Automation, folder access and the rest to the
// *responsible* process: the app that started the node (bizzi.app for the desktop app), or the node
// binary itself under launchd. Every agent the node starts inherits that, so one grant covers them all,
// and checking from a child of the node answers for the same app.
//
// Checks never prompt. They run one `osascript -l JavaScript` (JXA) script that calls the public APIs
// (AXIsProcessTrusted, CGPreflightScreenCaptureAccess, AEDeterminePermissionToAutomateTarget) and the
// responsibility lookup, plus a read of the system TCC database for Full Disk Access. Asking runs the
// prompting variants, or touches the folder / the local network so macOS asks, and opens the System
// Settings pane where macOS has no prompt (Full Disk Access, App Management).

import { execFile } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { closeSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BizziError, MACHINE_PERMISSION_IDS } from '@bizzi/protocol';
import type { MachinePermission, MachinePermissionId, MachinePermissions } from '@bizzi/protocol';

/** One OS's way of checking and asking for permissions. */
export interface PermissionsBackend {
  check(): Promise<MachinePermissions>;
  request(id: MachinePermissionId, action: 'ask' | 'settings'): Promise<MachinePermissions>;
}

/** The backend for this OS, or undefined where there are no such permissions (Linux, Windows). */
export function platformPermissionsBackend(platform: string = process.platform, gui: () => boolean = () => true): PermissionsBackend | undefined {
  return platform === 'darwin' ? macosPermissionsBackend({ gui }) : undefined;
}

export function unsupportedPermissions(os: string): MachinePermissions {
  const where = os === 'linux' ? 'Linux' : os === 'win32' ? 'Windows' : 'this OS';
  return { supported: false, reason: `${where} has no per-app privacy permissions like macOS; agents can use what the node's user can.`, gui: false, items: [] };
}

export function parsePermissionId(v: unknown): MachinePermissionId {
  if (typeof v !== 'string' || !MACHINE_PERMISSION_IDS.includes(v as MachinePermissionId)) {
    throw new BizziError('bad_request', `unknown permission ${JSON.stringify(v)}`);
  }
  return v as MachinePermissionId;
}

const PANE = 'x-apple.systempreferences:com.apple.preference.security?';
/** The System Settings pane for each permission (the legacy anchors still open the right page). */
export const SETTINGS_URL: Record<MachinePermissionId, string> = {
  accessibility: `${PANE}Privacy_Accessibility`,
  screen_recording: `${PANE}Privacy_ScreenCapture`,
  full_disk_access: `${PANE}Privacy_AllFiles`,
  app_management: `${PANE}Privacy_AppBundles`,
  automation_system_events: `${PANE}Privacy_Automation`,
  automation_finder: `${PANE}Privacy_Automation`,
  folder_desktop: `${PANE}Privacy_FilesAndFolders`,
  folder_documents: `${PANE}Privacy_FilesAndFolders`,
  folder_downloads: `${PANE}Privacy_FilesAndFolders`,
  local_network: `${PANE}Privacy_LocalNetwork`,
};

/** Panes where the app has to be added by hand (the "+" button or a drag), so Finder shows it too. */
const ADD_BY_HAND: ReadonlySet<MachinePermissionId> = new Set(['full_disk_access', 'app_management']);

const AUTOMATION_TARGET: Partial<Record<MachinePermissionId, string>> = {
  automation_system_events: 'com.apple.systemevents',
  automation_finder: 'com.apple.finder',
};

const FOLDER: Partial<Record<MachinePermissionId, string>> = {
  folder_desktop: 'Desktop',
  folder_documents: 'Documents',
  folder_downloads: 'Downloads',
};

/** What the JXA check script prints. */
export interface JxaCheck {
  responsiblePid?: number;
  bundleId?: string | null;
  appPath?: string | null;
  appName?: string | null;
  accessibility?: boolean;
  screen?: boolean;
  /** AEDeterminePermissionToAutomateTarget result per bundle id. */
  automation?: Record<string, number>;
}

/** AEDeterminePermissionToAutomateTarget: 0 granted, -1743 denied, -1744 not asked yet, -600 target not running. */
export function automationStatus(code: number | undefined): Pick<MachinePermission, 'status' | 'canPrompt'> {
  if (code === 0) return { status: 'granted', canPrompt: false };
  if (code === -1744) return { status: 'missing', canPrompt: true };
  if (code === -1743) return { status: 'missing', canPrompt: false };
  return { status: 'unknown', canPrompt: true };
}

/** TCC auth_value: 2 allowed, 3 limited; 0 denied. */
function tccGranted(v: number | undefined): boolean | undefined {
  return v === undefined ? undefined : v === 2 || v === 3;
}

export interface PermissionFacts {
  jxa: JxaCheck;
  fullDiskAccess: boolean;
  /** TCC rows for the grantee (service → auth_value), readable only with Full Disk Access. */
  tcc: Record<string, number>;
  /** Folder answers seen by asking since the node started (macOS has no check that doesn't prompt). */
  folders: Partial<Record<MachinePermissionId, boolean>>;
  grantee?: MachinePermissions['grantee'];
  gui: boolean;
}

/** Turn what the checks found into the protocol's list. Pure, for tests. */
export function buildPermissions(f: PermissionFacts): MachinePermissions {
  const items: MachinePermission[] = [];
  const fda = f.fullDiskAccess;
  const fromTcc = (service: string) => tccGranted(f.tcc[service]);
  items.push(f.jxa.accessibility ? { id: 'accessibility', status: 'granted', canPrompt: false } : { id: 'accessibility', status: f.jxa.accessibility === false ? 'missing' : 'unknown', canPrompt: true });
  items.push(f.jxa.screen ? { id: 'screen_recording', status: 'granted', canPrompt: false } : { id: 'screen_recording', status: f.jxa.screen === false ? 'missing' : 'unknown', canPrompt: true });
  items.push({ id: 'full_disk_access', status: fda ? 'granted' : 'missing', canPrompt: false });
  const apps = fromTcc('kTCCServiceSystemPolicyAppBundles');
  items.push({ id: 'app_management', status: apps === true ? 'granted' : apps === false ? 'missing' : 'unknown', canPrompt: false });
  for (const id of ['automation_system_events', 'automation_finder'] as const) {
    items.push({ id, ...automationStatus(f.jxa.automation?.[AUTOMATION_TARGET[id]!]) });
  }
  const folderService: Record<string, string> = {
    folder_desktop: 'kTCCServiceSystemPolicyDesktopFolder',
    folder_documents: 'kTCCServiceSystemPolicyDocumentsFolder',
    folder_downloads: 'kTCCServiceSystemPolicyDownloadsFolder',
  };
  for (const id of ['folder_desktop', 'folder_documents', 'folder_downloads'] as const) {
    if (fda) {
      items.push({ id, status: 'granted', canPrompt: false, via: 'full_disk_access' });
      continue;
    }
    const seen = f.folders[id] ?? fromTcc(folderService[id]!);
    items.push({ id, status: seen === true ? 'granted' : seen === false ? 'missing' : 'unknown', canPrompt: seen !== false });
  }
  items.push({ id: 'local_network', status: 'unknown', canPrompt: true });
  return { supported: true, ...(f.grantee ? { grantee: f.grantee } : {}), gui: f.gui, items };
}

const CHECK_SCRIPT = String.raw`
ObjC.import('AppKit'); ObjC.import('ApplicationServices'); ObjC.import('CoreGraphics'); ObjC.import('CoreServices');
const out = {};
try {
  ObjC.bindFunction('getpid', ['int', []]);
  ObjC.bindFunction('responsibility_get_pid_responsible_for_pid', ['int', ['int']]);
  const pid = $.responsibility_get_pid_responsible_for_pid($.getpid());
  out.responsiblePid = pid;
  const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
  if (!app.isNil()) {
    out.bundleId = ObjC.unwrap(app.bundleIdentifier) || null;
    out.appPath = app.bundleURL.isNil() ? null : ObjC.unwrap(app.bundleURL.path);
    out.appName = ObjC.unwrap(app.localizedName) || null;
  }
} catch (e) {}
try { out.accessibility = $.AXIsProcessTrusted(); } catch (e) {}
try { ObjC.bindFunction('CGPreflightScreenCaptureAccess', ['bool', []]); out.screen = $.CGPreflightScreenCaptureAccess(); } catch (e) {}
try {
  ObjC.bindFunction('AEDeterminePermissionToAutomateTarget', ['int', ['void *', 'unsigned int', 'unsigned int', 'bool']]);
  out.automation = {};
  for (const b of ['com.apple.systemevents', 'com.apple.finder']) {
    const d = $.NSAppleEventDescriptor.descriptorWithBundleIdentifier(b);
    out.automation[b] = $.AEDeterminePermissionToAutomateTarget(d.aeDesc, 0x2a2a2a2a, 0x2a2a2a2a, false);
  }
} catch (e) {}
JSON.stringify(out);
`;

/** JXA that shows one prompt. Automation waits for the answer; the others return at once. */
function askScript(id: MachinePermissionId): string | undefined {
  if (id === 'accessibility') {
    return String.raw`ObjC.import('ApplicationServices'); ObjC.import('Foundation');
$.AXIsProcessTrustedWithOptions($.NSDictionary.dictionaryWithObjectForKey($.NSNumber.numberWithBool(true), $.kAXTrustedCheckOptionPrompt)) ? 'yes' : 'no';`;
  }
  if (id === 'screen_recording') {
    return String.raw`ObjC.import('CoreGraphics'); ObjC.bindFunction('CGRequestScreenCaptureAccess', ['bool', []]); $.CGRequestScreenCaptureAccess() ? 'yes' : 'no';`;
  }
  const target = AUTOMATION_TARGET[id];
  if (target) {
    return String.raw`ObjC.import('AppKit'); ObjC.import('CoreServices');
ObjC.bindFunction('AEDeterminePermissionToAutomateTarget', ['int', ['void *', 'unsigned int', 'unsigned int', 'bool']]);
String($.AEDeterminePermissionToAutomateTarget($.NSAppleEventDescriptor.descriptorWithBundleIdentifier('${target}').aeDesc, 0x2a2a2a2a, 0x2a2a2a2a, true));`;
  }
  return undefined;
}

function run(cmd: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 1 << 20 }, (err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout), stderr: String(stderr) }));
  });
}

const TCC_SYSTEM_DB = '/Library/Application Support/com.apple.TCC/TCC.db';

function hasFullDiskAccess(): boolean {
  try {
    closeSync(openSync(TCC_SYSTEM_DB, 'r'));
    return true;
  } catch {
    return false;
  }
}

/** The grantee's rows in both TCC databases (needs Full Disk Access; empty otherwise or on a schema change). */
function readTcc(client: string | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  if (!client) return out;
  for (const file of [TCC_SYSTEM_DB, join(homedir(), 'Library/Application Support/com.apple.TCC/TCC.db')]) {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(file, { readOnly: true });
      const rows = db.prepare('SELECT service, auth_value FROM access WHERE client = ?').all(client) as { service: string; auth_value: number }[];
      for (const r of rows) out[r.service] = r.auth_value;
    } catch {
      // not readable, or a schema this code doesn't know
    } finally {
      db?.close();
    }
  }
  return out;
}

/** macOS: ask for local network access by sending one mDNS query (the first one shows the prompt). */
function pokeLocalNetwork(): Promise<void> {
  return new Promise((resolve) => {
    const sock = createSocket('udp4');
    // A minimal DNS query for _services._dns-sd._udp.local (PTR).
    const name = ['_services', '_dns-sd', '_udp', 'local'].flatMap((l) => [l.length, ...Buffer.from(l)]);
    const msg = Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, ...name, 0, 0, 12, 0, 1]);
    const done = () => {
      try {
        sock.close();
      } catch {
        /* already closed */
      }
      resolve();
    };
    sock.once('error', done);
    sock.send(msg, 5353, '224.0.0.251', () => setTimeout(done, 200));
  });
}

export interface MacosPermissionsOptions {
  /** Is a GUI session there to show prompts (MachineInfo.headful)? */
  gui: () => boolean;
  /** How long an ask may wait for the user to answer a prompt (default 3 min). */
  askTimeoutMs?: number;
}

export function macosPermissionsBackend(opts: MacosPermissionsOptions): PermissionsBackend {
  const folders: Partial<Record<MachinePermissionId, boolean>> = {};
  const askTimeoutMs = opts.askTimeoutMs ?? 180_000;
  let grantee: MachinePermissions['grantee'] | undefined;

  const check = async (): Promise<MachinePermissions> => {
    // Automation can only be checked against a running app; System Events starts quietly in the background.
    await run('open', ['-g', '-j', '-b', 'com.apple.systemevents'], 5000);
    const res = await run('osascript', ['-l', 'JavaScript', '-e', CHECK_SCRIPT], 15_000);
    let jxa: JxaCheck = {};
    try {
      jxa = JSON.parse(res.stdout.trim()) as JxaCheck;
    } catch {
      // osascript failed; everything reads as unknown
    }
    if (jxa.appPath) {
      grantee = { name: jxa.appName || basename(jxa.appPath).replace(/\.app$/, ''), path: jxa.appPath, ...(jxa.bundleId ? { bundleId: jxa.bundleId } : {}) };
    } else if (jxa.responsiblePid) {
      const ps = await run('ps', ['-o', 'comm=', '-p', String(jxa.responsiblePid)], 3000);
      const path = ps.stdout.trim();
      if (path) grantee = { name: basename(path), path };
    }
    const fullDiskAccess = hasFullDiskAccess();
    const tcc = fullDiskAccess ? readTcc(grantee?.bundleId ?? grantee?.path) : {};
    return buildPermissions({ jxa, fullDiskAccess, tcc, folders, ...(grantee ? { grantee } : {}), gui: opts.gui() });
  };

  const openSettings = async (id: MachinePermissionId): Promise<void> => {
    await run('open', [SETTINGS_URL[id]], 10_000);
    if (ADD_BY_HAND.has(id) && grantee?.path) await run('open', ['-R', grantee.path], 10_000);
  };

  return {
    check,
    async request(id, action) {
      if (!opts.gui()) throw new BizziError('unsupported', 'no one is logged in to this Mac, so macOS has nowhere to show the prompt or System Settings');
      if (!grantee) await check();
      if (action === 'settings' || ADD_BY_HAND.has(id)) {
        await openSettings(id);
        return check();
      }
      const folder = FOLDER[id];
      if (folder) {
        // Listing the folder is what makes macOS ask; the listing waits until the prompt is answered.
        const r = await run('ls', [join(homedir(), folder)], askTimeoutMs);
        if (r.ok) folders[id] = true;
        else if (/not permitted/i.test(r.stderr)) folders[id] = false;
        return check();
      }
      if (id === 'local_network') {
        await pokeLocalNetwork();
        return check();
      }
      const script = askScript(id);
      if (script) await run('osascript', ['-l', 'JavaScript', '-e', script], askTimeoutMs);
      const after = await check();
      // Accessibility and Screen Recording prompt only once per app; after that only Settings can change them.
      if ((id === 'accessibility' || id === 'screen_recording') && after.items.find((i) => i.id === id)?.status !== 'granted') {
        await openSettings(id);
      }
      return after;
    },
  };
}
