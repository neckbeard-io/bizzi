import assert from 'node:assert/strict';
import { test } from 'node:test';
import { affectsApp } from '../app-paths.ts';

test('docs, tests, CI, deploy, the phone app and most scripts do not change the installed desktop app', () => {
  for (const f of ['docs/fleet-updates.md', 'CHANGELOG.md', 'AGENTS.md', '.github/workflows/release.yml', 'deploy/Dockerfile.node', 'apps/mobile/src/main.ts', 'packages/core/test/x.test.ts', 'packages/ui/test/a.test.ts', 'scripts/fleet-publish.ts', 'scripts/release/bundle.ts', 'LICENSE']) {
    assert.equal(affectsApp(f), false, f);
  }
});

test('sources, packaging and the build scripts do', () => {
  for (const f of ['packages/core/src/sessions.ts', 'packages/ui/src/App.tsx', 'apps/desktop/src/main/index.ts', 'apps/desktop/scripts/stage.ts', 'apps/cli/src/serve.ts', 'package-lock.json', 'packages/hub/package.json', 'scripts/install-local.ts', 'scripts/release/build-desktop.ts']) {
    assert.equal(affectsApp(f), true, f);
  }
});
