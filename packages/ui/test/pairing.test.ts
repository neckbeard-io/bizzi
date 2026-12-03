import assert from 'node:assert/strict';
import { test } from 'node:test';
import { machineKind } from '../src/lib/format.ts';
import { INSTALL_SCRIPT, machineSetup } from '../src/lib/pairing.ts';

test('machineSetup: host install command, quoting the name; container .env lines', () => {
  const host = machineSetup('host', { hubUrl: 'https://bizzi.example.com', code: 'AB12CD34', name: 'gpu box', dev: true });
  assert.equal(host, `curl -fsSL ${INSTALL_SCRIPT} \\\n  | bash -s -- --node --hub https://bizzi.example.com --code AB12CD34 --name 'gpu box' --dev`);
  assert.doesNotMatch(machineSetup('host', { hubUrl: 'https://h', code: 'C', name: '', dev: false }), /--name|--dev/);
  const env = machineSetup('container', { hubUrl: 'https://bizzi.example.com', code: 'AB12CD34', name: 'compy', dev: false });
  assert.match(env, /^BIZZI_HUB_URL=wss:\/\/bizzi\.example\.com\/ws\/node$/m);
  assert.match(env, /^BIZZI_PAIR_CODE=AB12CD34$/m);
  assert.match(env, /^BIZZI_MACHINE_NAME=compy$/m);
});

test('machineKind: install wins; older nodes fall back to the container flag', () => {
  assert.equal(machineKind({ install: 'desktop' })?.label, 'desktop');
  assert.equal(machineKind({ install: 'host', container: false })?.label, 'host');
  assert.equal(machineKind({ container: true })?.label, 'container');
  assert.equal(machineKind({}), null);
});
