// Stage and switch ui layers by hand (docs/fleet-updates.md §6.1), e.g. to try a ui in a test build:
//
//   node scripts/ui-layer.ts stage <layer.tar.gz> [--shell-api N] [--activate] --data-dir <dir>
//   node scripts/ui-layer.ts activate <id> --data-dir <dir>     (app not running: writes state.json)
//   node scripts/ui-layer.ts request activate <id> | revert --data-dir <dir>   (running app: request.json)
//   node scripts/ui-layer.ts state --data-dir <dir>
//
// A layer is a .tar.gz of packages/ui/dist's contents; its id is the file's sha256 (computed here).
// `--data-dir` is the app's data dir: `.bizzi-dev/data` for a test build of this checkout.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { SHELL_API } from '../src/shared/ipc.ts';
import { UI_REQUEST_FILE, UiLayerStore, normalizeUiId } from '../src/ui-layer/store.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    'data-dir': { type: 'string' },
    'shell-api': { type: 'string' },
    activate: { type: 'boolean' },
  },
});
const dataDir = values['data-dir'];
if (!dataDir) throw new Error('--data-dir is required');
const store = new UiLayerStore({ dataDir, shellApi: SHELL_API, appVersion: '' });
const [cmd, a, b] = positionals;

if (cmd === 'stage' && a) {
  const id = createHash('sha256').update(readFileSync(a)).digest('hex');
  const ref = store.stageUi(id, a, { shellApi: Number(values['shell-api'] ?? 0) });
  console.log(`staged ${ref.id} (shellApi ${ref.shellApi})`);
  if (values.activate) activate(ref.id);
} else if (cmd === 'activate' && a) {
  activate(a);
} else if (cmd === 'request' && (a === 'revert' || (a === 'activate' && normalizeUiId(b)))) {
  mkdirSync(store.root, { recursive: true });
  const file = join(store.root, UI_REQUEST_FILE);
  writeFileSync(`${file}.tmp`, JSON.stringify(a === 'revert' ? { action: 'revert' } : { action: 'activate', id: b }));
  renameSync(`${file}.tmp`, file);
  console.log(`requested ${a}`);
} else if (cmd === 'state') {
  console.log(JSON.stringify(store.readState(), null, 2));
} else {
  throw new Error('usage: ui-layer.ts stage <tar.gz> [--shell-api N] [--activate] | activate <id> | request activate <id> | request revert | state  --data-dir <dir>');
}

function activate(id: string): void {
  // Without an app version the app keeps it whatever its version (a dev run's version is the package's).
  const s = store.activate(id);
  const { appVersion: _drop, ...rest } = s;
  const file = join(store.root, 'state.json');
  writeFileSync(file, JSON.stringify(rest, null, 2) + '\n');
  console.log(`active: ${s.current?.id}`);
}
